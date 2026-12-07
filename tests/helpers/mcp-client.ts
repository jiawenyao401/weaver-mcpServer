import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const stdoutLimit = 32 * 1024 * 1024;
const stderrLimit = 64 * 1024;

interface LaunchOptions {
  configPath?: string;
  profile?: string;
  tools?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  allowWrite?: boolean;
  fileRoots?: string[];
}

interface PendingRequest {
  resolve(message: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

// Deliberately raw protocol frames: tests choose the handshake and inspect the wire.
export async function launchMcp(t: TestContext, options: LaunchOptions = {}): Promise<{
  child: ChildProcessWithoutNullStreams;
  home: string;
  messages: Record<string, unknown>[];
  send(message: unknown): void;
  sendRaw(value: Buffer | string): void;
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  completion: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
}> {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-mcp-'));
  const args = [entry, 'mcp', 'serve', '--stdio', '--non-interactive',
    '--timeout', String(options.timeoutMs ?? 30000)];
  if (options.configPath !== undefined) args.push(`--config=${options.configPath}`);
  if (options.profile !== undefined) args.push(`--profile=${options.profile}`);
  if (options.tools !== undefined) args.push(`--tools=${options.tools.join(',')}`);
  if (options.allowWrite) args.push('--allow-write');
  for (const root of options.fileRoots ?? []) args.push(`--file-root=${root}`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HOME: home, USERPROFILE: home,
    HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    ...options.env,
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(process.execPath, args, { env, stdio: 'pipe' });
  } catch {
    await rm(home, { recursive: true, force: true });
    throw new Error('MCP test process could not start.');
  }

  const messages: Record<string, unknown>[] = [];
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let output = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stderrChunks: Buffer[] = [];
  let closed = false;
  let failure: Error | undefined;
  let inputFailure: Error | undefined;

  function rejectPending(error: Error): void {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  }
  function fail(message: string): void {
    failure ??= new Error(message);
    rejectPending(failure);
    if (!closed) child.kill('SIGKILL');
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failure) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > stdoutLimit) {
      fail('MCP stdout exceeded the test limit.');
      return;
    }
    output = Buffer.concat([output, chunk]);
    let newline: number;
    while ((newline = output.indexOf(10)) !== -1) {
      const line = output.subarray(0, newline);
      output = output.subarray(newline + 1);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      } catch {
        fail('MCP stdout contained an invalid JSON frame.');
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail('MCP stdout contained a non-object frame.');
        return;
      }
      const message = parsed as Record<string, unknown>;
      messages.push(message);
      const waiter = typeof message.id === 'number' ? pending.get(message.id) : undefined;
      if (waiter && ('result' in message || 'error' in message)) {
        pending.delete(message.id as number);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const remaining = stderrLimit - stderrBytes;
    if (remaining > 0) stderrChunks.push(chunk.subarray(0, remaining));
    stderrBytes += chunk.length;
    if (stderrBytes > stderrLimit) fail('MCP stderr exceeded the test limit.');
  });
  child.stdin.on('error', () => {
    inputFailure = new Error('MCP test input is closed.');
    rejectPending(inputFailure);
  });

  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
    child.once('error', () => fail('MCP test process failed.'));
    child.once('close', (code, signal) => {
      closed = true;
      if (output.length !== 0 && !failure) failure = new Error('MCP stdout ended with an incomplete frame.');
      rejectPending(failure ?? new Error('MCP test process closed before responding.'));
      if (failure) reject(failure);
      else resolve({ code, signal, stderr: Buffer.concat(stderrChunks).toString('utf8') });
    });
  });
  // A test may await completion only after deliberately closing stdin.
  void completion.catch(() => {});
  t.after(async () => {
    if (!closed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    try { await completion; }
    finally { await rm(home, { recursive: true, force: true }); }
  });

  function sendRaw(value: Buffer | string): void {
    if (failure) throw failure;
    if (inputFailure || closed || child.stdin.destroyed || child.stdin.writableEnded) {
      throw inputFailure ?? new Error('MCP test input is closed.');
    }
    child.stdin.write(value);
  }
  function send(message: unknown): void {
    sendRaw(`${JSON.stringify(message)}\n`);
  }
  function request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('MCP test response deadline exceeded.'));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
  return { child, home, messages, send, sendRaw, request, completion };
}
