import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 113).toString('base64');
const appKey = 'OA_FORM_FIXTURE_APP_KEY';
const appSecret = 'OA_FORM_FIXTURE_APP_SECRET';
const accessToken = 'OA_FORM_FIXTURE_ACCESS';
const refreshToken = 'OA_FORM_FIXTURE_REFRESH';
const authorizationCode = 'OA_FORM_FIXTURE_CODE';
const privateField = 'OA_FORM_UNPROJECTED_PRIVATE_DATA';
const operatorId = '9007199254740993123';
const formId = '9007199254740993130';
const fieldId = '9007199254740993131';
const subFormId = '9007199254740993132';
const prefix = '/papi/openapi';
const routes = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`, refresh: `${prefix}/oauth2/refresh_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`, fields: `${prefix}/workflow/v2/getFieldById`,
};
const command = ['oa', 'workflow', 'fields', '--form-id', formId];
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
interface Result { code: number; stdout: string; stderr: string }
interface WireRequest { method: string | undefined; url: URL; body: string }

function envelope(result: Result, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, privateField]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Form output leaked a fixture secret or unprojected data');
  }
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, body.error?.code);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, expectedCode === 0);
  return body;
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-form-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const history: WireRequest[] = [];
  const controls = { expiresIn: 7200, stallRefresh: false, status: 200, response: 'normal' as 'normal' | 'missing' | 'badBoolean' };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const body = Buffer.concat(chunks).toString('utf8');
      history.push({ method: req.method, url, body });
      res.setHeader('Content-Type', 'application/json');
      const send = (payload: unknown) => res.end(JSON.stringify(payload));
      if (url.pathname === routes.authorize && req.method === 'GET') {
        send({ errcode: 0, code: authorizationCode });
      } else if (url.pathname === routes.token && req.method === 'POST') {
        send({ errcode: 0, accessToken, refreshToken, expires_in: controls.expiresIn });
      } else if (url.pathname === routes.refresh && req.method === 'POST' && controls.stallRefresh) {
        res.write('{"errcode":0,');
      } else if (url.searchParams.get('access_token') !== accessToken) {
        res.statusCode = 401;
        send({ errcode: 1, errmsg: privateField });
      } else if (url.pathname === routes.person && req.method === 'POST') {
        send({ message: { errcode: 0 }, data: { current: 1, pageSize: 100, total: 1,
          data: [{ id: operatorId, username: '合成人员', secret: privateField }] } });
      } else if (url.pathname === routes.fields && req.method === 'GET') {
        res.statusCode = controls.status;
        if (controls.status !== 200) { send({ errcode: 1, errmsg: privateField }); return; }
        const fields = [
          { id: rawNumber(fieldId), dataKey: 'amount', componentKey: 'Money', required: true, delete: false,
            subFormId: rawNumber(subFormId), title: privateField, type: privateField, internal: privateField },
          { id: '13', dataKey: 'reason', componentKey: 'Text', required: false, delete: false, subFormId: -1 },
          { id: '14', dataKey: null, componentKey: null, required: null, delete: null, subFormId: null },
          { id: '15', subForm: { id: rawNumber(subFormId), delete: true } },
        ];
        if (controls.response === 'missing') send({ message: { errcode: 0 }, data: fields, secret: privateField });
        else if (controls.response === 'badBoolean') send({ message: { errcode: 0 }, formFields: [{ id: fieldId, required: 'true', secret: privateField }] });
        else send({ message: { errcode: 0 }, formFields: fields, secret: privateField });
      } else {
        res.statusCode = 404;
        send({ errcode: 1 });
      }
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
  await writeFile(join(home, 'config.json'), JSON.stringify({
    schemaVersion: 1, defaultProfile: 'form-test',
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
      tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
      appKeyRef: 'env:OA_FORM_APP_KEY', appSecretRef: 'env:OA_FORM_APP_SECRET' } },
    profiles: { 'form-test': { connections: { oa: 'oa' } } },
  }), { mode: 0o600 });
  function run(args: string[]): Promise<Result> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
          HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
          HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey,
          OA_FORM_APP_KEY: appKey, OA_FORM_APP_SECRET: appSecret },
        timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  }
  return { history, controls, run, login: async () => { envelope(await run(['auth', 'login'])); } };
}

test('form fields CLI and API authenticate independently, verify each call and preserve exact field IDs', async (t) => {
  const f = await setup(t);
  await f.login();
  const direct = envelope(await f.run(command));
  const api = envelope(await f.run(['api', 'call', 'oa.workflow.fields', '--json', JSON.stringify({ formId })]));
  assert.equal(direct.operation, 'oa.workflow.fields');
  assert.equal(api.operation, direct.operation);
  assert.deepEqual(api.data, direct.data);
  assert.deepEqual(direct.data, { formId, fields: [
    { fieldId, dataKey: 'amount', componentKey: 'Money', required: true, deleted: false, subFormId },
    { fieldId: '13', dataKey: 'reason', componentKey: 'Text', required: false, deleted: false, subFormId: '-1' },
    ...['14', '15'].map(id => ({ fieldId: id, dataKey: null, componentKey: null, required: null, deleted: null,
      subFormId: null })),
  ] });
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.person, routes.fields, routes.person, routes.fields]);
  for (const request of f.history.filter(record => record.url.pathname === routes.person)) {
    assert.deepEqual(JSON.parse(request.body), { ids: [operatorId], current: 1, pageSize: 100, returnFieldList: ['id', 'username', 'department'] });
    assert.equal(request.url.searchParams.get('access_token'), accessToken);
  }
  for (const request of f.history.filter(record => record.url.pathname === routes.fields)) {
    assert.equal(request.method, 'GET');
    assert.equal(request.body, '');
    assert.deepEqual([...request.url.searchParams].sort(), [['access_token', accessToken], ['id', formId], ['userid', operatorId]]);
  }
});

test('form input rejects invalid IDs and actor overrides offline and never logs in implicitly', async (t) => {
  const f = await setup(t);
  for (const input of [{ formId: '0' }, { formId: 123 }, { formId, userid: '999' }]) {
    assert.equal(envelope(await f.run(['api', 'call', 'oa.workflow.fields', '--json', JSON.stringify(input)]), 2).error.code, 'INVALID_INPUT');
  }
  envelope(await f.run([...command, '--userid', '999']), 2);
  assert.equal(envelope(await f.run(command), 3).error.code, 'OA_LOGIN_REQUIRED');
  assert.equal(f.history.length, 0);
});

test('malformed form responses, forbidden access and transient HTTP errors retain their codes without retry', async (t) => {
  const f = await setup(t);
  await f.login();
  for (const [response, status, exitCode, code] of [
    ['missing', 200, 6, 'OA_FORM_RESPONSE_INVALID'], ['badBoolean', 200, 6, 'OA_FORM_RESPONSE_INVALID'],
    ['normal', 403, 4, 'OA_PERMISSION_DENIED'], ['normal', 503, 5, 'OA_HTTP_ERROR'],
  ] as const) {
    f.controls.response = response;
    f.controls.status = status;
    const before = f.history.length;
    const failure = envelope(await f.run(command), exitCode);
    assert.equal(failure.error.code, code);
    assert.equal(failure.error.retryable, false);
    assert.equal(failure.data, null);
    assert.deepEqual(f.history.slice(before).map(request => request.url.pathname), [routes.person, routes.fields]);
  }
});

test('form reading preserves refresh uncertainty 11 and subsequent reads do not replay it', async (t) => {
  const f = await setup(t);
  f.controls.expiresIn = 1;
  f.controls.stallRefresh = true;
  await f.login();
  const first = envelope(await f.run([...command, '--timeout', '1000']), 11);
  assert.equal(first.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(first.error.retryable, false);
  assert.equal(first.meta.status, 'uncertain');
  const before = f.history.length;
  const status = envelope(await f.run(['auth', 'status']));
  assert.equal(status.data.status, 'uncertain');
  const second = envelope(await f.run(command), 11);
  assert.equal(second.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(second.meta.status, 'uncertain');
  assert.equal(f.history.length, before);
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.refresh]);
  assert.deepEqual(JSON.parse(f.history[2]!.body), { grant_type: 'refresh_token', refresh_token: refreshToken });
});
