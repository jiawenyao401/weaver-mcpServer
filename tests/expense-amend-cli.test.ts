import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expenseFormId, expenseFieldMappings } from '../src/compat/oa-expense/expense-form.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 121).toString('base64');
const appKey = 'SYNTHETIC_AMEND_APP_KEY', appSecret = 'SYNTHETIC_AMEND_APP_SECRET';
const accessToken = 'SYNTHETIC_AMEND_ACCESS', refreshToken = 'SYNTHETIC_AMEND_REFRESH', authorizationCode = 'SYNTHETIC_AMEND_CODE';
const canary = 'PRIVATE_AMEND_UPSTREAM_CANARY', bankCanary = 'PRIVATE_PRESERVED_BANK_CANARY';
const operatorId = '9007199254740993123', workflowId = '9007199254740993130', targetRequestId = '9007199254740993132';
const bindingRequestId = '9007199254740993131', trackingId = '9007199254740993199';
const unknownFieldId = '9007199254740993171', bankFieldId = '9007199254740993172', emptyFieldId = '9007199254740993173';
const prefix = '/papi/openapi';
const routes = { authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`, fields: `${prefix}/workflow/v2/getFieldById`,
  detail: `${prefix}/api/fna/workflow/core/paService/v1/getWorkflowRequest`, save: `${prefix}/api/workflow/core/paService/v1/saveFormData` };
interface CommandResult { code: number; stdout: string; stderr: string }
interface WireRequest { path: string; method: string | undefined; url: URL; body: string; headers: Record<string, string | string[] | undefined> }
interface Row extends Record<string, unknown> { fieldId: string; content?: unknown; dataOptions?: Record<string, unknown>[] }
interface AmendInput { targetRequestId: string; updates: { reason?: { expected: string; value: string }; destination?: { expected: string; value: string } } }
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
function parseWire(body: string): Record<string, unknown> {
  return JSON.parse(body, (_key, value, context?: { source?: string }) => typeof value === 'number' ? context!.source : value);
}
function envelope(result: CommandResult, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, canary, bankCanary]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Amend output leaked credentials or preserved private fields');
  }
  assert.equal(result.stderr, ''); assert.equal(result.stdout.trim().split('\n').length, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, `${value.error?.code}: ${value.error?.message}`);
  assert.equal(value.ok, expectedCode === 0); return value;
}
const initialRows = (): Row[] => [
  { fieldId: expenseFieldMappings.reason.fieldId, content: '已核实原事由' },
  { fieldId: expenseFieldMappings.destination.fieldId, content: '原目的地' },
  { fieldId: expenseFieldMappings.applicant.fieldId, dataOptions: [{ optionId: operatorId, content: '合成操作者', type: 'employee' }] },
  { fieldId: expenseFieldMappings.applicationDate.fieldId, content: '2026-11-08' },
  { fieldId: expenseFieldMappings.attachments.fieldId, dataOptions: [{ optionId: 'document:original-one', content: '原始材料.pdf', type: 'pdf', optionObj: { fileId: 'document:original-one', state: { available: true }, revision: 4 } }], opaqueAttachmentState: { revision: 7, archived: false } },
  { fieldId: expenseFieldMappings.traveler.fieldId, subFormId: expenseFieldMappings.traveler.subFormId, dataIndex: 1,
    id: '9007199254740993301', rowId: '9007199254740993311', dataOptions: [{ optionId: '9007199254740993124', content: '合成被报销人' }] },
  { fieldId: expenseFieldMappings.pending.fieldId, subFormId: expenseFieldMappings.pending.subFormId, dataIndex: 1,
    id: '9007199254740993302', rowId: '9007199254740993311', content: '仍为不完整草稿，不得提交' },
  { fieldId: unknownFieldId, content: '不可覆盖的未知字段', opaqueState: { enabled: false, nested: [null, 'unchanged', 3] } },
  { fieldId: bankFieldId, content: bankCanary, dataOptions: [], masked: true },
  { fieldId: emptyFieldId, subFormId: expenseFieldMappings.traveler.subFormId, dataIndex: 1, id: '9007199254740993303', rowId: '9007199254740993311' },
];
async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-expense-amend-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const input: AmendInput = { targetRequestId, updates: { reason: { expected: '已核实原事由', value: '已核实修订事由' },
    destination: { expected: '原目的地', value: '已核实新目的地' } } };
  const history: WireRequest[] = [];
  const controls = { canEdit: true, status: '待提交', submitted: false, wrongOwner: false, wrongForm: false, wrongWorkflow: false,
    wrongRequest: false, metadataChanged: false, productionShape: false, loseSave: false, holdSave: false, readFailureAfterSave: false,
    corruptAfterSave: '' as '' | 'unknown-content' | 'attachment-option' | 'attachment-object' | 'subrow-index' | 'row-identity' | 'new-row' | 'missing-row' | 'target-content' };
  let rows = initialRows(), saveCount = 0, releaseSave: (() => void) | undefined;
  const row = (fieldId: string) => { const found = rows.find(item => item.fieldId === fieldId); assert.ok(found); return found; };
  const metadata = () => [
    ...Object.values(expenseFieldMappings).map(field => ({ id: rawNumber(field.fieldId), dataKey: field.dataKey,
      componentKey: field.componentKey, subFormId: field.subFormId === '-1' ? -1 : rawNumber(field.subFormId),
      required: controls.metadataChanged && field.fieldId === expenseFieldMappings.reason.fieldId, delete: false })),
    { id: rawNumber(unknownFieldId), dataKey: 'unknownPreserved', componentKey: 'Text', subFormId: -1, required: false, delete: false },
    { id: rawNumber(bankFieldId), dataKey: 'bankPreserved', componentKey: 'Text', subFormId: -1, required: false, delete: false },
    { id: rawNumber(emptyFieldId), dataKey: 'emptyPreserved', componentKey: 'Text', subFormId: rawNumber(expenseFieldMappings.traveler.subFormId), required: false, delete: false },
  ];
  const corrupt = () => {
    if (controls.corruptAfterSave === 'unknown-content') row(unknownFieldId).content = '远端意外改写';
    if (controls.corruptAfterSave === 'attachment-option') row(expenseFieldMappings.attachments.fieldId).dataOptions![0]!.optionId = 'other-document';
    if (controls.corruptAfterSave === 'attachment-object') row(expenseFieldMappings.attachments.fieldId).dataOptions![0]!.optionObj = { fileId: 'document:original-one', state: { available: false }, revision: 4 };
    if (controls.corruptAfterSave === 'subrow-index') row(expenseFieldMappings.traveler.fieldId).dataIndex = 2;
    if (controls.corruptAfterSave === 'row-identity') row(expenseFieldMappings.traveler.fieldId).rowId = '9007199254740993399';
    if (controls.corruptAfterSave === 'new-row') rows.push({ fieldId: '9007199254740993999', content: '意外额外字段' });
    if (controls.corruptAfterSave === 'missing-row') rows = rows.filter(item => item.fieldId !== bankFieldId);
    if (controls.corruptAfterSave === 'target-content') row(expenseFieldMappings.reason.fieldId).content = '远端截断';
  };
  const formData = () => {
    const common = { module: 'workflow', dataDetails: structuredClone(rows), opaqueFormState: { revision: 'stable', untouched: true } };
    if (!controls.productionShape) return { ...common, formId: expenseFormId };
    const dataId = '9007199254740993401';
    return { ...common, id: dataId, form: { id: expenseFormId }, createTime: '2026-11-08T00:00:00Z',
      updateTime: saveCount ? '2026-11-08T00:01:00Z' : '2026-11-08T00:00:00Z',
      dataDetails: rows.map((item, index) => {
        const { fieldId, subFormId, dataOptions, ...preserved } = structuredClone(item);
        const mapping = Object.values(expenseFieldMappings).find(field => field.fieldId === fieldId);
        return { ...preserved, id: preserved.id ?? `90071992547409935${String(index).padStart(2, '0')}`,
          rowId: preserved.rowId ?? '9007199254740993499', formData: { id: dataId }, formField: { id: fieldId,
            componentKey: mapping?.componentKey ?? 'Text', dataKey: mapping?.dataKey ?? 'opaquePreserved' },
          ...(subFormId === undefined ? {} : { subForm: { id: subFormId } }),
          ...(dataOptions === undefined ? {} : { dataOptions }),
          createTime: '2026-11-08T00:00:00Z', updateTime: saveCount ? '2026-11-08T00:01:00Z' : '2026-11-08T00:00:00Z' };
      }) };
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []; request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost'), body = Buffer.concat(chunks).toString('utf8');
      history.push({ path: url.pathname, method: request.method, url, body, headers: request.headers });
      response.setHeader('Content-Type', 'application/json');
      const send = (payload: unknown) => response.end(JSON.stringify(payload));
      const data = (payload: unknown) => send({ message: { errcode: 0 }, data: payload, private: canary });
      if (url.pathname === routes.authorize) send({ errcode: 0, code: authorizationCode });
      else if (url.pathname === routes.token) send({ errcode: 0, accessToken, refreshToken, expires_in: 7200 });
      else if (url.searchParams.get('access_token') !== accessToken) { response.statusCode = 401; send({ errcode: 1, private: canary }); }
      else if (url.pathname === routes.person) data({ current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: '合成操作者', private: canary }] });
      else if (url.pathname === routes.fields) send({ message: { errcode: 0 }, formFields: metadata(), private: canary });
      else if (url.pathname === routes.detail) {
        if (url.searchParams.get('requestId') === bindingRequestId) {
          data({ workflowBaseInfo: { requestId: bindingRequestId, workflowId }, formData: { form: { id: expenseFormId } } });
        } else if (saveCount && controls.readFailureAfterSave) { response.statusCode = 503; send({ errcode: 1, private: canary }); }
        else data({ workflowBaseInfo: { requestId: rawNumber(controls.wrongRequest ? trackingId : targetRequestId),
          workflowId: rawNumber(controls.wrongWorkflow ? trackingId : workflowId), userId: controls.wrongOwner ? trackingId : operatorId,
          canEdit: controls.canEdit, flowStatus: { desc: controls.status } },
          formData: controls.wrongForm ? { ...formData(), formId: trackingId } : formData(), workflowRequestLogs: controls.submitted ? [{ logType: 'SUBMIT' }] : [] });
      } else if (url.pathname === routes.save) {
        saveCount++;
        const reply = () => {
          const patch = parseWire(body).formData as { dataDetails?: { fieldId: string; content: unknown }[] };
          for (const changed of patch.dataDetails ?? []) {
            const target = rows.find(item => item.fieldId === String(changed.fieldId));
            if (target) target.content = changed.content;
          }
          corrupt();
          if (controls.loseSave) response.destroy();
          else send({ message: { errcode: 0, requestId: rawNumber(trackingId) }, private: canary });
        };
        if (controls.holdSave) releaseSave = reply; else reply();
      } else { response.statusCode = 404; send({ errcode: 1, private: canary }); }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); server.closeAllConnections(); await closed; });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schemaVersion: 1, defaultProfile: 'amend', connections: { oa: {
    provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`, webBaseUrl: 'https://oa-web.example.invalid', tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_AMEND_APP_KEY', appSecretRef: 'env:OA_AMEND_APP_SECRET', travelExpense: { workflowId, formId: expenseFormId, bindingRequestId },
    workflowDrafts: [{ workflowId, formId: expenseFormId, bindingRequestId,
      fields: [{ fieldId: expenseFieldMappings.destination.fieldId, componentKey: 'Text' }] }],
  } }, profiles: { amend: { connections: { oa: 'oa' } } } }), { mode: 0o600 });
  function run(args: string[], withoutCredentials = false): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, HOME: home, USERPROFILE: home,
          HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'), ...(withoutCredentials ? {} : {
            HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey, OA_AMEND_APP_KEY: appKey, OA_AMEND_APP_SECRET: appSecret }) },
        timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      }, (error, stdout, stderr) => { if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }); }); child.stdin?.end();
    });
  }
  const direct = (key: string) => ['oa', 'expense', 'amend', '--json', JSON.stringify(input), '--yes', '--idempotency-key', key];
  const prepare = async (key: string) => envelope(await run(['operations', 'prepare', 'oa.expense.amend', '--json', JSON.stringify(input), '--idempotency-key', key]));
  const apply = (id: string) => ['operations', 'apply', id, '--json', JSON.stringify(input), '--yes'];
  const reconcile = (id: string) => ['operations', 'reconcile', id, '--json', JSON.stringify(input)];
  return { home, input, history, controls, run, direct, prepare, apply, reconcile, row, rows: () => structuredClone(rows),
    setRows: (value: Row[]) => { rows = structuredClone(value); }, saved: () => saveCount,
    releaseSave: () => { assert.ok(releaseSave); releaseSave(); }, login: async () => { envelope(await run(['auth', 'login'])); } };
}
function saves(history: WireRequest[]) { return history.filter(request => request.path === routes.save); }
async function waitFor(condition: () => boolean) {
  const end = performance.now() + 5000;
  while (!condition()) { assert.ok(performance.now() < end, 'Synthetic save did not dispatch'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('amend confirmation, stable key and offline dry-run precede remote access', async t => {
  const f = await setup(t), args = ['oa', 'expense', 'amend', '--json', JSON.stringify(f.input)];
  assert.equal(envelope(await f.run([...args, '--idempotency-key', 'unconfirmed']), 10).error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(envelope(await f.run([...args, '--yes']), 2).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  const result = envelope(await f.run([...args, '--dry-run']));
  assert.equal(result.data.dryRun, true); assert.equal(result.data.execution, null); assert.equal(result.data.amendmentObserved, false);
  assert.equal(result.data.formUrl, null);
  assert.equal(result.data.businessComplete, false); assert.equal(f.history.length, 0);
});

test('amend prepare is read-only; one exact numeric-ID sparse save preserves the full target form', async t => {
  const f = await setup(t); await f.login(); const beforeRows = f.rows();
  const prepared = await f.prepare('prepared'), executionId = prepared.data.execution.executionId as string;
  assert.equal(prepared.data.execution.operation, 'oa.expense.amend'); assert.equal(prepared.data.execution.status, 'prepared');
  assert.equal(prepared.data.amendmentObserved, false); assert.equal(saves(f.history).length, 0);
  assert.equal(prepared.data.formUrl, null);
  const beforeStatus = f.history.length;
  assert.equal(envelope(await f.run(['operations', 'status', executionId], true)).data.status, 'prepared');
  envelope(await f.run(['operations', 'apply', executionId, '--json', JSON.stringify(f.input)]), 10); assert.equal(f.history.length, beforeStatus);
  const result = envelope(await f.run(f.apply(executionId)));
  assert.equal(result.data.targetRequestId, targetRequestId); assert.equal(result.data.execution.status, 'succeeded');
  assert.equal(result.data.amendmentObserved, true); assert.equal(result.data.preservedFieldsMatched, true);
  assert.equal(result.data.formUrl, `https://oa-web.example.invalid/sp/workflow/flowpage/view/${targetRequestId}`);
  assert.equal(result.data.readback, 'live'); assert.equal(result.data.businessComplete, false);
  const [save] = saves(f.history); assert.ok(save); assert.equal(saves(f.history).length, 1);
  assert.equal(save.method, 'POST'); assert.equal(save.url.searchParams.get('access_token'), accessToken);
  assert.equal(save.headers.tenantkey, undefined); assert.equal(save.headers.cookie, undefined);
  assert.match(save.body, new RegExp(`"userid":${operatorId}(?:,|})`));
  assert.match(save.body, new RegExp(`"requestId":${targetRequestId}(?:,|})`));
  const body = parseWire(save.body), form = body.formData as { formId: string; dataDetails: Record<string, unknown>[] };
  assert.equal(form.formId, expenseFormId);
  assert.deepEqual([...form.dataDetails].sort((a, b) => String(a.fieldId).localeCompare(String(b.fieldId))), [
    { fieldId: expenseFieldMappings.reason.fieldId, content: f.input.updates.reason!.value },
    { fieldId: expenseFieldMappings.destination.fieldId, content: f.input.updates.destination!.value },
  ]);
  const expected = structuredClone(beforeRows);
  expected.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content = f.input.updates.reason!.value;
  expected.find(row => row.fieldId === expenseFieldMappings.destination.fieldId)!.content = f.input.updates.destination!.value;
  assert.deepEqual(f.rows(), expected);
  assert.ok(f.history.filter(request => request.path === routes.detail).every(request => request.url.searchParams.get('requestId') === targetRequestId));
  assert.equal(f.history.some(request => /doCreateRequest|doSubmit|upload|\/inc\//u.test(request.path)), false);
});

test('production nested form/field identities, complete option JSON and empty subrows survive audit timestamp changes', async t => {
  const f = await setup(t); await f.login(); f.controls.productionShape = true;
  const before = f.rows(), result = envelope(await f.run(f.direct('production-shape')));
  assert.equal(result.data.amendmentObserved, true); assert.equal(result.data.preservedFieldsMatched, true);
  assert.equal(result.data.readback, 'live'); assert.equal(saves(f.history).length, 1);
  const expected = structuredClone(before);
  expected.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content = f.input.updates.reason!.value;
  expected.find(row => row.fieldId === expenseFieldMappings.destination.fieldId)!.content = f.input.updates.destination!.value;
  assert.deepEqual(f.rows(), expected);
  const body = parseWire(saves(f.history)[0]!.body), patch = body.formData as { dataDetails: Record<string, unknown>[] };
  assert.equal(patch.dataDetails.length, 2);
  assert.ok(patch.dataDetails.every(row => Object.keys(row).sort().join(',') === 'content,fieldId'));
});

test('successful API/direct duplicates and changed input are checked locally without a new read or write', async t => {
  const f = await setup(t); await f.login(); const first = envelope(await f.run(f.direct('cached'))), before = f.history.length;
  const cached = envelope(await f.run(['api', 'call', 'oa.expense.amend', '--json', JSON.stringify(f.input), '--yes', '--idempotency-key', 'cached']));
  assert.equal(cached.data.readback, 'cached'); assert.equal(cached.data.preservedFieldsMatched, null);
  assert.equal(cached.data.formUrl, first.data.formUrl);
  assert.deepEqual(cached.data.execution, first.data.execution); assert.equal(f.history.length, before);
  f.input.updates.reason!.value = '另一修订值';
  assert.equal(envelope(await f.run(f.direct('cached')), 6).error.code, 'IDEMPOTENCY_CONFLICT'); assert.equal(f.history.length, before);
});

for (const condition of ['canEdit', 'status', 'submitted', 'wrongOwner', 'wrongForm', 'wrongWorkflow', 'wrongRequest', 'metadataChanged'] as const) {
  test(`amend target preflight rejects ${condition} before saving`, async t => {
    const f = await setup(t); await f.login();
    if (condition === 'canEdit') f.controls.canEdit = false; else if (condition === 'status') f.controls.status = '审批中'; else f.controls[condition] = true;
    envelope(await f.run(f.direct(`reject-${condition}`)), 6); assert.equal(saves(f.history).length, 0);
  });
}

test('amend expected-value mismatch cannot become a sparse write', async t => {
  const f = await setup(t); await f.login(); f.input.updates.reason!.expected = '不匹配旧值';
  envelope(await f.run(f.direct('expected-mismatch')), 6); assert.equal(saves(f.history).length, 0);
});

for (const change of ['unrelated-content', 'row-identity', 'metadata'] as const) {
  test(`prepared amend refuses a changed ${change} baseline before dispatch`, async t => {
    const f = await setup(t); await f.login(); const prepared = await f.prepare(`changed-${change}`);
    if (change === 'unrelated-content') f.row(unknownFieldId).content = '准备后其他人修改';
    else if (change === 'row-identity') f.row(expenseFieldMappings.traveler.fieldId).rowId = '9007199254740993999';
    else f.controls.metadataChanged = true;
    envelope(await f.run(f.apply(prepared.data.execution.executionId)), 6); assert.equal(saves(f.history).length, 0);
    assert.equal(envelope(await f.run(['operations', 'status', prepared.data.execution.executionId], true)).data.status, 'failed');
  });
}

for (const corruption of ['unknown-content', 'attachment-option', 'attachment-object', 'subrow-index', 'row-identity', 'new-row', 'missing-row', 'target-content'] as const) {
  test(`amend full readback catches ${corruption}, preserves the execution and never retries`, async t => {
    const f = await setup(t); await f.login(); const original = f.rows(); f.controls.corruptAfterSave = corruption;
    const failed = envelope(await f.run(f.direct(`corrupt-${corruption}`)), 11), before = f.history.length;
    assert.equal(failed.data.executionId !== undefined, true); assert.equal(saves(f.history).length, 1);
    const repeated = envelope(await f.run(f.direct(`corrupt-${corruption}`)), 11);
    assert.equal(repeated.data.executionId, failed.data.executionId); assert.equal(f.history.length, before);
    const correct = structuredClone(original);
    correct.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content = f.input.updates.reason!.value;
    correct.find(row => row.fieldId === expenseFieldMappings.destination.fieldId)!.content = f.input.updates.destination!.value;
    f.setRows(correct); f.controls.corruptAfterSave = '';
    const reconciled = envelope(await f.run(f.reconcile(failed.data.executionId)));
    assert.equal(reconciled.data.amendmentObserved, true); assert.equal(reconciled.data.preservedFieldsMatched, true);
    assert.equal(envelope(await f.run(['operations', 'status', failed.data.executionId], true)).data.status, 'uncertain');
    assert.equal(saves(f.history).length, 1);
  });
}

test('lost save response uses the explicitly bound target for read-only reconciliation, including after later submission', async t => {
  const f = await setup(t); await f.login(); f.controls.loseSave = true;
  const failed = envelope(await f.run(f.direct('lost-response')), 11); assert.equal(failed.data.objectId, null);
  assert.equal(saves(f.history).length, 1); f.controls.canEdit = false; f.controls.status = '审批中'; f.controls.submitted = true;
  const observed = envelope(await f.run(f.reconcile(failed.data.executionId)));
  assert.equal(observed.data.targetRequestId, targetRequestId); assert.equal(observed.data.amendmentObserved, true);
  assert.equal(observed.data.preservedFieldsMatched, true); assert.equal(observed.data.execution.status, 'uncertain');
  assert.equal(observed.data.businessComplete, false); assert.equal(saves(f.history).length, 1);
});

test('post-save unavailable readback stays uncertain until a later read-only observation', async t => {
  const f = await setup(t); await f.login(); f.controls.readFailureAfterSave = true;
  const failed = envelope(await f.run(f.direct('unavailable-readback')), 11); assert.equal(saves(f.history).length, 1);
  envelope(await f.run(f.reconcile(failed.data.executionId)), 11); assert.equal(saves(f.history).length, 1);
  f.controls.readFailureAfterSave = false;
  const observed = envelope(await f.run(f.reconcile(failed.data.executionId))); assert.equal(observed.data.amendmentObserved, true);
  assert.equal(observed.data.preservedFieldsMatched, true); assert.equal(saves(f.history).length, 1);
});

test('concurrent apply claims one amend execution before any duplicate save can dispatch', async t => {
  const f = await setup(t); await f.login(); const prepared = await f.prepare('concurrent'), executionId = prepared.data.execution.executionId as string;
  f.controls.holdSave = true; const applying = f.run(f.apply(executionId)); await waitFor(() => saves(f.history).length === 1);
  const before = f.history.length, losing = envelope(await f.run(f.apply(executionId)), 11);
  assert.equal(losing.data.executionId, executionId); assert.equal(f.history.length, before);
  f.releaseSave(); const winner = envelope(await applying); assert.equal(winner.data.execution.status, 'succeeded'); assert.equal(saves(f.history).length, 1);
});

for (const first of ['expense amendment', 'generic form fill'] as const) {
  test(`${first} holds the same draft against a different operation and idempotency key`, async t => {
    const f = await setup(t); await f.login();
    const amend = await f.prepare('same-draft-amend');
    const fillInput = JSON.stringify({ workflowId, requestId: targetRequestId, fields: [
      { fieldId: expenseFieldMappings.destination.fieldId, expected: '原目的地', value: '通用更新目的地' },
    ] });
    const fill = envelope(await f.run(['operations', 'prepare', 'oa.workflow.form.fill', '--json', fillInput, '--idempotency-key', 'same-draft-fill']));
    const fillApply = ['operations', 'apply', fill.data.execution.executionId as string, '--json', fillInput, '--yes'];
    const amendApply = f.apply(amend.data.execution.executionId);
    const [winner, contender] = first === 'expense amendment' ? [amendApply, fillApply] : [fillApply, amendApply];
    f.controls.holdSave = true;
    const applying = f.run(winner);
    await waitFor(() => saves(f.history).length === 1);
    f.controls.holdSave = false;
    try {
      const before = f.history.length;
      const blocked = envelope(await f.run(contender), 6);
      assert.equal(blocked.error.code, 'OA_EXPENSE_RESOURCE_CONFLICT');
      assert.equal(f.history.length, before, 'The second write must stop before refreshing the same draft.');
    } finally {
      f.releaseSave();
      await applying;
    }
    assert.equal(envelope(await applying).data.execution.status, 'succeeded');
    assert.equal(saves(f.history).length, 1);
  });
}

test('an amend execution cannot be consumed by the incomplete-create operation', async t => {
  const f = await setup(t); await f.login(); const prepared = await f.prepare('wrong-operation');
  const material = join(f.home, 'support.pdf'); await writeFile(material, '%PDF-1.7\nSynthetic support\n%%EOF\n');
  const create = { mode: 'incomplete', travelerName: '合成被报销人', applicationDate: '2026-11-08', reason: '合成事由', destination: '合成目的地',
    travelDates: { start: '2026-05-18', end: '2026-05-21' }, materials: [{ path: material, kind: 'support' }] };
  const before = f.history.length;
  assert.equal(envelope(await f.run(['operations', 'apply', prepared.data.execution.executionId, '--json', JSON.stringify(create), '--yes']), 6).error.code, 'EXECUTION_NOT_FOUND');
  assert.equal(f.history.length, before); assert.equal(saves(f.history).length, 0);
});
