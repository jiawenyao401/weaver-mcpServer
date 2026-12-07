import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runOaPersonResolve } from '../src/providers/oa/identity.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 83).toString('base64');
const appKey = 'OA_IDENTITY_TEST_APP_KEY';
const appSecret = 'OA_IDENTITY_TEST_APP_SECRET';
const accessToken = 'OA_IDENTITY_TEST_ACCESS_TOKEN';
const refreshToken = 'OA_IDENTITY_TEST_REFRESH_TOKEN';
const code = 'OA_IDENTITY_TEST_CODE';
const personPath = '/papi/openapi/api/hrm/restful/queryEmployee';
const operatorId = '9007199254740993123';
const formalName = '合成人员甲';
const personCommand = ['oa', 'person', 'resolve'];
const showCommand = ['oa', 'identity', 'show'];
const verifyCommand = ['oa', 'identity', 'verify'];
type PersonMode = 'valid' | 'safe-id' | 'unsafe-id' | 'stall-page';

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-identity-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateHome = join(home, 'state');
  const dbPath = join(stateHome, 'state.sqlite3');
  const configPath = join(home, 'config.json');
  const authRequests: string[] = [];
  const personRequests: { method: string | undefined; token: string | null; body: Record<string, unknown> }[] = [];
  let mode: PersonMode = 'valid';
  let stallExchange = false;
  const http = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(Buffer.from(part)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      res.setHeader('Content-Type', 'application/json');
      const authorizationPath = '/papi/openapi/oauth2/authorize';
      const tokenPath = '/papi/openapi/oauth2/access_token';
      if (url.pathname === authorizationPath && req.method === 'GET') {
        authRequests.push(url.pathname);
        res.end(JSON.stringify({ errcode: 0, code }));
        return;
      }
      if (url.pathname === tokenPath && req.method === 'POST') {
        authRequests.push(url.pathname);
        if (stallExchange) res.write('{"errcode":0,');
        else res.end(JSON.stringify({ errcode: 0, accessToken, refreshToken, expires_in: 7200 }));
        return;
      }
      if (url.pathname !== personPath || req.method !== 'POST') {
        res.statusCode = 404;
        res.end(JSON.stringify({ errcode: 'unexpected-route' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>;
      const token = url.searchParams.get('access_token');
      personRequests.push({ method: req.method, token, body });
      if (token !== accessToken) {
        res.statusCode = 401;
        res.end(JSON.stringify({ errcode: 'rejected-token' }));
        return;
      }

      const current = body.current;
      const page = (rows: unknown[], total: number) => JSON.stringify({
        message: { errcode: '0' }, data: { current, pageSize: 100, total, data: rows },
      });
      const selected = { id: operatorId, username: formalName, userId: '77', user_id: '88' };
      if (mode === 'safe-id') {
        res.end(page([{ ...selected, id: 123 }], 1));
      } else if (mode === 'unsafe-id') {
        res.end(page([{ ...selected, id: 'RAW_INTEGER' }], 1).replace('"RAW_INTEGER"', operatorId));
      } else if (body.ids !== undefined) {
        res.end(page([selected], 1));
      } else if (current === 1) {
        const candidates = Array.from({ length: 100 }, (_, index) => ({ id: String(index + 1), username: `${formalName}邻${index}` }));
        if (mode === 'stall-page') candidates[0] = selected;
        res.end(page(candidates, 101));
      } else if (mode === 'stall-page') {
        res.write('{"message":');
      } else {
        res.end(page([selected], 101));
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
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_FIXTURE_APP_KEY', appSecretRef: 'env:OA_FIXTURE_APP_SECRET',
  };
  const config = {
    schemaVersion: 1,
    defaultProfile: 'first',
    profiles: { first: { connections: { oa: 'main' } }, second: { connections: { oa: 'main' } } },
    connections: { main: { ...connection }, alternate: { ...connection } },
  };
  const saveConfig = () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await saveConfig();

  const environment = (secrets = true): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: stateHome,
    HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    ...(secrets ? { HUAQING_CREDENTIAL_MASTER_KEY: masterKey, OA_FIXTURE_APP_KEY: appKey, OA_FIXTURE_APP_SECRET: appSecret } : {}),
  });

  function run(args: string[], secrets = true): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: environment(secrets), timeout: 15_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  }

  return { run, environment, authRequests, personRequests, config, configPath, dbPath, saveConfig,
    stallTokenExchange: () => { stallExchange = true; },
    setMode: (value: PersonMode) => { mode = value; } };
}

function envelope(result: { code: number; stdout: string; stderr: string }, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, code]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Fixture credentials must not be printed');
  }
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, body.error?.code);
  assert.equal(body.ok, expectedCode === 0);
  assert.equal(body.schemaVersion, 1);
  return body;
}

test('person resolution reads complete pages and identity verification stores evidence only for the selected profile', async (t) => {
  const f = await setup(t);
  envelope(await f.run(['auth', 'login']));
  const originalConfig = await readFile(f.configPath);
  assert.deepEqual(envelope(await f.run(showCommand, false)).data, {
    provider: 'oa', profile: 'first', connection: 'main', operatorId,
    verificationStatus: 'unverified', verifiedAt: null, expiresAt: null, source: null, permissionsVerified: false,
  });

  const verified = envelope(await f.run(['api', 'call', 'oa.identity.verify']));
  assert.equal(verified.operation, 'oa.identity.verify');
  const proof = verified.data;
  assert.deepEqual(proof, {
    provider: 'oa', profile: 'first', connection: 'main', operatorId,
    verificationStatus: 'verified', verifiedAt: proof.verifiedAt, expiresAt: proof.expiresAt,
    source: 'oa.queryEmployee.id', permissionsVerified: false,
  });
  assert.ok(Number.isSafeInteger(proof.verifiedAt) && proof.verifiedAt > 0);
  assert.ok(Number.isSafeInteger(proof.expiresAt) && proof.expiresAt > proof.verifiedAt);
  assert.deepEqual(f.personRequests[0]?.body, { ids: [operatorId], current: 1, pageSize: 100, returnFieldList: ['id', 'username', 'department'] });

  const resolved = envelope(await f.run([...personCommand, '--name', formalName]));
  assert.equal(resolved.operation, 'oa.person.resolve');
  assert.deepEqual(resolved.data, { operatorId, name: formalName });
  assert.deepEqual(f.personRequests.slice(1), [1, 2].map(current => ({
    method: 'POST', token: accessToken, body: { nameLikeList: [formalName], current, pageSize: 100 },
  })));
  assert.deepEqual(await readFile(f.configPath), originalConfig);

  // The same application session, connection and operator must not make another profile verified.
  envelope(await f.run(['auth', 'login', '--profile', 'second']));
  const verifiedDb = await readFile(f.dbPath);
  assert.deepEqual(envelope(await f.run(showCommand, false)).data, proof);
  assert.deepEqual(envelope(await f.run([...showCommand, '--profile', 'second'], false)).data, {
    ...proof, profile: 'second', verificationStatus: 'unverified', verifiedAt: null, expiresAt: null, source: null,
  });
  assert.deepEqual(await readFile(f.dbPath), verifiedDb);

  f.config.connections.main.operatorId = '42';
  await f.saveConfig();
  const changedOperator = envelope(await f.run(showCommand, false)).data;
  assert.equal(changedOperator.operatorId, '42');
  assert.equal(changedOperator.verificationStatus, 'stale');
  f.config.connections.main.operatorId = operatorId;
  f.config.profiles.first.connections.oa = 'alternate';
  await f.saveConfig();
  const changedConnection = envelope(await f.run(showCommand, false)).data;
  assert.equal(changedConnection.connection, 'alternate');
  assert.equal(changedConnection.verificationStatus, 'stale');
  assert.deepEqual(await readFile(f.dbPath), verifiedDb);
  assert.equal(f.authRequests.length, 2);
  assert.equal(f.personRequests.length, 3);
});

test('personnel requests require an explicitly logged-in profile and matching application credentials', async (t) => {
  const f = await setup(t);
  const commands = [[...personCommand, '--id', operatorId], verifyCommand];
  for (const command of commands) {
    assert.equal(envelope(await f.run(command), 3).error.code, 'OA_LOGIN_REQUIRED');
  }
  assert.equal(f.authRequests.length, 0);
  envelope(await f.run(['auth', 'login']));
  for (const command of commands) {
    assert.equal(envelope(await f.run(command, false), 3).error.code, 'CREDENTIAL_REFERENCE_UNAVAILABLE');
  }
  f.config.connections.main.tenantKey = 'fixture-other-tenant';
  await f.saveConfig();
  for (const command of commands) {
    assert.equal(envelope(await f.run(command), 2).error.code, 'AUTH_BINDING_CONFLICT');
  }
  f.config.connections.main.tenantKey = 'fixture-tenant';
  await f.saveConfig();
  envelope(await f.run(['auth', 'logout']));
  for (const command of commands) {
    assert.equal(envelope(await f.run(command), 3).error.code, 'OA_LOGIN_REQUIRED');
  }
  assert.equal(f.authRequests.length, 2);
  assert.equal(f.personRequests.length, 0);
});

test('person resolution rejects numeric OA IDs on the actual wire', async (t) => {
  const f = await setup(t);
  envelope(await f.run(['auth', 'login']));
  for (const [mode, errorCode] of [['safe-id', 'OA_OPERATOR_ID_INVALID'], ['unsafe-id', 'OA_PROTOCOL_ERROR']] as const) {
    f.setMode(mode);
    const failed = envelope(await f.run(['api', 'call', 'oa.person.resolve', '--json', JSON.stringify({ name: formalName })]), 6);
    assert.equal(failed.error.code, errorCode);
    assert.equal(failed.data, null);
  }
  assert.equal(f.authRequests.length, 2);
  assert.equal(f.personRequests.length, 2);
});

test('identity verification preserves uncertain authentication without attempting a personnel request', async (t) => {
  const f = await setup(t);
  f.stallTokenExchange();
  const login = envelope(await f.run(['auth', 'login', '--timeout', '2000']), 11);
  assert.equal(login.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(envelope(await f.run(['auth', 'status'], false)).data.status, 'uncertain');

  const failure = envelope(await f.run(verifyCommand), 11);
  assert.equal(failure.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(failure.error.retryable, false);
  assert.equal(failure.meta.status, 'uncertain');
  assert.equal(failure.data, null);
  assert.deepEqual(f.authRequests, ['/papi/openapi/oauth2/authorize', '/papi/openapi/oauth2/access_token']);
  assert.equal(f.personRequests.length, 0);
});

test('a stalled next page exhausts the command deadline without returning an earlier match', async (t) => {
  const f = await setup(t);
  envelope(await f.run(['auth', 'login']));
  f.setMode('stall-page');
  const failed = envelope(await f.run([...personCommand, '--name', formalName, '--timeout', '2000']), 5);
  assert.ok(['TIMEOUT', 'OA_TIMEOUT'].includes(failed.error.code));
  assert.equal(failed.meta.status, 'failed');
  assert.equal(failed.data, null);
  assert.deepEqual(f.personRequests.map(request => request.body.current), [1, 2]);
  assert.equal(f.authRequests.length, 2);
});

test('person resolution classifies its own budget expiration as an OA timeout without the CLI timer', async (t) => {
  const f = await setup(t);
  envelope(await f.run(['auth', 'login']));
  f.setMode('stall-page');
  await assert.rejects(runOaPersonResolve({ name: formalName }, {
    config: { env: f.environment() }, signal: new AbortController().signal, timeoutMs: 1500,
  }), { code: 'OA_TIMEOUT', exitCode: 5 });
  assert.deepEqual(f.personRequests.map(request => request.body.current), [1, 2]);
  assert.equal(f.authRequests.length, 2);
});
