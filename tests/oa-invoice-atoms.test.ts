import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import { syntheticOfd } from './fixtures/oa/zip.js';

const uploadRoute = '/api/inc/file/v1/uploadFileSpilit';
const recognizeRoute = '/api/inc/biz/v1/ocr';
const facts = { number: '26317000000000000017', date: '2026-05-21', buyer: 'SYNTHETIC_RECOGNIZED_BUYER', totalAmount: '1218.00' };
const previewId = '9007199254740993999';
const previewCanary = 'PRIVATE_INVOICE_RECOGNITION_RESPONSE';
const { rawJSON } = JSON as JSON & { rawJSON(value: string): object };
const recognizedInfo = { id: previewId, number: facts.number, comm_info: {
  pro: { date: facts.date }, buyer: { company: facts.buyer }, price: { total: rawJSON('1218.000') },
}, private: previewCanary };

async function invoiceFixture(t: TestContext, fileType: 'pdf' | 'ofd' = 'pdf') {
  const actor = '9007199254740993101';
  const accountId = '9007199254740993199';
  const accessToken = 'SYNTHETIC_INVOICE_APPLICATION_TOKEN';
  const ocrMap = 'SYNTHETIC_PRIVATE_OCR_CONTEXT';
  const fileId = 'fixture:invoice-file-1';
  const bytes = fileType === 'ofd' ? syntheticOfd() : Buffer.from('%PDF-1.7\nSynthetic invoice original\n%%EOF\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-oa-invoice-atoms-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const name = `invoice.${fileType}`;
  const path = join(directory, name);
  const configPath = join(directory, 'config.json');
  const stateHome = join(directory, 'state');
  await writeFile(path, bytes, { mode: 0o600 });
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture',
    profiles: { fixture: { connections: { oa: 'oa' } }, other: { connections: { oa: 'oa' } } }, connections: {
      oa: { provider: 'oa', environment: 'test', baseUrl: 'https://invoice.example.invalid/papi/openapi',
        tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId: actor, appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET' },
    } }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: stateHome,
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 73).toString('base64'),
    FIXTURE_KEY: 'INVOICE_APP_KEY', FIXTURE_SECRET: 'INVOICE_APP_SECRET' } }, signal: new AbortController().signal, timeoutMs: 3000 };
  const routes: string[] = [];
  const response = { upload: 'valid' as 'valid' | 'invalid' | 'lost', recognition: 'valid' as 'valid' | 'ambiguous' };
  t.mock.method(globalThis, 'fetch', async (source: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(source));
    assert.equal(url.hostname, 'invoice.example.invalid');
    const route = url.pathname.slice('/papi/openapi'.length);
    routes.push(route);
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'INVOICE_APP_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken, refreshToken: 'INVOICE_APP_REFRESH', expires_in: 7200 });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value });
    if (route === '/api/hrm/restful/queryEmployee') {
      return data({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, user_id: accountId, username: 'Synthetic operator' }] });
    }
    assert.equal(url.searchParams.has('access_token'), false);
    assert.equal(options?.method, 'POST');
    assert.equal(new Headers(options?.headers).get('tenantKey'), 'fixture-tenant');
    if (route === recognizeRoute) {
      assert.equal(typeof options?.body, 'string');
      assert.deepEqual(JSON.parse(options!.body as string), {
        access_token: accessToken, userid: actor, image_index: fileId, fileTypeStr: fileType, ocrMap,
        operate_type: 0, is_save: 1, flag: 13, is_sync: 1,
      });
      const info = { ret: { ret: 0 }, info: recognizedInfo };
      return data({ infos: response.recognition === 'valid' ? [info] : [info, info] });
    }
    assert.equal(route, uploadRoute);
    assert.ok(options?.body instanceof FormData);
    assert.deepEqual([...options.body.keys()].sort(), ['access_token', 'file', 'ocr', 'userid']);
    assert.equal(options.body.get('access_token'), accessToken);
    assert.equal(options.body.get('userid'), actor);
    assert.equal(options.body.get('ocr'), '1');
    const original = options.body.get('file');
    assert.ok(original instanceof File);
    assert.equal(original.name, name);
    assert.equal(original.type, `application/${fileType}`);
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
    if (response.upload === 'lost') throw new TypeError(ocrMap);
    const returnedType = response.upload === 'valid' ? fileType : fileType === 'pdf' ? 'ofd' : 'pdf';
    return data({ id: fileId, ids: [fileId], fileType: returnedType, ocrMap });
  });
  return { path, sha256, stateHome, context, routes, response, accountId, accessToken, ocrMap, fileId, bytes };
}

test('the invoice upload atom uses the OA application token and exact OA personnel ID and does not admit the invoice', async t => {
  const operation = 'oa.invoice.upload';
  const { path, sha256, stateHome, context, routes, response, accountId, accessToken, ocrMap, fileId, bytes } = await invoiceFixture(t);
  const input = { kind: 'invoice', path, sha256 };
  type UploadResult = { fileId: string | null; execution: PublicExecutionSummary | null;
    readback: 'not-run' | 'acknowledged' | 'cached' | 'local-receipt'; dryRun: boolean };
  const call = (id: string, body: Record<string, unknown>, execution?: ExecutionContext['execution']) =>
    execute(id, body, { ...context, ...(execution === undefined ? {} : { execution }) }) as Promise<UploadResult>;
  const prepare = (key: string) => call('operations.prepare', { operation, ...input }, { idempotencyKey: key });
  const apply = (id: string) => call('operations.apply', { executionId: id, ...input }, { confirm: true });
  const reconcile = (id: string) => call('operations.reconcile', { executionId: id, ...input });

  assert.deepEqual(await call(operation, input, { dryRun: true }), { fileId: null, execution: null, readback: 'not-run', dryRun: true });
  await assert.rejects(call(operation, { ...input, userid: accountId }, { dryRun: true }), { code: 'INVALID_INPUT' });
  assert.deepEqual(routes, []);
  await call('auth.login', {});
  const before = routes.length;
  const planned = await prepare('valid-original');
  assert.equal(planned.execution?.status, 'prepared');
  const id = planned.execution!.executionId;
  assert.equal((await call(operation, input, { idempotencyKey: 'valid-original', confirm: true })).execution?.status, 'prepared');
  assert.equal(routes.length, before);
  const uploaded = await apply(id);
  assert.equal(uploaded.readback, 'acknowledged');
  assert.equal(uploaded.fileId, fileId);
  assert.equal(uploaded.execution?.status, 'succeeded');
  assert.doesNotMatch(JSON.stringify(uploaded), new RegExp(`${ocrMap}|${accessToken}|${accountId}`));

  await rm(path);
  const after = routes.length;
  assert.equal((await apply(id)).readback, 'cached');
  assert.equal((await reconcile(id)).readback, 'local-receipt');
  assert.equal(routes.length, after);
  const state = await readFile(join(stateHome, 'state.sqlite3'));
  assert.equal(state.includes(ocrMap), false);
  assert.equal(state.includes(accessToken), false);

  const other = { ...context, profile: 'other' };
  await execute('auth.login', {}, other);
  const isolated = routes.length;
  await assert.rejects(execute('operations.reconcile', { executionId: id, ...input }, other), { code: 'EXECUTION_NOT_FOUND' });
  assert.equal(routes.length, isolated);

  await writeFile(path, bytes, { mode: 0o600 });
  const changedId = (await prepare('changed-original')).execution!.executionId;
  await writeFile(path, '%PDF-1.7\nChanged invoice original\n%%EOF\n');
  await assert.rejects(apply(changedId), { code: 'OA_MATERIAL_SOURCE_MISMATCH' });
  assert.equal(routes.length, isolated);
  await writeFile(path, bytes, { mode: 0o600 });

  for (const next of ['invalid', 'lost'] as const) {
    response.upload = next;
    const original = (await prepare(`${next}-original`)).execution!.executionId;
    await assert.rejects(apply(original), (error: unknown) => {
      assert.ok(error instanceof RecoveryError);
      assert.equal(error.summary.objectId, next === 'invalid' ? fileId : null);
      assert.equal(error.summary.status, 'uncertain');
      assert.doesNotMatch(JSON.stringify(error.summary), new RegExp(ocrMap));
      return true;
    });
    const count: number = routes.length;
    await assert.rejects(apply(original), RecoveryError);
    await assert.rejects(reconcile(original), RecoveryError);
    assert.equal(routes.length, count);
  }
  assert.equal(routes.filter(route => route === uploadRoute).length, 3);
});

for (const format of ['pdf', 'ofd'] as const) test(`${format} invoice recognition projects facts without saving or replaying`, async t => {
  const operation = 'oa.invoice.recognize';
  const { path, sha256, stateHome, context, routes, accountId, accessToken, ocrMap, fileId } = await invoiceFixture(t, format);
  const input = { path };
  const call = (execution: NonNullable<ExecutionContext['execution']>) => execute(operation, input, { ...context, execution });
  await assert.rejects(call({ idempotencyKey: 'recognize-original' }), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(call({ confirm: true }), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
  assert.deepEqual(routes, []);
  await execute('auth.login', {}, context);
  const before = routes.length;
  const execution = { confirm: true, idempotencyKey: 'recognize-original' };
  const recognized = await call(execution) as {
    fileId: string; readback: string; dryRun: boolean; invoiceSaved: boolean; sha256: string;
    execution: PublicExecutionSummary; facts: typeof facts;
  };
  assert.equal(recognized.fileId, fileId);
  assert.equal(recognized.sha256, sha256);
  assert.equal(recognized.readback, 'acknowledged');
  assert.equal(recognized.dryRun, false);
  assert.equal(recognized.invoiceSaved, false);
  assert.equal(recognized.execution.status, 'succeeded');
  assert.equal(recognized.execution.objectId, fileId);
  assert.deepEqual(recognized.facts, facts);
  for (const value of [previewId, previewCanary, accountId, accessToken, ocrMap]) {
    assert.equal(JSON.stringify(recognized).includes(value), false);
  }
  assert.deepEqual(routes.slice(before), ['/api/hrm/restful/queryEmployee', uploadRoute, recognizeRoute]);

  const after = routes.length;
  const replay = await call(execution) as { fileId: string; facts: null; readback: string; invoiceSaved: boolean; execution: PublicExecutionSummary };
  assert.equal(replay.execution.executionId, recognized.execution.executionId);
  assert.equal(replay.fileId, fileId);
  assert.equal(replay.readback, 'cached');
  assert.equal(replay.facts, null);
  assert.equal(replay.invoiceSaved, false);
  assert.equal(routes.length, after);
  const state = await readFile(join(stateHome, 'state.sqlite3'));
  for (const value of [facts.buyer, facts.number, previewId, previewCanary, accessToken, ocrMap]) {
    assert.equal(state.includes(value), false);
  }
});

test('ambiguous invoice recognition preserves only the upload receipt and blocks re-dispatch', async t => {
  const operation = 'oa.invoice.recognize';
  const { path, sha256, context, routes, response, fileId, ocrMap } = await invoiceFixture(t);
  response.recognition = 'ambiguous';
  const input = { path, sha256 };
  await execute('auth.login', {}, context);
  const plan = await execute('operations.prepare', { operation, ...input }, { ...context,
    execution: { idempotencyKey: 'recognize-ambiguous' } }) as { execution: PublicExecutionSummary };
  const executionId = plan.execution.executionId;
  assert.equal(plan.execution.status, 'prepared');
  const before = routes.length;
  const apply = () => execute('operations.apply', { executionId, ...input }, { ...context, execution: { confirm: true } });
  await assert.rejects(apply(), error => {
    assert.ok(error instanceof RecoveryError);
    assert.equal(error.summary.executionId, executionId);
    assert.equal(error.summary.status, 'uncertain');
    assert.equal(error.summary.objectId, fileId);
    assert.ok(error.summary.steps.some(step => step.objectId === fileId));
    for (const value of [previewId, previewCanary, facts.buyer, ocrMap]) {
      assert.equal(JSON.stringify(error.summary).includes(value), false);
    }
    return true;
  });
  assert.deepEqual(routes.slice(before), ['/api/hrm/restful/queryEmployee', uploadRoute, recognizeRoute]);
  const after = routes.length;
  await assert.rejects(apply(), RecoveryError);
  assert.equal(routes.length, after);
});

test('a prepared recognition binds the computed digest when the caller omits it', async t => {
  const { path, sha256, context, routes } = await invoiceFixture(t);
  await execute('auth.login', {}, context);
  const before = routes.length;
  const planned = await execute('operations.prepare', { operation: 'oa.invoice.recognize', path }, context) as {
    execution: PublicExecutionSummary; sha256: string;
  };
  assert.equal(planned.sha256, sha256);
  assert.equal(planned.execution.status, 'prepared');
  await writeFile(path, '%PDF-1.7\nChanged after preparation\n%%EOF\n');
  const executionId = planned.execution.executionId;
  const confirm = { ...context, execution: { confirm: true } };
  await assert.rejects(execute('operations.apply', { executionId, path }, confirm), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(execute('operations.apply', { executionId, path, sha256 }, confirm), { code: 'OA_MATERIAL_SOURCE_MISMATCH' });
  assert.equal(routes.length, before);
});
