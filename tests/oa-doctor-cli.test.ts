import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 109).toString('base64');
const appKey = 'OA_DOCTOR_FIXTURE_APP_KEY';
const appSecret = 'OA_DOCTOR_FIXTURE_APP_SECRET';
const accessToken = 'OA_DOCTOR_FIXTURE_ACCESS';
const refreshToken = 'OA_DOCTOR_FIXTURE_REFRESH';
const authorizationCode = 'OA_DOCTOR_FIXTURE_CODE';
const employeeName = 'OA_DOCTOR_PRIVATE_EMPLOYEE';
const todoName = 'OA_DOCTOR_PRIVATE_TODO';
const todoId = '9007199254740993999';
const operatorId = '9007199254740993123';
const prefix = '/papi/openapi';
const routes = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`, refresh: `${prefix}/oauth2/refresh_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`,
  todo: `${prefix}/api/workflow/list/paService/v1/getToDoWorkflowRequestList`,
};
const live = ['doctor', '--provider', 'oa', '--live'];
const canaries = [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, employeeName, todoName, todoId];
type SecretMode = 'all' | 'store-only' | 'none';
interface Result { code: number; stdout: string; stderr: string }
interface HttpFailure { status: number; retryAfter?: string; invalidData?: boolean }

function noPrivateData(content: string | Buffer) {
  for (const canary of canaries) assert.equal(content.includes(canary), false, 'Doctor output contains synthetic private data');
}

function envelope(result: Result, expectedCode = 0) {
  noPrivateData(result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, body.error?.code);
  assert.equal(body.ok, expectedCode === 0);
  assert.equal(body.schemaVersion, 1);
  return body;
}

async function snapshot(directory: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) entries.push({ name: entry.name, files: await snapshot(path) });
    else {
      const metadata = await stat(path);
      entries.push({ name: entry.name, modified: metadata.mtimeMs, bytes: metadata.size,
        hash: createHash('sha256').update(await readFile(path)).digest('hex') });
    }
  }
  return entries;
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-doctor-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateHome = join(home, 'state');
  const configPath = join(home, 'config.json');
  const history: { path: string; body: string; token: string | null }[] = [];
  const controls = { empty: false, stallPerson: false, stallRefresh: false,
    failures: [] as HttpFailure[], beforePerson: null as (() => Promise<void>) | null };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const respond = async () => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const body = Buffer.concat(chunks).toString('utf8');
        history.push({ path: url.pathname, body, token: url.searchParams.get('access_token') });
        res.setHeader('Content-Type', 'application/json');
        const data = (value: unknown) => res.end(JSON.stringify({ message: { errcode: 0 }, data: value }));
        if (url.pathname === routes.authorize && req.method === 'GET') {
          res.end(JSON.stringify({ errcode: 0, code: authorizationCode }));
        } else if (url.pathname === routes.token && req.method === 'POST') {
          res.end(JSON.stringify({ errcode: 0, accessToken, refreshToken, expires_in: 7200 }));
        } else if (url.pathname === routes.refresh && req.method === 'POST' && controls.stallRefresh) {
          res.write('{"errcode":0,');
        } else if (url.searchParams.get('access_token') !== accessToken) {
          res.statusCode = 401;
          data(null);
        } else if (url.pathname === routes.person && req.method === 'POST') {
          if (controls.stallPerson) { res.write('{"message":'); return; }
          await controls.beforePerson?.();
          const { ids: [id] } = JSON.parse(body) as { ids: [string] };
          data({ current: 1, pageSize: 100, total: 1, data: [{ id, username: employeeName, user_id: '99', secret: appSecret }] });
        } else if (url.pathname === routes.todo && req.method === 'POST') {
          const failure = controls.failures.shift();
          if (failure) {
            res.statusCode = failure.status;
            if (failure.retryAfter !== undefined) res.setHeader('Retry-After', failure.retryAfter);
            data(failure.invalidData ? { unexpected: appSecret } : null);
          } else data(controls.empty ? [] : [{ requestId: todoId, requestName: todoName, privateNotes: appSecret }]);
        } else {
          res.statusCode = 404;
          data(null);
        }
      };
      void respond().catch(() => res.destroy());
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
  const connection: { provider: string; environment: string; baseUrl: string; tenantKey: string; corpId: string;
    appKeyRef: string; appSecretRef: string; operatorId?: string } = {
    provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_DOCTOR_APP_KEY', appSecretRef: 'env:OA_DOCTOR_APP_SECRET',
  };
  const config = {
    schemaVersion: 1, defaultProfile: 'first',
    connections: { 'fixture-oa': connection, 'other-oa': { ...connection, operatorId: '90002' } },
    profiles: { first: { connections: { oa: 'fixture-oa' } }, second: { connections: { oa: 'other-oa' } } },
  };
  const saveConfig = () => writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await saveConfig();
  let clockModule: string | undefined;
  async function advanceClock() {
    const file = join(home, 'advance-clock.mjs');
    await writeFile(file, 'const actualNow = Date.now; Date.now = () => actualNow() + 7200000;\n', { mode: 0o600 });
    clockModule = pathToFileURL(file).href;
  }

  function run(args: string[], secrets: SecretMode = 'all'): Promise<Result> {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: stateHome,
      HUAQING_CREDENTIAL_STORE: 'encrypted-file',
      ...(secrets === 'none' ? {} : { HUAQING_CREDENTIAL_MASTER_KEY: masterKey }),
      ...(secrets === 'all' ? { OA_DOCTOR_APP_KEY: appKey, OA_DOCTOR_APP_SECRET: appSecret } : {}),
    };
    const preload = clockModule === undefined ? [] : ['--import', clockModule];
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', ...preload, entry, ...args, '--format', 'json', '--non-interactive'], {
        env, timeout: 15_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  }
  const login = async () => { envelope(await run(['auth', 'login'])); };
  return { home, stateHome, history, controls, config, connection, saveConfig, run, login, advanceClock };
}

function assertLive(body: ReturnType<typeof envelope>, before: number, after: number) {
  assert.equal(body.operation, 'system.doctor');
  assert.equal(typeof body.data.version, 'string');
  assert.equal(body.data.node, process.version);
  assert.ok(Number.isSafeInteger(body.data.probe.checkedAt));
  assert.ok(body.data.probe.checkedAt >= before && body.data.probe.checkedAt <= after);
  assert.deepEqual(body.data, {
    version: body.data.version, node: process.version, provider: 'oa', profile: 'first', connection: 'fixture-oa', operatorId,
    remoteVerified: true, permissionsVerified: false,
    probe: { operation: 'oa.workflow.todo', page: 1, pageSize: 1, checkedAt: body.data.probe.checkedAt },
  });
}

test('default and live=false doctor stay offline without credentials or state file changes', async (t) => {
  const f = await setup(t);
  const original = envelope(await f.run(['doctor'], 'none'));
  assert.equal(original.data.remoteVerified, false);
  assert.equal(original.data.configuration, 'valid');
  const explicit = envelope(await f.run(['api', 'call', 'system.doctor', '--json', '{"provider":"oa","live":false}'], 'none'));
  assert.deepEqual(explicit.data, original.data);
  assert.equal(f.history.length, 0);
  await assert.rejects(stat(f.stateHome), { code: 'ENOENT' });

  await f.login();
  const stored = await snapshot(f.stateHome);
  const local = envelope(await f.run(['doctor', '--provider', 'oa'], 'none'));
  assert.deepEqual(local.data, original.data);
  assert.deepEqual(await snapshot(f.stateHome), stored);
  assert.deepEqual(f.history.map(request => request.path), [routes.authorize, routes.token]);
});

test('live doctor requires explicit login, an operator and readable credentials before business requests', async (t) => {
  const f = await setup(t);
  assert.equal(envelope(await f.run(live), 3).error.code, 'OA_LOGIN_REQUIRED');
  assert.equal(f.history.length, 0);
  delete f.connection.operatorId;
  await f.saveConfig();
  assert.equal(envelope(await f.run(live), 2).error.code, 'OA_OPERATOR_REQUIRED');
  assert.equal(f.history.length, 0);
  f.connection.operatorId = operatorId;
  await f.saveConfig();
  await f.login();
  const missing = envelope(await f.run(live, 'store-only'), 3);
  assert.equal(missing.error.code, 'CREDENTIAL_REFERENCE_UNAVAILABLE');
  assert.equal(missing.data, null);
  assert.deepEqual(f.history.map(request => request.path), [routes.authorize, routes.token]);
});

test('CLI and API probe one todo item and expose the same minimal proof for empty and full pages', async (t) => {
  const f = await setup(t);
  await f.login();
  for (const [args, empty] of [
    [live, false], [['doctor', '--live'], true],
    [['api', 'call', 'system.doctor', '--json', '{"live":true,"provider":"oa"}'], false],
  ] as const) {
    f.controls.empty = empty;
    const before = Date.now();
    const body = envelope(await f.run([...args]));
    assertLive(body, before, Date.now());
  }
  const output = join(f.home, 'doctor proof.json');
  const before = Date.now();
  const saved = envelope(await f.run([...live, '--output', output]));
  const bytes = await readFile(output);
  noPrivateData(bytes);
  const data = JSON.parse(bytes.toString('utf8'));
  assertLive({ operation: 'system.doctor', data }, before, Date.now());
  assert.deepEqual(saved.data, { path: output, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.deepEqual(f.history.map(request => request.path), [
    routes.authorize, routes.token, ...Array.from({ length: 4 }, () => [routes.person, routes.todo]).flat(),
  ]);
  for (const request of f.history.filter(record => record.path === routes.todo)) {
    assert.equal(request.token, accessToken);
    assert.match(request.body, new RegExp(`"userid":${operatorId}[,}]`));
    const body = JSON.parse(request.body.replace(`"userid":${operatorId}`, `"userid":"${operatorId}"`));
    assert.deepEqual(body, { userid: operatorId, pageNo: 1, pageSize: 1, condition: { resultDataParam: { needCurrentNode: true } } });
  }
});

test('401, 403 and malformed probe responses fail with recovery hints and no remote verification', async (t) => {
  const f = await setup(t);
  await f.login();
  for (const [failure, exitCode, code] of [
    [{ status: 401 }, 3, 'OA_AUTH_FAILED'], [{ status: 403 }, 4, 'OA_PERMISSION_DENIED'],
    [{ status: 200, invalidData: true }, 6, 'OA_WORKFLOW_RESPONSE_INVALID'],
  ] as const) {
    f.controls.failures.push(failure);
    const failed = envelope(await f.run(live), exitCode);
    assert.equal(failed.error.code, code);
    assert.equal(typeof failed.error.hint, 'string');
    assert.ok(failed.error.hint.length > 0);
    assert.equal(failed.data, null);
    assert.equal(failed.meta.status, 'failed');
  }
  assert.equal(f.history.filter(request => request.path === routes.person).length, 3);
  assert.equal(f.history.filter(request => request.path === routes.todo).length, 3);
});

test('timeouts cannot report success and an uncertain refresh remains exit 11 without replay', async (t) => {
  const f = await setup(t);
  await f.login();
  f.controls.stallPerson = true;
  const timedOut = envelope(await f.run([...live, '--timeout', '500']), 5);
  assert.ok(['TIMEOUT', 'OA_TIMEOUT'].includes(timedOut.error.code));
  assert.equal(timedOut.data, null);
  assert.equal(f.history.some(request => request.path === routes.todo), false);

  const uncertain = await setup(t);
  await uncertain.login();
  await uncertain.advanceClock();
  uncertain.controls.stallRefresh = true;
  const lost = envelope(await uncertain.run([...live, '--timeout', '500']), 11);
  assert.equal(lost.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(lost.meta.status, 'uncertain');
  assert.equal(lost.error.retryable, false);
  assert.equal(lost.data, null);
  const paths = uncertain.history.map(request => request.path);
  assert.deepEqual(paths, [routes.authorize, routes.token, routes.refresh]);
  const again = envelope(await uncertain.run(live), 11);
  assert.equal(again.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.deepEqual(uncertain.history.map(request => request.path), paths);
});

test('changing the config file and default profile during personnel verification cannot switch the probe target', async (t) => {
  const f = await setup(t);
  await f.login();
  f.controls.beforePerson = async () => {
    f.config.defaultProfile = 'second';
    f.connection.baseUrl = f.connection.baseUrl.replace(prefix, '/changed-target');
    f.connection.operatorId = '90003';
    await f.saveConfig();
  };
  const before = Date.now();
  const body = envelope(await f.run(live));
  assertLive(body, before, Date.now());
  assert.deepEqual(f.history.map(request => request.path), [routes.authorize, routes.token, routes.person, routes.todo]);
  const person = JSON.parse(f.history.find(request => request.path === routes.person)!.body);
  assert.deepEqual(person.ids, [operatorId]);
});

test('503 retries only the probe and a Retry-After beyond the deadline prevents another attempt', async (t) => {
  const f = await setup(t);
  await f.login();
  f.controls.failures.push({ status: 503 }, { status: 503 });
  const before = Date.now();
  assertLive(envelope(await f.run(live)), before, Date.now());
  assert.deepEqual(f.history.map(request => request.path), [routes.authorize, routes.token, routes.person, routes.todo, routes.todo, routes.todo]);
  f.controls.failures.push({ status: 429, retryAfter: '120' });
  const limited = envelope(await f.run([...live, '--timeout', '5000']), 5);
  assert.equal(limited.error.code, 'OA_RATE_LIMITED');
  assert.equal(limited.data, null);
  assert.equal(typeof limited.error.hint, 'string');
  assert.deepEqual(f.history.map(request => request.path), [
    routes.authorize, routes.token, routes.person, routes.todo, routes.todo, routes.todo, routes.person, routes.todo,
  ]);
});
