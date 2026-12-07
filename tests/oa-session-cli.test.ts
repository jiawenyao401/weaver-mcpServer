import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 137).toString('base64');
const appKey = 'OA_SESSION_TEST_APP_KEY';
const appSecret = 'OA_SESSION_TEST_APP_SECRET';
const accessToken = 'OA_SESSION_TEST_ACCESS_TOKEN';
const refreshToken = 'OA_SESSION_TEST_REFRESH_TOKEN';
const rotatedAccessToken = 'OA_SESSION_TEST_ROTATED_ACCESS';
const rotatedRefreshToken = 'OA_SESSION_TEST_ROTATED_REFRESH';
const codePrefix = 'OA_SESSION_TEST_CODE_';
const canaries = [masterKey, appKey, appSecret, accessToken, refreshToken, rotatedAccessToken, rotatedRefreshToken, codePrefix];
type SecretMode = 'all' | 'store-only' | 'none';
type ExchangeMode = 'success' | 'unauthorized' | 'stall';

function noSecrets(content: string | Buffer): void {
  for (const canary of canaries) assert.equal(content.includes(canary), false, 'Fixture secret must not be stored or printed');
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-session-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = join(home, 'state');
  const configPath = join(home, 'config.json');
  const requests: { path: string; method: string | undefined; body: string }[] = [];
  let codeCount = 0;
  let exchangeMode: ExchangeMode = 'success';
  let clockModule: string | undefined;
  const prefix = '/papi/openapi/oauth2/';
  const http = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(Buffer.from(part)));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      requests.push({ path, method: req.method, body: Buffer.concat(parts).toString('utf8') });
      res.setHeader('Content-Type', 'application/json');
      if (path === prefix + 'authorize' && req.method === 'GET') {
        res.end(JSON.stringify({ errcode: 0, code: codePrefix + ++codeCount }));
      } else if (path === prefix + 'access_token' && req.method === 'POST') {
        if (exchangeMode === 'unauthorized') {
          res.statusCode = 401;
          res.end(JSON.stringify({ errcode: 'test-rejection', errmsg: appSecret }));
        } else if (exchangeMode === 'stall') {
          res.write('{"errcode":0,');
        } else {
          // Keep a competing CLI process waiting while the first request owns the lease.
          setTimeout(() => res.end(JSON.stringify({ errcode: 0, accessToken, refreshToken, expires_in: 7200 })), 120);
        }
      } else if (path === prefix + 'refresh_token' && req.method === 'POST') {
        setTimeout(() => res.end(JSON.stringify({
          errcode: 0, acessToken: rotatedAccessToken, refreshToken: rotatedRefreshToken, expires_in: 7200,
        })), 120);
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ errcode: 'unexpected-route' }));
      }
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    http.closeAllConnections();
    await closed;
  });
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const connection = {
    provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}/papi/openapi`,
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp',
  };
  const config = {
    schemaVersion: 1,
    defaultProfile: 'first',
    profiles: { first: { connections: { oa: 'first-oa' } }, second: { connections: { oa: 'second-oa' } } },
    connections: {
      'first-oa': { ...connection, appKeyRef: 'env:OA_FIXTURE_KEY_FIRST', appSecretRef: 'env:OA_FIXTURE_SECRET_FIRST', operatorId: '1001' },
      'second-oa': { ...connection, appKeyRef: 'env:OA_FIXTURE_KEY_SECOND', appSecretRef: 'env:OA_FIXTURE_SECRET_SECOND', operatorId: '1002' },
    },
  };
  const saveConfig = () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await saveConfig();

  async function advanceClock(): Promise<void> {
    const file = join(home, 'advance-clock.mjs');
    await writeFile(file, 'const actualNow = Date.now; Date.now = () => actualNow() + 7200000;\n', { mode: 0o600 });
    clockModule = pathToFileURL(file).href;
  }

  function run(args: string[], secrets: SecretMode = 'all'): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      HOME: home, USERPROFILE: home,
      HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: state, HUAQING_CREDENTIAL_STORE: 'encrypted-file',
      ...(secrets === 'none' ? {} : { HUAQING_CREDENTIAL_MASTER_KEY: masterKey }),
      ...(secrets === 'all' ? {
        OA_FIXTURE_KEY_FIRST: appKey, OA_FIXTURE_KEY_SECOND: appKey,
        OA_FIXTURE_SECRET_FIRST: appSecret, OA_FIXTURE_SECRET_SECOND: appSecret,
      } : {}),
    };
    return new Promise((resolve, reject) => {
      const preload = clockModule === undefined ? [] : ['--import', clockModule];
      const child = execFile(process.execPath, ['--import', 'tsx', ...preload, entry, ...args, '--format', 'json', '--non-interactive'], {
        env, timeout: 20_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  }
  return {
    run, state, requests, config, saveConfig, advanceClock,
    setExchangeMode: (mode: ExchangeMode) => { exchangeMode = mode; },
    route: (route: string) => prefix + route,
  };
}

function readEnvelope(result: { code: number; stdout: string; stderr: string }, code = 0) {
  noSecrets(result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, code, body.error?.code);
  assert.equal(body.ok, code === 0);
  assert.equal(body.schemaVersion, 1);
  return body;
}

test('concurrent CLI logins share one encrypted OA application session across profiles', async (t) => {
  const f = await setup(t);
  const results = await Promise.all([
    f.run(['auth', 'login', '--provider', 'oa', '--profile', 'first']),
    f.run(['api', 'call', 'auth.login', '--profile', 'second', '--json', '{"provider":"oa"}']),
  ]);
  const [first, second] = results.map(result => readEnvelope(result));
  assert.equal(first.operation, 'auth.login');
  assert.equal(second.operation, first.operation);
  assert.deepEqual([first.data.profile, second.data.profile], ['first', 'second']);
  assert.deepEqual([first.data.operatorId, second.data.operatorId], ['1001', '1002']);
  assert.equal(first.data.status, 'active');
  assert.equal(second.data.status, 'active');
  assert.equal(first.data.accessExpiresAt, second.data.accessExpiresAt);
  assert.equal(first.data.remoteVerified, false);
  assert.deepEqual(f.requests.map(({ method, path }) => [method, path]), [
    ['GET', f.route('authorize')], ['POST', f.route('access_token')],
  ]);
  assert.deepEqual(JSON.parse(f.requests[1]!.body), {
    app_key: appKey, app_secret: appSecret, grant_type: 'authorization_code', code: codePrefix + '1',
  });

  const credentialDirectory = join(f.state, 'credentials');
  const slots = await readdir(credentialDirectory);
  assert.equal(slots.length, 1);
  const encrypted = await readFile(join(credentialDirectory, slots[0]!));
  noSecrets(encrypted);
  const dbPath = join(f.state, 'state.sqlite3');
  const db = await readFile(dbPath);
  noSecrets(db);
  for (const name of await readdir(f.state)) {
    if (name.startsWith('state.sqlite3-')) noSecrets(await readFile(join(f.state, name)));
  }

  const direct = readEnvelope(await f.run(['auth', 'status', '--profile', 'first'], 'none'));
  const generic = readEnvelope(await f.run(['api', 'call', 'auth.status', '--profile', 'first'], 'none'));
  assert.equal(direct.data.status, 'active');
  assert.deepEqual(generic.data, direct.data);
  assert.deepEqual(await readFile(dbPath), db);
  assert.deepEqual(await readFile(join(credentialDirectory, slots[0]!)), encrypted);
  assert.equal(f.requests.length, 2);

  // Renaming secret references must not orphan the existing profile binding.
  f.config.connections['first-oa'].appKeyRef = 'env:OA_FIXTURE_RENAMED_KEY';
  f.config.connections['first-oa'].appSecretRef = 'env:OA_FIXTURE_RENAMED_SECRET';
  await f.saveConfig();
  const detached = readEnvelope(await f.run(['auth', 'logout', '--profile', 'first'], 'none'));
  assert.equal(detached.data.status, 'logged-out');
  assert.equal(readEnvelope(await f.run(['auth', 'status', '--profile', 'first'], 'none')).data.status, 'logged-out');
  assert.equal(readEnvelope(await f.run(['auth', 'status', '--profile', 'second'], 'none')).data.status, 'active');
  assert.deepEqual(await readdir(credentialDirectory), slots);

  const final = readEnvelope(await f.run(['api', 'call', 'auth.logout', '--profile', 'second'], 'store-only'));
  assert.equal(final.operation, 'auth.logout');
  assert.equal(final.data.status, 'logged-out');
  assert.equal(final.data.cleanupPending, false);
  assert.deepEqual(await readdir(credentialDirectory), []);
  assert.equal(f.requests.length, 2);
});

test('two expired profiles share one cross-process refresh and preserve only the new encrypted slot', async (t) => {
  const f = await setup(t);
  const first = readEnvelope(await f.run(['auth', 'login', '--profile', 'first']));
  const second = readEnvelope(await f.run(['auth', 'login', '--profile', 'second']));
  assert.equal(second.data.accessExpiresAt, first.data.accessExpiresAt);
  assert.equal(f.requests.length, 2);

  const credentialDirectory = join(f.state, 'credentials');
  const [oldSlot] = await readdir(credentialDirectory);
  assert.ok(oldSlot);
  await f.advanceClock();
  const results = await Promise.all([
    f.run(['auth', 'login', '--profile', 'first']),
    f.run(['api', 'call', 'auth.login', '--profile', 'second']),
  ]);
  const [rotatedFirst, rotatedSecond] = results.map(result => readEnvelope(result));
  assert.equal(rotatedFirst.data.status, 'active');
  assert.equal(rotatedSecond.data.status, 'active');
  assert.ok(rotatedFirst.data.accessExpiresAt > first.data.accessExpiresAt);
  assert.equal(rotatedSecond.data.accessExpiresAt, rotatedFirst.data.accessExpiresAt);
  assert.deepEqual(f.requests.map(({ method, path }) => [method, path]), [
    ['GET', f.route('authorize')], ['POST', f.route('access_token')], ['POST', f.route('refresh_token')],
  ]);
  assert.deepEqual(JSON.parse(f.requests[2]!.body), { grant_type: 'refresh_token', refresh_token: refreshToken });

  for (const profile of ['first', 'second']) {
    const status = readEnvelope(await f.run(['auth', 'status', '--profile', profile], 'none'));
    assert.equal(status.data.status, 'active');
    assert.equal(status.data.accessExpiresAt, rotatedFirst.data.accessExpiresAt);
  }
  const slots = await readdir(credentialDirectory);
  assert.equal(slots.length, 1);
  assert.notEqual(slots[0], oldSlot);
  noSecrets(await readFile(join(credentialDirectory, slots[0]!)));
  noSecrets(await readFile(join(f.state, 'state.sqlite3')));

  assert.equal(readEnvelope(await f.run(['auth', 'logout', '--profile', 'first'], 'none')).data.status, 'logged-out');
  const final = readEnvelope(await f.run(['auth', 'logout', '--profile', 'second'], 'store-only'));
  assert.equal(final.data.status, 'logged-out');
  assert.equal(final.data.cleanupPending, false);
  assert.deepEqual(await readdir(credentialDirectory), []);
  assert.equal(f.requests.length, 3);
});

test('a definitive OA rejection remains authentication exit 3', async (t) => {
  const f = await setup(t);
  f.setExchangeMode('unauthorized');
  const failed = readEnvelope(await f.run(['auth', 'login']), 3);
  assert.equal(failed.error.code, 'OA_AUTH_FAILED');
  assert.equal(failed.error.retryable, false);
  assert.equal(failed.meta.status, 'failed');
  assert.equal(f.requests.length, 2);
});

test('an exchange timeout persists uncertainty and explicit login uses a new authorization code', async (t) => {
  const f = await setup(t);
  f.setExchangeMode('stall');
  const failed = readEnvelope(await f.run(['auth', 'login', '--timeout', '2000']), 11);
  assert.equal(failed.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(failed.error.retryable, false);
  assert.equal(failed.meta.status, 'uncertain');
  assert.equal(f.requests.length, 2);
  const status = readEnvelope(await f.run(['auth', 'status'], 'none'));
  assert.equal(status.data.status, 'uncertain');
  assert.equal(status.data.accessExpiresAt, null);
  assert.equal(status.data.remoteVerified, false);
  assert.equal(f.requests.length, 2);

  f.setExchangeMode('success');
  const recovered = readEnvelope(await f.run(['auth', 'login']));
  assert.equal(recovered.data.status, 'active');
  assert.deepEqual(f.requests.map(({ path }) => path), [
    f.route('authorize'), f.route('access_token'), f.route('authorize'), f.route('access_token'),
  ]);
  assert.deepEqual(f.requests.filter(({ method }) => method === 'POST').map(({ body }) => JSON.parse(body).code), [
    codePrefix + '1', codePrefix + '2',
  ]);
});
