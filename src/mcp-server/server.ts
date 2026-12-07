import { Transform } from 'node:stream';
import { Server, ProtocolError, ProtocolErrorCode, isJSONRPCRequest, isJSONRPCErrorResponse,
  SUPPORTED_PROTOCOL_VERSIONS, type JSONRPCMessage, type RequestId, type Transport } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { ConfigOptions } from '../runtime/config.js';
import { CliError } from '../runtime/errors.js';
import { version } from '../runtime/version.js';
import { createToolExecutor } from './operations.js';

const frameLimit = 8 * 1024 * 1024 + 64 * 1024;
const pendingLimit = 32;
const batchLimit = 64;
const responseLimit = 32 * 1024 * 1024;
const queuedLimit = 64 * 1024 * 1024;
const shutdownMs = 5000;
// SDK 2.4's exported SUPPORTED_PROTOCOL_VERSIONS covers legacy negotiation only.
const supportedVersions = new Set(['2026-07-28', ...SUPPORTED_PROTOCOL_VERSIONS]);

function failure(code: string, exitCode = 6): CliError {
  return new CliError(code, 'The MCP stdio connection could not continue safely.', { exitCode });
}

/** Resource limits surround the official transport; all RPC parsing and routing remain in the SDK. */
class BoundedStdio implements Transport {
  onmessage: Transport['onmessage'];
  onerror: Transport['onerror'];
  onclose: Transport['onclose'];
  readonly stopped: Promise<void>;
  error: CliError | undefined;
  readonly tasks = new Set<Promise<unknown>>();
  readonly #wire: StdioServerTransport;
  readonly #input: Transform;
  readonly #abort = new AbortController();
  readonly #pending = new Map<RequestId, number>();
  #pendingBytes = 0;
  #sendingBytes = 0;
  #batch = 0;
  #batchReset: NodeJS.Immediate | undefined;
  #closed = false;
  #resolveStopped!: () => void;

  constructor() {
    this.stopped = new Promise(resolve => { this.#resolveStopped = resolve; });
    const parts: Buffer[] = [];
    let bytes = 0;
    this.#input = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        try {
          let start = 0, newline: number;
          while ((newline = chunk.indexOf(10, start)) !== -1) {
            const part = chunk.subarray(start, newline);
            bytes += part.length;
            if (bytes > frameLimit) throw failure('MCP_INPUT_TOO_LARGE');
            parts.push(part);
            const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, bytes));
            JSON.parse(line);
            parts.length = 0;
            bytes = 0;
            start = newline + 1;
          }
          const tail = chunk.subarray(start);
          bytes += tail.length;
          if (bytes > frameLimit) throw failure('MCP_INPUT_TOO_LARGE');
          if (tail.length) parts.push(tail);
          callback(null, chunk);
        } catch (error) {
          this.fail(error instanceof CliError ? error : failure('MCP_PROTOCOL_INVALID'));
          callback();
        }
      },
      flush: callback => {
        if (bytes !== 0) this.fail(failure('MCP_PROTOCOL_INVALID'));
        callback();
      },
    });
    this.#input.on('error', () => this.fail(failure('MCP_PROTOCOL_INVALID')));
    this.#wire = new StdioServerTransport(this.#input, process.stdout, { maxBufferSize: frameLimit });
  }

  fail(error: CliError): void {
    this.error ??= error;
    void this.close();
  }

  #forget(id: RequestId): void {
    const bytes = this.#pending.get(id);
    if (bytes !== undefined) { this.#pendingBytes -= bytes; this.#pending.delete(id); }
  }

  #resetBatch(): void {
    if (this.#batchReset || this.#closed) return;
    this.#batchReset = setImmediate(() => {
      this.#batchReset = undefined;
      // Do not replenish admission while SDK writes can block its inbound pump.
      if (this.#sendingBytes === 0) this.#batch = 0;
    });
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    this.#wire.onmessage = message => {
      if (this.#closed) return;
      if (++this.#batch > batchLimit) { this.fail(failure('MCP_RESOURCE_LIMIT')); return; }
      this.#resetBatch();
      if (isJSONRPCRequest(message)) {
        const bytes = Buffer.byteLength(JSON.stringify(message));
        if (this.#pending.has(message.id) || this.#pending.size >= pendingLimit || this.#pendingBytes + bytes > queuedLimit) {
          this.fail(failure('MCP_RESOURCE_LIMIT'));
          return;
        }
        this.#pending.set(message.id, bytes);
        this.#pendingBytes += bytes;
      }
      this.onmessage?.(message);
    };
    this.#wire.onerror = () => this.fail(failure('MCP_PROTOCOL_INVALID'));
    this.#wire.onclose = () => this.#finishClose();
    await this.#wire.start();
    if (this.#closed) return;
    process.stdin.on('error', this.#stdinError);
    process.stdin.pipe(this.#input);
  }

  readonly #stdinError = () => this.fail(failure('MCP_INPUT_FAILED', 5));

  async track<T>(id: RequestId, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (this.#closed || this.tasks.size >= pendingLimit) {
      this.fail(failure('MCP_RESOURCE_LIMIT'));
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'The MCP request could not be completed.');
    }
    const task = Promise.resolve().then(work);
    this.tasks.add(task);
    try { return await task; }
    finally {
      this.tasks.delete(task);
      if (signal.aborted) this.#forget(id);
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.#closed) throw failure('MCP_CONNECTION_CLOSED');
    if (isJSONRPCErrorResponse(message)) {
      const messages: Record<number, string> = {
        [ProtocolErrorCode.MethodNotFound]: 'MCP method is not available.',
        [ProtocolErrorCode.InvalidParams]: 'MCP request parameters are invalid.',
        [ProtocolErrorCode.InternalError]: 'The MCP request could not be completed.',
      };
      const data = message.error.data as { supported?: unknown; requested?: unknown } | undefined;
      const supported = Array.isArray(data?.supported) ? data.supported.filter((value: unknown) =>
        typeof value === 'string' && supportedVersions.has(value)) : [];
      let code = message.error.code;
      const requested = typeof data?.requested === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(data.requested)
        ? data.requested : undefined;
      if (code === ProtocolErrorCode.UnsupportedProtocolVersion && (!requested || !supported.length)) code = ProtocolErrorCode.InvalidParams;
      message = { jsonrpc: '2.0', id: message.id, error: {
        code,
        message: messages[code] ?? 'The MCP request could not be completed.',
        ...(code === ProtocolErrorCode.UnsupportedProtocolVersion ? { data: { supported, requested } } : {}),
      } };
    }
    const bytes = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes > responseLimit || this.#sendingBytes + bytes > queuedLimit) {
      this.fail(failure('MCP_OUTPUT_TOO_LARGE'));
      throw failure('MCP_OUTPUT_TOO_LARGE');
    }
    this.#sendingBytes += bytes;
    let cancelled = () => {};
    const closed = new Promise<never>((_resolve, reject) => {
      cancelled = () => reject(failure('MCP_CONNECTION_CLOSED'));
      this.#abort.signal.addEventListener('abort', cancelled, { once: true });
    });
    const timer = setTimeout(() => this.fail(failure('MCP_OUTPUT_TIMEOUT', 5)), shutdownMs);
    try {
      await Promise.race([this.#wire.send(message), closed]);
      if ('id' in message && message.id !== undefined) this.#forget(message.id);
    } catch {
      if (!this.#closed) this.fail(failure('MCP_OUTPUT_FAILED', 5));
      throw failure('MCP_OUTPUT_FAILED', 5);
    } finally {
      clearTimeout(timer);
      this.#abort.signal.removeEventListener('abort', cancelled);
      this.#sendingBytes -= bytes;
      this.#resetBatch();
    }
  }

  #finishClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    if (this.#batchReset) clearImmediate(this.#batchReset);
    process.stdin.unpipe(this.#input);
    process.stdin.off('error', this.#stdinError);
    process.stdin.pause();
    process.stdin.destroy();
    this.#input.destroy();
    if (this.#sendingBytes > 0) process.stdout.destroy();
    this.#pending.clear();
    this.#pendingBytes = 0;
    this.onclose?.();
    this.#resolveStopped();
  }

  async close(): Promise<void> {
    await this.#wire.close();
    this.#finishClose();
  }
}

export async function runMcpStdio(options: {
  config: ConfigOptions; profile?: string; timeoutMs: number; tools?: string[]; signal: AbortSignal;
  allowWrite?: boolean; fileRoots?: readonly string[]; downloadRoots?: readonly string[];
}): Promise<void> {
  if (options.signal.aborted) throw new CliError('CANCELLED', 'The MCP server was cancelled.', { exitCode: 130 });
  const executor = await createToolExecutor({ ...options, config: { ...options.config, signal: options.signal } });
  const transport = new BoundedStdio();
  const stop = () => { void transport.close(); };
  options.signal.addEventListener('abort', stop, { once: true });
  const handle = serveStdio(() => {
    const server = new Server({ name: 'huaqing-cli', version }, { capabilities: { tools: {} },
      cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' } } });
    server.setRequestHandler('tools/list', (request, context) => transport.track(context.mcpReq.id, context.mcpReq.signal, async () => {
      if (request.params?.cursor) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The MCP tool catalog does not accept a cursor.');
      try { return { tools: await executor.list() }; }
      catch { throw new ProtocolError(ProtocolErrorCode.InternalError, 'The MCP tool catalog could not be read.'); }
    }));
    server.setRequestHandler('tools/call', (request, context) => transport.track(context.mcpReq.id, context.mcpReq.signal, async () => {
      try { return await executor.call(request.params.name, request.params.arguments, context.mcpReq.signal); }
      catch (error) {
        if (error instanceof ProtocolError) throw error;
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'The MCP request could not be completed.');
      }
    }));
    return server;
  }, { transport, onerror: () => {} });
  if (options.signal.aborted) stop();
  try {
    await transport.stopped;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([handle.close(), Promise.allSettled([...transport.tasks])]),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(failure('MCP_SHUTDOWN_TIMEOUT', 5)), shutdownMs); }),
      ]);
    } finally { clearTimeout(timer); }
    if (transport.error) throw transport.error;
    if (options.signal.aborted) throw new CliError('CANCELLED', 'The MCP server was cancelled.', { exitCode: 130 });
  } finally {
    options.signal.removeEventListener('abort', stop);
    await transport.close();
  }
}
