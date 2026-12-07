import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runOperation } from '../examples/node-process.mjs';

const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const brokenEntry = fileURLToPath(new URL('./fixtures/harness/process-fault.mjs', import.meta.url));
const longId = '9007199254740993123';
const secretMarker = 'HARNESS_SYNTHETIC_SECRET';
type RunOptions = Parameters<typeof runOperation>[0];

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-harness-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, '配置 with spaces.json');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file',
  };
  return { home, env, configPath };
}

function resultEnvelope(result: Awaited<ReturnType<typeof runOperation>>, code = 0) {
  assert.equal(result.started, true);
  assert.equal(result.issue, null);
  assert.equal(result.exitCode, code);
  assert.equal(result.signal, null);
  assert.ok(result.envelope);
  assert.equal(result.envelope.ok, code === 0);
  assert.equal(result.envelope.schemaVersion, 1);
  assert.ok(result.envelope.meta.requestId.length > 0);
  return result.envelope;
}

test('Node example calls the real CLI with stdin, literal paths and exact string IDs', async (t) => {
  const f = await fixture(t);
  const info = await runOperation({ operation: 'system.info', env: f.env });
  assert.deepEqual(Object.keys(info).sort(), ['envelope', 'exitCode', 'issue', 'signal', 'started']);
  assert.equal(resultEnvelope(info).operation, 'system.info');
  await writeFile(f.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture',
    profiles: { fixture: { connections: { oa: 'oa' } }, [longId]: { connections: { oa: 'oa' } } },
    connections: { oa: {
      provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', operatorId: longId,
      appKeyRef: 'env:ABSENT_FIXTURE_KEY', appSecretRef: 'env:ABSENT_FIXTURE_SECRET',
    } },
  }), { mode: 0o600 });
  const profile = resultEnvelope(await runOperation({ operation: 'profile.show', input: { name: longId }, configPath: f.configPath, env: f.env }));
  const data = profile.data as { name: string; connections: { oa: { config: { operatorId: string } } } };
  assert.equal(data.name, longId);
  assert.equal(data.connections.oa.config.operatorId, longId);
  const missing = resultEnvelope(await runOperation({ operation: 'profile.show', profile: '--literal-profile', configPath: f.configPath, env: f.env }), 2);
  assert.equal(missing.error?.code, 'PROFILE_NOT_FOUND');

  const markerPath = join(f.home, 'must-not-exist');
  const inputMarker = `${secretMarker}; touch '${markerPath}' $(echo ignored)`;
  const invalid = await runOperation({ operation: 'system.info', input: { password: inputMarker }, env: f.env });
  assert.equal(resultEnvelope(invalid, 2).error?.code, 'INVALID_INPUT');
  assert.equal(JSON.stringify(invalid).includes(secretMarker), false);
  await assert.rejects(access(markerPath), { code: 'ENOENT' });
  assert.equal(resultEnvelope(await runOperation({ operation: 'unavailable.operation', env: f.env }), 6).operation, 'api.call');
});

test('invalid, oversized and pre-cancelled inputs never start a process', async (t) => {
  const f = await fixture(t);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const input of [null, [], { value: 1n }, circular, { toJSON: () => null }]) {
    const result = await runOperation({ operation: 'system.info', input, env: f.env } as RunOptions);
    assert.deepEqual(result, { exitCode: null, signal: null, envelope: null, issue: 'INPUT_INVALID', started: false });
  }
  const oversized = await runOperation({ operation: 'system.info', input: { value: '界'.repeat(3 * 1024 * 1024) }, env: f.env });
  assert.equal(oversized.issue, 'INPUT_TOO_LARGE');
  assert.equal(oversized.started, false);
  const abort = new AbortController();
  abort.abort(secretMarker);
  const cancelled = await runOperation({ operation: 'system.info', signal: abort.signal, env: f.env });
  assert.equal(cancelled.issue, 'CANCELLED_BEFORE_START');
  assert.equal(cancelled.started, false);
  const relative = await runOperation({ operation: 'system.info', cliPath: 'relative.js', env: f.env });
  assert.equal(relative.issue, 'OPTIONS_INVALID');
  assert.equal(relative.started, false);
});

async function oaFixture(t: TestContext, onRequest?: (path: string) => void) {
  const f = await fixture(t);
  const requests: string[] = [];
  let stallExchange = false;
  const prefix = '/papi/openapi';
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      requests.push(path);
      res.setHeader('Content-Type', 'application/json');
      if (path.endsWith('/oauth2/authorize')) res.end(JSON.stringify({ errcode: 0, code: 'HARNESS_FIXTURE_CODE' }));
      else if (path.endsWith('/oauth2/access_token') && !stallExchange) {
        res.end(JSON.stringify({ errcode: 0, accessToken: 'HARNESS_FIXTURE_ACCESS', refreshToken: 'HARNESS_FIXTURE_REFRESH', expires_in: 7200 }));
      } else res.write('{"message":');
      onRequest?.(path);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await writeFile(f.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: {
      provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
      tenantKey: 'fixture', corpId: 'fixture', operatorId: longId,
      appKeyRef: 'env:HARNESS_APP_KEY', appSecretRef: 'env:HARNESS_APP_SECRET',
    } },
  }), { mode: 0o600 });
  Object.assign(f.env, {
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 148).toString('base64'),
    HARNESS_APP_KEY: 'HARNESS_FIXTURE_KEY', HARNESS_APP_SECRET: secretMarker,
  });
  return { ...f, requests, stall: () => { stallExchange = true; } };
}

// Windows kill() is an abrupt termination and cannot exercise POSIX CLI signal handling.
test('caller cancellation preserves the real CLI cancellation envelope', { skip: process.platform === 'win32' }, async (t) => {
  const controller = new AbortController();
  const f = await oaFixture(t, path => { if (path.includes('/queryEmployee')) controller.abort(secretMarker); });
  resultEnvelope(await runOperation({ operation: 'auth.login', configPath: f.configPath, env: f.env }));
  const cancelled = resultEnvelope(await runOperation({
    operation: 'oa.person.resolve', input: { id: longId }, configPath: f.configPath, env: f.env,
    signal: controller.signal, graceMs: 1000,
  }), 130);
  assert.equal(cancelled.error?.code, 'CANCELLED');
  assert.equal(cancelled.meta.status, 'failed');
});

test('the CLI owns its read deadline before the host watchdog terminates it', async (t) => {
  const f = await oaFixture(t);
  resultEnvelope(await runOperation({ operation: 'auth.login', configPath: f.configPath, env: f.env }));
  const failed = resultEnvelope(await runOperation({
    // Concurrent process tests may consume the default one-second startup allowance.
    // Keep the CLI read budget short while giving startup its independently configurable grace.
    operation: 'oa.person.resolve', input: { id: longId }, configPath: f.configPath, env: f.env, timeoutMs: 1000, graceMs: 5000,
  }), 5);
  assert.ok(['TIMEOUT', 'OA_TIMEOUT'].includes(failed.error?.code ?? ''));
  assert.equal(failed.meta.status, 'failed');
});

test('authentication timeout and POSIX cancellation preserve exit 11 and persistent uncertainty', async (t) => {
  for (const cancel of process.platform === 'win32' ? [false] : [false, true]) {
    const controller = new AbortController();
    const f = await oaFixture(t, path => { if (cancel && path.endsWith('/access_token')) controller.abort(secretMarker); });
    f.stall();
    const failure = resultEnvelope(await runOperation({
      operation: 'auth.login', configPath: f.configPath, env: f.env, timeoutMs: 1000,
      ...(cancel ? { signal: controller.signal } : {}),
    }), 11);
    assert.equal(failure.error?.code, 'AUTH_SESSION_UNCERTAIN');
    assert.equal(failure.error?.retryable, false);
    assert.equal(failure.meta.status, 'uncertain');
    const status = resultEnvelope(await runOperation({ operation: 'auth.status', configPath: f.configPath, env: f.env }));
    assert.equal((status.data as { status: string }).status, 'uncertain');
    assert.equal(f.requests.length, 2);
    assert.equal(JSON.stringify(failure).includes(secretMarker), false);
  }
});

test('damaged, mismatched or missing process envelopes never become CLI success', async (t) => {
  const f = await fixture(t);
  for (const [mode, issue] of [
    ['empty', 'ENVELOPE_MISSING'], ['malformed', 'ENVELOPE_INVALID'], ['multiple', 'ENVELOPE_INVALID'],
    ['invalid-utf8', 'ENVELOPE_INVALID'], ['version', 'ENVELOPE_INVALID'], ['operation', 'ENVELOPE_MISMATCH'],
    ['exit', 'EXIT_MISMATCH'], ['status', 'EXIT_MISMATCH'], ['uncertain-retry', 'EXIT_MISMATCH'],
  ]) {
    const result = await runOperation({ operation: 'system.info', cliPath: brokenEntry, env: { ...f.env, HARNESS_FAULT: mode, HARNESS_MARKER: secretMarker } });
    assert.equal(result.started, true);
    assert.equal(result.issue, issue);
    assert.equal(JSON.stringify(result).includes(secretMarker), false);
  }
  const missing = await runOperation({ operation: 'system.info', cliPath: join(f.home, `${secretMarker}.mjs`), env: f.env });
  assert.equal(missing.started, true);
  assert.equal(missing.issue, 'ENVELOPE_MISSING');
  assert.equal(JSON.stringify(missing).includes(secretMarker), false);
});

test('stdout, stderr and prematurely closed stdin stay bounded without losing a valid error envelope', async (t) => {
  const f = await fixture(t);
  for (const mode of ['stdout-limit', 'stderr-limit']) {
    const result = await runOperation({ operation: 'system.info', cliPath: brokenEntry, graceMs: 100,
      env: { ...f.env, HARNESS_FAULT: mode } });
    assert.equal(result.issue, 'OUTPUT_LIMIT');
  }
  const failed = resultEnvelope(await runOperation({ operation: 'system.info', cliPath: brokenEntry,
    input: { content: 'x'.repeat(1024 * 1024) }, env: { ...f.env, HARNESS_FAULT: 'stdin-close' } }), 2);
  assert.equal(failed.error?.code, 'FIXTURE_INPUT_ERROR');
});

async function waitReady(path: string): Promise<void> {
  const until = performance.now() + 5000;
  while (performance.now() < until) {
    try { if (await readFile(path, 'utf8') === 'ready') return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('The broken-process fixture did not become ready.');
}

test('ignored cancellation and inherited pipes have a bounded unknown process outcome', { skip: process.platform === 'win32', timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  const readyFile = join(f.home, 'ready');
  const abort = new AbortController();
  const pending = runOperation({ operation: 'system.info', cliPath: brokenEntry, signal: abort.signal, graceMs: 50,
    env: { ...f.env, HARNESS_FAULT: 'ignore-term', HARNESS_READY_FILE: readyFile } });
  await waitReady(readyFile);
  abort.abort();
  const killed = await pending;
  assert.equal(killed.issue, 'HOST_KILLED');
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.envelope, null);
  const inherited = await runOperation({ operation: 'system.info', cliPath: brokenEntry, timeoutMs: 50, graceMs: 100,
    env: { ...f.env, HARNESS_FAULT: 'inherited-pipe' } });
  assert.equal(inherited.issue, 'STDIO_INCOMPLETE');
  assert.equal(inherited.started, true);
  assert.equal(inherited.exitCode, 0);
});

test('a signal exit and failure to spawn cannot masquerade as CLI success', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const signalled = await runOperation({ operation: 'system.info', cliPath: brokenEntry, env: { ...f.env, HARNESS_FAULT: 'signal' } });
  assert.equal(signalled.issue, 'PROCESS_SIGNAL');
  assert.equal(signalled.signal, 'SIGKILL');
  const failed = await runOperation({ operation: 'system.info', cliPath: entry, env: { ...f.env, OVERSIZED_FIXTURE_ENV: 'x'.repeat(2 * 1024 * 1024) } });
  assert.deepEqual(failed, { exitCode: null, signal: null, envelope: null, issue: 'SPAWN_FAILED', started: false });
});
