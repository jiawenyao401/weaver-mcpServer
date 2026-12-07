import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { Ajv } from 'ajv';
import { rawRoutes, buildRawSchemas, resolveRawRoute } from '../src/catalog/raw.js';
import { operations } from '../src/catalog/operations.js';
import { runRawRequest } from '../src/runtime/raw.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { runOaAuth } from '../src/providers/oa/session.js';

const operatorId = '9007199254740993123', requestId = '9007199254740993124', infoId = '9007199254740993125';
const number = '12345678901234567890';
const inputs: Readonly<Record<string, Record<string, unknown>>> = {
  'oa.person.resolve': { id: operatorId }, 'oa.workflow.todo': { page: 1, pageSize: 1 },
  'oa.workflow.detail': { requestId }, 'oa.workflow.fields': { formId: '123' },
  'oa.invoice.query': { number, pageSize: 1, maxPages: 1 }, 'oa.invoice.inspect': { infoId },
};
const context: ExecutionContext = { config: { configPath: '/does/not/exist' }, signal: new AbortController().signal };
function request(operation: string, input: Record<string, unknown> = inputs[operation]!) {
  const route = rawRoutes.find(item => item.operation === operation)!;
  return { provider: route.provider, method: route.method, path: route.path, input };
}

test('finite raw routes forward an immutable business snapshot and the same invocation context to existing operations', async () => {
  const seen: string[] = [];
  for (const route of rawRoutes) {
    const value = request(route.operation), result = { source: route.operation };
    const response = await runRawRequest(value, context, async (operation, business, invocation) => {
      seen.push(operation); assert.equal(invocation, context); assert.deepEqual(business, value.input); assert.notEqual(business, value.input);
      assert.equal(Object.hasOwn(business, 'path'), false); assert.equal(Object.hasOwn(business, 'method'), false); return result;
    });
    assert.equal(response, result);
  }
  assert.equal(seen.length, 6); assert.equal(new Set(seen).size, 6);
  assert.ok(rawRoutes.every(route => Object.isFrozen(route))); assert.equal(Object.isFrozen(rawRoutes), true);
});

test('raw schema joins exact route tuples to authoritative business schemas and refuses write or ambiguous targets', () => {
  const schema = buildRawSchemas(operations), validate = new Ajv({ strict: true }).compile(schema.inputSchema);
  for (const route of rawRoutes) {
    assert.equal(validate(request(route.operation)), true, route.operation);
    assert.equal(validate(request(route.operation, { ...inputs[route.operation], userid: '42' })), false, route.operation);
  }
  assert.equal(validate({ ...request('oa.workflow.detail'), method: 'POST' }), false);
  assert.equal(validate({ ...request('oa.workflow.detail'), path: '/api/arbitrary' }), false);
  assert.equal(validate({ ...request('oa.workflow.detail'), headers: { authorization: 'private' } }), false);
  const changed = operations.map(operation => operation.id === 'oa.workflow.detail' ? { ...operation, effects: ['remote-write'] } : operation);
  assert.throws(() => buildRawSchemas(changed), /existing unmetered read/);
  assert.throws(() => buildRawSchemas([...operations, operations.find(operation => operation.id === 'oa.workflow.detail')!]), /existing unmetered read/);
});

test('raw unknown and malicious destinations fail without dispatch, input reflection, credentials or HTTP', async t => {
  let http = 0, dispatch = 0; t.mock.method(globalThis, 'fetch', async () => { http++; throw new Error('No raw network allowed'); });
  const base = request('oa.workflow.detail');
  for (const value of [
    { ...base, path: '/api/unknown' }, { ...base, method: 'POST' }, { ...base, provider: 'unconfigured' },
    { ...base, path: 'https://private-secret@attacker.invalid/api/path' }, { ...base, path: '//attacker.invalid/path' },
    { ...base, path: base.path + '?userid=42' }, { ...base, path: base.path + '#token=private-secret' },
    { ...base, path: '/api/../api/fna/workflow/core/paService/v1/getWorkflowRequest' },
    { ...base, path: '/%61pi/fna/workflow/core/paService/v1/getWorkflowRequest' },
    { ...base, path: '/api/workflow/submit' },
  ]) {
    await assert.rejects(runRawRequest(value, context, async () => { dispatch++; return {}; }), error => {
      const failure = error as { code: string; exitCode: number; message: string };
      assert.equal(failure.code, 'UNSUPPORTED_ENDPOINT'); assert.equal(failure.exitCode, 6); assert.equal(failure.message.includes('private-secret'), false); return true;
    });
  }
  for (const extra of [{ token: 'private-secret' }, { userid: '42' }, { headers: { authorization: 'private-secret' } },
    { query: { userid: '42' } }, { url: 'https://attacker.invalid' }, { baseUrl: 'https://attacker.invalid' }]) {
    await assert.rejects(runRawRequest({ ...base, ...extra }, context, async () => { dispatch++; return {}; }), { code: 'INVALID_INPUT', exitCode: 2 });
  }
  let invoked = false; const getter = Object.defineProperty({ ...base }, 'path', { enumerable: true, get() { invoked = true; return base.path; } });
  assert.throws(() => resolveRawRoute(getter), { code: 'INVALID_INPUT' }); assert.equal(invoked, false);
  assert.equal(dispatch, 0); assert.equal(http, 0);
});

test('raw business validation remains the existing execute guard and cannot accept operator or token overrides', async t => {
  let http = 0; t.mock.method(globalThis, 'fetch', async () => { http++; throw new Error('No raw network allowed'); });
  for (const route of rawRoutes) for (const extra of [{ userid: '42' }, { operatorId: '42' }, { token: 'secret' }, { headers: {} }]) {
    await assert.rejects(runRawRequest(request(route.operation, { ...inputs[route.operation], ...extra }), context, execute), { code: 'INVALID_INPUT', exitCode: 2 });
  }
  assert.equal(http, 0);
});

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-raw-')); t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json');
  const config = { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 73).toString('base64'), RAW_TEST_KEY: 'RAW_PRIVATE_KEY', RAW_TEST_SECRET: 'RAW_PRIVATE_SECRET' } };
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'test', profiles: { test: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'synthetic', corpId: 'synthetic',
      operatorId, appKeyRef: 'env:RAW_TEST_KEY', appSecretRef: 'env:RAW_TEST_SECRET' } } }));
  const history: { path: string; method: string; url: URL; bodyText: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    const parsed = new URL(String(url)), path = parsed.pathname.replace('/papi/openapi', ''), bodyText = String(options?.body ?? '{}');
    history.push({ path, method: options?.method ?? 'GET', url: parsed, bodyText });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value });
    if (path.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'RAW_PRIVATE_CODE' });
    if (path.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: 'RAW_PRIVATE_ACCESS', refreshToken: 'RAW_PRIVATE_REFRESH', expires_in: 7200 });
    if (path.endsWith('/queryEmployee')) return data({ current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: 'Synthetic operator' }] });
    if (path.endsWith('/getToDoWorkflowRequestList')) return data([{ requestId, workflowId: '123', requestName: 'Synthetic workflow' }]);
    if (path.endsWith('/getWorkflowRequest')) return data({ workflowBaseInfo: { requestId, workflowId: '123', requestName: 'Synthetic workflow', flowStatus: { code: 'draft', desc: '待提交' } }, formData: { dataDetails: [] } });
    if (path.endsWith('/getFieldById')) return Response.json({ message: { errcode: 0 }, formFields: [] });
    if (path.endsWith('/api/inc/biz/v1/sync')) return data({ total: 0, infos: [] });
    if (path.endsWith('/api/inc/biz/v1/get')) return data({ infos: [{ ret: { ret: 0 }, info: { id: infoId, number } }] });
    throw new Error('Unexpected synthetic raw request');
  });
  const invocation = { config, signal: new AbortController().signal };
  await runOaAuth('login', invocation); history.length = 0;
  return { invocation, history };
}

test('public api.raw maps all six source-confirmed routes through shared OA auth, configured actor and output projections', async t => {
  const f = await fixture(t);
  for (const route of rawRoutes) {
    const before = f.history.length;
    const result = await execute('api.raw', request(route.operation), f.invocation);
    const matching = f.history.slice(before).filter(call => call.path === route.path);
    assert.ok(matching.length >= 1, route.operation); assert.ok(matching.every(call => call.method === route.method));
    assert.equal(JSON.stringify(result).includes('RAW_PRIVATE'), false);
    if (route.operation !== 'oa.person.resolve') for (const call of matching) {
      if (route.operation === 'oa.workflow.todo') assert.match(call.bodyText, new RegExp('"userid":' + operatorId + '(?:[,}])'));
      else assert.equal(call.url.searchParams.get('userid'), operatorId);
      if (route.operation.startsWith('oa.invoice.')) assert.match(call.bodyText, new RegExp('"userid":"' + operatorId + '"(?:[,}])'));
    }
  }
});

test('public api.raw preserves unsupported endpoint6 and closed input2 before any HTTP', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('No public raw network allowed'); });
  await assert.rejects(execute('api.raw', { ...request('oa.workflow.detail'), path: '/api/unknown' }, context), { code: 'UNSUPPORTED_ENDPOINT', exitCode: 6 });
  await assert.rejects(execute('api.raw', { ...request('oa.workflow.detail'), token: 'private-secret' }, context), { code: 'INVALID_INPUT', exitCode: 2 });
  await assert.rejects(execute('api.raw', request('oa.workflow.detail', { requestId, userid: '42' }), context), { code: 'INVALID_INPUT', exitCode: 2 });
  assert.equal(calls, 0);
});

test('source raw CLI supports business files or full wrappers and retains unsupported/override/conflict errors', async t => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-raw-cli-')); t.after(() => rm(home, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const todo = rawRoutes.find(route => route.operation === 'oa.workflow.todo')!;
  const flags = ['--provider', 'oa', '--method', todo.method, '--path', todo.path];
  const business = join(home, 'business.json'); await writeFile(business, '{}');
  for (const [args, code, error] of [
    [[...flags, '--input', business], 2, 'CONFIG_NOT_FOUND'],
    [['--provider', 'oa', '--method', 'POST', '--path', '/api/unknown', '--json', '{}'], 6, 'UNSUPPORTED_ENDPOINT'],
    [[...flags, '--json', '{"userid":"42"}'], 2, 'INVALID_INPUT'],
    [['--json', JSON.stringify(request(todo.operation))], 2, 'CONFIG_NOT_FOUND'],
    [['--provider', 'oa', '--json', JSON.stringify(request(todo.operation))], 2, 'INPUT_CONFLICT'],
  ] as const) {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', entry, 'api', 'raw', ...args, '--config', join(home, 'missing.json'), '--format', 'json'], {
        timeout: 10000, maxBuffer: 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state') },
      }, (failure, stdout, stderr) => {
        if (failure && typeof failure.code !== 'number') { reject(failure); return; }
        resolve({ code: typeof failure?.code === 'number' ? failure.code : 0, stdout, stderr });
      });
    });
    assert.equal(result.code, code); assert.equal(result.stderr, ''); assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.equal(JSON.parse(result.stdout).error.code, error);
  }
});
