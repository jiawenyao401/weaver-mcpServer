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
const masterKey = Buffer.alloc(32, 122).toString('base64');
const appKey = 'INVOICE_CLI_SYNTHETIC_KEY', appSecret = 'INVOICE_CLI_SYNTHETIC_SECRET';
const accessToken = 'INVOICE_CLI_SYNTHETIC_ACCESS', refreshToken = 'INVOICE_CLI_SYNTHETIC_REFRESH', authorizationCode = 'INVOICE_CLI_SYNTHETIC_CODE';
const canary = 'INVOICE_CLI_PRIVATE_UNPROJECTED_DATA';
const operatorId = '9007199254740993123', infoId = '9007199254740993131', otherId = '9007199254740993132';
const invoiceNumber = '12345678901234567890', otherNumber = '00000000000000000001';
const totalLexeme = '9007199254740993.01000000000000000001';
const partialLexeme = '0.0100000000000000001';
const prefix = '/papi/openapi';
const routes = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`, person: `${prefix}/api/hrm/restful/queryEmployee`,
  sync: `${prefix}/api/inc/biz/v1/sync`, get: `${prefix}/api/inc/biz/v1/get`,
};
interface Result { code: number; stdout: string; stderr: string }
interface WireRequest { method: string | undefined; url: URL; body: string; headers: Record<string, string | string[] | undefined> }
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
function envelope(result: Result, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, canary]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Invoice output leaked a secret or unprojected body');
  }
  assert.equal(result.stderr, ''); assert.equal(result.stdout.trim().split('\n').length, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, value.error?.code);
  assert.equal(value.schemaVersion, 1); assert.equal(value.ok, expectedCode === 0);
  return value;
}
async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-invoice-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const history: WireRequest[] = [];
  const controls = { status: 200, businessCode: 0, rows: [{ id: infoId, number: invoiceNumber }],
    mode: 'normal' as 'normal' | 'empty' | 'short' | 'repeat' | 'changed-total' | 'conflict' | 'fid-only' | 'wrong-id' | 'item-rejected' | 'missing-amount' };
  function row(id: string, number: string) {
    const result: Record<string, unknown> = { id: rawNumber(id), number, comm_info: {
      pro: { date: '2026-05-18', sreim: 99, private: canary }, price: {
        total: rawNumber(totalLexeme), zreim: rawNumber('1.0'), reimingMoney: rawNumber(partialLexeme), private: canary,
      }, private: canary,
    }, private: canary };
    if (controls.mode === 'conflict') result.fid = rawNumber(otherId);
    if (controls.mode === 'fid-only') { delete result.id; result.fid = rawNumber(id); }
    if (controls.mode === 'missing-amount') result.comm_info = { pro: { sreim: 'unrecognized-state' } };
    return result;
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost'); const body = Buffer.concat(chunks).toString('utf8');
      history.push({ method: request.method, url, body, headers: request.headers });
      response.setHeader('Content-Type', 'application/json');
      const send = (value: unknown) => response.end(JSON.stringify(value));
      const data = (value: unknown) => send({ message: { errcode: 0 }, data: value, private: canary });
      if (url.pathname === routes.authorize && request.method === 'GET') send({ errcode: 0, code: authorizationCode });
      else if (url.pathname === routes.token && request.method === 'POST') send({ errcode: 0, accessToken, refreshToken, expires_in: 7200 });
      else if (url.searchParams.get('access_token') !== accessToken) { response.statusCode = 401; send({ errcode: 1, private: canary }); }
      else if (url.pathname === routes.person && request.method === 'POST') data({ current: 1, pageSize: 100, total: 1,
        data: [{ id: operatorId, username: '合成发票操作者', private: canary }] });
      else if ([routes.sync, routes.get].includes(url.pathname) && request.method === 'POST') {
        response.statusCode = controls.status;
        if (controls.status !== 200) { send({ message: { errcode: 1, errmsg: canary } }); return; }
        if (controls.businessCode) { send({ message: { errcode: controls.businessCode, errmsg: canary } }); return; }
        const input = JSON.parse(body) as { start_pos?: number; page_size?: number; ids?: string[] };
        if (url.pathname === routes.sync) {
          if (controls.mode === 'empty') { data({ total: 0 }); return; }
          const start = input.start_pos ?? 0, size = input.page_size ?? 100;
          const total = controls.mode === 'short' ? 1 : controls.mode === 'changed-total' && start > 0 ? controls.rows.length + 1 : controls.rows.length;
          const source = controls.mode === 'repeat' ? controls.rows.slice(0, size) : controls.rows.slice(start, start + size);
          data({ total, infos: controls.mode === 'short' ? [] : source.map(item => row(item.id, item.number)), private: canary });
        } else {
          if (controls.mode === 'empty') { data({ infos: [] }); return; }
          const selectedId = controls.mode === 'wrong-id' ? otherId : input.ids?.[0] ?? infoId;
          data({ infos: [{ ret: { ret: controls.mode === 'item-rejected' ? 9 : 0, private: canary },
            info: row(selectedId, invoiceNumber), private: canary }] });
        }
      } else { response.statusCode = 404; send({ message: { errcode: 1, errmsg: canary } }); }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections(); await closed;
  });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schemaVersion: 1, defaultProfile: 'invoice',
    profiles: { invoice: { connections: { oa: 'oa' } } }, connections: { oa: { provider: 'oa', environment: 'test',
      baseUrl: `http://127.0.0.1:${address.port}${prefix}`, tenantKey: 'synthetic-tenant', corpId: 'synthetic-corp', operatorId,
      appKeyRef: 'env:INVOICE_APP_KEY', appSecretRef: 'env:INVOICE_APP_SECRET' } } }), { mode: 0o600 });
  function run(args: string[]): Promise<Result> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, HOME: home, USERPROFILE: home,
          HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
          HUAQING_CREDENTIAL_MASTER_KEY: masterKey, INVOICE_APP_KEY: appKey, INVOICE_APP_SECRET: appSecret },
        timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      }); child.stdin?.end();
    });
  }
  const query = ['oa', 'invoice', 'query', '--number', invoiceNumber];
  const inspect = (id: string) => ['oa', 'invoice', 'inspect', '--info-id', id];
  return { history, controls, run, query, inspect, login: async () => { envelope(await run(['auth', 'login'])); } };
}

const expectedItem = { id: infoId, number: invoiceNumber, code: null, date: '2026-05-18', totalAmount: totalLexeme,
  reimbursement: { sreim: '99', treim: null, zreim: '1.0', reimingMoney: partialLexeme, reimedMoney: null } };

test('invoice CLI and API use source-confirmed requests and carry the exact query ID into inspect without rounding amounts', async t => {
  const f = await setup(t); await f.login();
  const input = { number: invoiceNumber, pageSize: 2, maxPages: 3 };
  const cli = envelope(await f.run([...f.query, '--page-size', '2', '--max-pages', '3']));
  const api = envelope(await f.run(['api', 'call', 'oa.invoice.query', '--json', JSON.stringify(input)]));
  assert.equal(cli.operation, 'oa.invoice.query'); assert.deepEqual(api.data, cli.data);
  assert.deepEqual(cli.data, { number: invoiceNumber, items: [expectedItem],
    coverage: { pagesRead: 1, recordsRead: 1, total: 1, complete: true, nextStart: null, scope: 'operator-visible', allReimbursementStates: true }, eligibility: 'unknown' });
  const foundId = cli.data.items[0].id as string;
  assert.equal(foundId, infoId);
  const detail = envelope(await f.run(f.inspect(foundId)));
  const apiDetail = envelope(await f.run(['api', 'call', 'oa.invoice.inspect', '--json', JSON.stringify({ infoId: foundId })]));
  assert.equal(detail.operation, 'oa.invoice.inspect'); assert.deepEqual(detail.data, { item: expectedItem, eligibility: 'unknown' });
  assert.deepEqual(apiDetail.data, detail.data);
  assert.deepEqual(f.history.map(item => item.url.pathname), [routes.authorize, routes.token, routes.person, routes.sync, routes.person, routes.sync, routes.person, routes.get, routes.person, routes.get]);
  for (const request of f.history.filter(item => [routes.sync, routes.get].includes(item.url.pathname))) {
    assert.equal(request.method, 'POST');
    assert.deepEqual([...request.url.searchParams].sort(), [['access_token', accessToken], ['userid', operatorId]]);
    assert.equal(request.headers.tenantkey, 'synthetic-tenant');
    for (const header of ['cookie', 'authorization', 'token', 'access_token', 'x-access-token']) assert.equal(request.headers[header], undefined, header);
    const body = JSON.parse(request.body); assert.equal(typeof body.userid, 'string'); assert.equal(body.userid, operatorId);
    assert.equal(Object.hasOwn(body, 'access_token'), false);
    if (request.url.pathname === routes.sync) assert.deepEqual(body, { content: invoiceNumber, sreim: '0', mask: 281474976710655,
      mext: 524287, page_size: 2, start_pos: 0, bill_type: 0, req_type: 1, flag: 0, userid: operatorId });
    else assert.deepEqual(body, { ids: [foundId], userid: operatorId });
  }
});

test('invoice inputs reject precision loss, invalid bounds and operator overrides before login or HTTP', async t => {
  const f = await setup(t);
  for (const input of [{ number: 123 }, { number: '0'.repeat(20) }, { number: '1'.repeat(19) }, { number: invoiceNumber, pageSize: 0 },
    { number: invoiceNumber, maxPages: 11 }, { number: invoiceNumber, userid: '999' }, { number: invoiceNumber, tenantKey: 'other' }]) {
    assert.equal(envelope(await f.run(['api', 'call', 'oa.invoice.query', '--json', JSON.stringify(input)]), 2).error.code, 'INVALID_INPUT');
  }
  for (const input of [{ infoId: 123 }, { infoId: '01' }, { infoId }, { infoId, userid: '999' }]) {
    if (Object.keys(input).length === 1 && input.infoId === infoId) continue;
    assert.equal(envelope(await f.run(['api', 'call', 'oa.invoice.inspect', '--json', JSON.stringify(input)]), 2).error.code, 'INVALID_INPUT');
  }
  envelope(await f.run([...f.query, '--userid', '999']), 2);
  assert.equal(envelope(await f.run(f.query), 3).error.code, 'OA_LOGIN_REQUIRED');
  assert.equal(f.history.length, 0);
});

test('the observed empty-total response normalizes absence of infos without inferring eligibility', async t => {
  const f = await setup(t); await f.login(); f.controls.mode = 'empty';
  const result = envelope(await f.run(f.query));
  assert.deepEqual(result.data, { number: invoiceNumber, items: [], coverage: { pagesRead: 1, recordsRead: 0, total: 0,
    complete: true, nextStart: null, scope: 'operator-visible', allReimbursementStates: true }, eligibility: 'unknown' });
  const before = f.history.length;
  assert.equal(envelope(await f.run(f.inspect(infoId)), 6).error.code, 'OA_INVOICE_RESPONSE_INVALID');
  assert.deepEqual(f.history.slice(before).map(item => item.url.pathname), [routes.person, routes.get]);
});

test('bounded invoice pagination reports incomplete coverage and discards fuzzy-number rows', async t => {
  const f = await setup(t); await f.login();
  f.controls.rows = [{ id: infoId, number: invoiceNumber }, { id: otherId, number: otherNumber }, { id: '9007199254740993133', number: invoiceNumber }];
  const bounded = envelope(await f.run([...f.query, '--page-size', '1', '--max-pages', '2']));
  assert.deepEqual(bounded.data.items, [expectedItem]);
  assert.deepEqual(bounded.data.coverage, { pagesRead: 2, recordsRead: 2, total: 3, complete: false, nextStart: 2, scope: 'operator-visible', allReimbursementStates: true });
  assert.equal(bounded.data.eligibility, 'unknown');
  const full = envelope(await f.run([...f.query, '--page-size', '1', '--max-pages', '3']));
  assert.deepEqual(full.data.items.map((item: { id: string }) => item.id), [infoId, '9007199254740993133']);
  assert.equal(full.data.coverage.complete, true); assert.equal(full.data.coverage.recordsRead, 3);
  const requests = f.history.filter(item => item.url.pathname === routes.sync);
  assert.deepEqual(requests.map(item => JSON.parse(item.body).start_pos), [0, 1, 0, 1, 2]);
});

test('duplicate pages, changed totals and a positive-total short page fail instead of returning partial data', async t => {
  const f = await setup(t); await f.login();
  f.controls.rows = [{ id: infoId, number: invoiceNumber }, { id: otherId, number: invoiceNumber }];
  for (const [mode, count] of [['repeat', 2], ['changed-total', 2], ['short', 1]] as const) {
    f.controls.mode = mode; const before = f.history.length;
    const result = envelope(await f.run([...f.query, '--page-size', '1']), 6);
    assert.equal(result.error.code, 'OA_INVOICE_PAGINATION_INCONSISTENT'); assert.equal(result.data, null);
    assert.equal(f.history.slice(before).filter(item => item.url.pathname === routes.sync).length, count);
  }
});

test('entity ID conflicts, missing IDs and item rejection fail without treating document IDs as invoice identities', async t => {
  const f = await setup(t); await f.login();
  for (const [mode, command, code] of [
    ['conflict', f.query, 'OA_INVOICE_RESPONSE_INVALID'], ['fid-only', f.query, 'OA_INVOICE_RESPONSE_INVALID'],
    ['conflict', f.inspect(infoId), 'OA_INVOICE_RESPONSE_INVALID'], ['fid-only', f.inspect(infoId), 'OA_INVOICE_RESPONSE_INVALID'],
    ['wrong-id', f.inspect(infoId), 'OA_INVOICE_RESPONSE_INVALID'], ['item-rejected', f.inspect(infoId), 'OA_INVOICE_BUSINESS_ERROR'],
  ] as const) {
    f.controls.mode = mode; const before = f.history.length;
    const result = envelope(await f.run(command), 6);
    assert.equal(result.error.code, code); assert.equal(result.data, null);
    assert.equal(f.history.length, before + 2);
  }
});

test('unknown reimbursement state and missing amount remain explicit unknown data', async t => {
  const f = await setup(t); await f.login(); f.controls.mode = 'missing-amount';
  const query = envelope(await f.run(f.query)); const inspect = envelope(await f.run(f.inspect(query.data.items[0].id as string)));
  assert.deepEqual(query.data.items, [{ id: infoId, number: invoiceNumber, code: null, date: null, totalAmount: null,
    reimbursement: { sreim: 'unrecognized-state', treim: null, zreim: null, reimingMoney: null, reimedMoney: null } }]);
  assert.deepEqual(inspect.data.item, query.data.items[0]);
  assert.equal(query.data.eligibility, 'unknown'); assert.equal(inspect.data.eligibility, 'unknown');
});

test('business errors and HTTP failures never retry or fall back to cookies or an unversioned route', async t => {
  const f = await setup(t); await f.login();
  for (const [status, businessCode, exitCode, code] of [
    [200, 100010, 6, 'OA_BUSINESS_ERROR'], [200, 9, 6, 'OA_BUSINESS_ERROR'], [503, 0, 5, 'OA_HTTP_ERROR'],
  ] as const) for (const command of [f.query, f.inspect(infoId)]) {
    f.controls.status = status; f.controls.businessCode = businessCode; const before = f.history.length;
    const failure = envelope(await f.run(command), exitCode);
    assert.equal(failure.error.code, code); assert.equal(failure.error.retryable, false); assert.equal(failure.data, null);
    assert.deepEqual(f.history.slice(before).map(item => item.url.pathname), [routes.person, command[2] === 'query' ? routes.sync : routes.get]);
  }
});
