import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { itineraryFillOperation, runExpenseItineraryFill } from '../src/compat/oa-expense/itinerary-fill.js';
import { searchHomeCities } from '../src/providers/oa/home-city.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError } from '../src/runtime/write-execution.js';

const actor = '9007199254740993123', target = '9007199254740993125', workflow = '9007199254740993126';
const dataIndex = 2, targetRowId = '293847509238475';
const savePath = '/api/workflow/core/paService/v1/saveFormData';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const token = 'SYNTHETIC_ITINERARY_ACCESS', unknownField = '9007199254740993199';
interface Row {
  fieldId: string; dataIndex?: number; content?: string;
  dataOptions?: { optionId: string; type?: string; content?: string }[];
}
function city(query: string, name: string) {
  const { optionId, content } = searchHomeCities({ query }).items.find(result => result.cityName === name)!;
  return { optionId, content };
}
const destination = city('成都', '成都市');
const knownLeg = { dataIndex, departureTime: '2026-11-16 09', destination, transport: '铁路' };
const knownPatch: Row[] = [
  { fieldId: fields.departureTime.fieldId, dataIndex, content: knownLeg.departureTime },
  { fieldId: fields.arrivalPlace.fieldId, dataIndex, dataOptions: [destination] },
  { fieldId: fields.transport.fieldId, dataIndex, content: knownLeg.transport },
];

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-expense-itinerary-fill-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'expense', profiles: { expense: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', webBaseUrl: 'https://oa-web.example.invalid',
      tenantKey: 'fixture-tenant', corpId: 'fixture-corp', appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
      travelExpense: { workflowId: workflow, formId: expenseFormId, bindingRequestId: '19' } } },
  }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 56).toString('base64'), APP_KEY: 'SYNTHETIC_APP_KEY', APP_SECRET: 'SYNTHETIC_APP_SECRET' } },
  profile: 'expense', signal: new AbortController().signal, timeoutMs: 3000 };
  const rows: Row[] = [
    { fieldId: fields.applicant.fieldId, dataOptions: [{ optionId: actor }] },
    { fieldId: fields.reason.fieldId, content: 'Confirmed original purpose' },
    { fieldId: fields.totalAmount.fieldId, content: '17.50' },
    { fieldId: fields.attachments.fieldId, dataOptions: [{ optionId: 'support:original' }] },
    { fieldId: fields.invoice.fieldId, dataIndex: 1, dataOptions: [{ optionId: '9007199254740993150' }] },
    { fieldId: fields.paymentAmount.fieldId, dataIndex: 1, content: '17.50' },
    { fieldId: fields.traveler.fieldId, dataIndex, dataOptions: [{ optionId: '9007199254740993124', type: 'user' }] },
    { fieldId: fields.note.fieldId, dataIndex, content: 'Keep the confirmed travel note' },
    { fieldId: fields.rowTotal.fieldId, dataIndex, content: '17.50' },
    { fieldId: fields.departureTime.fieldId, dataIndex, content: '' },
    { fieldId: unknownField, dataIndex, content: 'Keep the opaque travel cell' },
  ];
  const subforms = new Map<string, string>(Object.values(fields).map(field => [field.fieldId, field.subFormId]));
  subforms.set(unknownField, fields.traveler.subFormId);
  const controls = { lostReceipt: false, movement: false, badMetadata: false, submitted: false };
  const calls: string[] = [], saves: Row[][] = [];
  const raw = () => ({
    workflowBaseInfo: { requestId: target, workflowId: workflow, userId: actor, canEdit: !controls.submitted,
      flowStatus: controls.submitted ? { code: '1', desc: '审批中' } : { code: '6', desc: '待提交' } },
    workflowRequestLogs: controls.submitted ? [{ logType: 'SUBMIT' }] : [],
    formData: { formId: expenseFormId, id: target, module: 'workflow',
      dataDetails: rows.map(row => ({ ...structuredClone(row), id: `${target}${row.fieldId}${row.dataIndex ?? 0}`,
        rowId: row.dataIndex === dataIndex ? controls.movement && saves.length ? '293847509238479' : targetRowId : `${target}${row.dataIndex ?? 0}`,
        formData: { id: target }, formField: { id: row.fieldId, subFormId: subforms.get(row.fieldId)! } })) },
  });
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(address)), route = url.pathname.slice('/papi/openapi'.length);
    calls.push(route);
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data });
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_ITINERARY_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: token, refreshToken: 'SYNTHETIC_ITINERARY_REFRESH', expires_in: 7200 });
    assert.equal(url.searchParams.get('access_token'), token);
    if (route === '/api/hrm/restful/queryEmployee') return result({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'OA操作员' }] });
    if (route === detailPath) {
      assert.equal(url.searchParams.get('requestId'), target);
      assert.equal(url.searchParams.get('userid'), actor);
      return result(raw());
    }
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 },
      formFields: Object.values(fields).map(field => ({ id: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey,
        subFormId: field.subFormId, required: false, delete: controls.badMetadata && field.fieldId === fields.arrivalPlace.fieldId })) });
    if (route === savePath) {
      const body = String(init.body);
      assert.ok(body.includes(`"userid":${actor}`) && body.includes(`"requestId":${target}`));
      const { formData } = JSON.parse(body) as { formData: { formId: string; module: string; dataDetails: Row[] } };
      assert.equal(formData.formId, expenseFormId);
      assert.equal(formData.module, 'workflow');
      saves.push(formData.dataDetails);
      for (const patch of formData.dataDetails) {
        const previous = rows.find(row => row.fieldId === patch.fieldId && row.dataIndex === patch.dataIndex);
        const cell = patch.fieldId === fields.departureTime.fieldId ? { ...patch, content: patch.content + ':00:00' } : patch;
        if (previous) Object.assign(previous, cell);
        else rows.push(structuredClone(cell));
      }
      if (controls.lostReceipt) throw Error('Synthetic lost itinerary save response');
      return result(null);
    }
    assert.fail(`Unexpected itinerary test route: ${route}`);
  });
  await runOaAuth('login', context);
  async function input(rows = [knownLeg]) {
    const draft = await execute('oa.expense.inspect', { targetRequestId: target }, context) as { revision: string };
    return { targetRequestId: target, expectedRevision: draft.revision, rows };
  }
  return { context, controls, calls, saves, rows, input };
}

test('itinerary fills only requested facts in the existing row, returns the new revision and replays locally', async t => {
  const f = await fixture(t), input = await f.input(), before = structuredClone(f.rows);
  const key = 'one-itinerary';
  const prepared = await runExpenseItineraryFill('prepare', input, { ...f.context, execution: { idempotencyKey: key } });
  assert.equal(prepared.itinerarySaved, false);
  assert.equal(prepared.formUrl, null);
  assert.equal(f.saves.length, 0);
  const result = await runExpenseItineraryFill('apply', input, { ...f.context, execution: { confirm: true } }, prepared.execution!.executionId);
  assert.equal(result.itinerarySaved, true);
  assert.equal(result.preservedFieldsMatched, true);
  assert.equal(result.readback, 'live');
  assert.equal(result.formUrl, `https://oa-web.example.invalid/sp/workflow/flowpage/view/${target}`);
  assert.equal(result.rowCount, 1);
  assert.equal(result.businessComplete, false);
  assert.notEqual(result.revision, input.expectedRevision);
  assert.deepEqual(f.saves, [knownPatch]);
  const untouched = (row: Row) => !knownPatch.some(patch => patch.fieldId === row.fieldId && patch.dataIndex === row.dataIndex);
  assert.deepEqual(f.rows.filter(untouched), before.filter(untouched));
  const callCount = f.calls.length;
  const cached = await execute(itineraryFillOperation, input, { ...f.context, execution: { confirm: true, idempotencyKey: key } }) as typeof result;
  assert.equal(cached.readback, 'cached');
  assert.equal(cached.formUrl, result.formUrl);
  assert.equal(cached.revision, null);
  assert.equal(f.calls.length, callCount);
});

test('itinerary rejects invalid hours, missing rows, changed metadata, stale revisions and attempts to overwrite a known value', async t => {
  const f = await fixture(t), input = await f.input();
  const direct = (key: string, raw: unknown) =>
    runExpenseItineraryFill('direct', raw, { ...f.context, execution: { confirm: true, idempotencyKey: key } });
  const before = f.calls.length;
  await assert.rejects(direct('bad-date', { ...input, rows: [{ dataIndex, departureTime: '2026-02-30 12' }] }), { code: 'OA_EXPENSE_ITINERARY_INPUT_INVALID' });
  await assert.rejects(direct('wrong-city', { ...input, rows: [{ ...knownLeg, destination: { ...destination, content: '中国/北京市/北京市' } }] }), { code: 'OA_CITY_INPUT_INVALID' });
  assert.equal(f.calls.length, before);
  await assert.rejects(direct('stale', { ...input, expectedRevision: 'a'.repeat(64) }), { code: 'OA_EXPENSE_ITINERARY_REVISION_CHANGED' });
  await assert.rejects(direct('wrong-row', { ...input, rows: [{ ...knownLeg, dataIndex: 3 }] }), { code: 'OA_EXPENSE_ITINERARY_TARGET_INVALID' });
  f.controls.badMetadata = true;
  await assert.rejects(direct('changed-metadata', input), { code: 'OA_EXPENSE_ITINERARY_METADATA_INVALID' });
  f.controls.badMetadata = false;
  f.rows.find(row => row.fieldId === fields.departureTime.fieldId)!.content = '2026-11-16 08';
  await assert.rejects(direct('overwrite', await f.input()), { code: 'OA_EXPENSE_ITINERARY_CONFLICT' });
  assert.equal(f.saves.length, 0);
});

for (const movement of [false, true]) test(`lost itinerary save only reconciles an unchanged physical row (row moved: ${movement})`, async t => {
  const f = await fixture(t), input = await f.input();
  f.controls.lostReceipt = true;
  f.controls.movement = movement;
  let executionId = '';
  await assert.rejects(runExpenseItineraryFill('direct', input, { ...f.context, execution: { confirm: true, idempotencyKey: 'lost' } }), error => {
    assert.ok(error instanceof RecoveryError);
    executionId = error.summary.executionId;
    return true;
  });
  f.controls.submitted = true;
  const recovery = runExpenseItineraryFill('reconcile', input, f.context, executionId);
  if (movement) {
    await assert.rejects(recovery, RecoveryError);
  } else {
    const observed = await recovery;
    assert.equal(observed.readback, 'live');
    assert.equal(observed.execution!.status, 'uncertain');
    assert.equal(observed.preservedFieldsMatched, true);
  }
  assert.equal(f.saves.length, 1);
});
