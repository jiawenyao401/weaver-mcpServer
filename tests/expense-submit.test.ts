import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runExpenseSubmit, type ExpenseSubmitInput } from '../src/compat/oa-expense/expense-submit.js';
import { buildExpenseCompleteForm, expenseCompleteFieldMappings as mapping } from '../src/compat/oa-expense/expense-complete-form.js';
import { readExpenseTargetSnapshot } from '../src/compat/oa-expense/expense-amend-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import type { ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError } from '../src/runtime/write-execution.js';
import Database from 'better-sqlite3';
import { LocalState } from '../src/runtime/state.js';

const actor = '9007199254740993123', traveler = '9007199254740993124', target = '9007199254740993125', workflow = '9007199254740993126', invoiceId = '9007199254740993127';
const BANK = 'PRIVATE_SUBMISSION_BANK_ACCOUNT', TOKEN = 'SYNTHETIC_SUBMISSION_TOKEN', PRIVATE = 'PRIVATE_SUBMIT_RESPONSE';
function intent(): ExpenseSubmitInput {
  return { expense: { targetRequestId: target, expectedRevision: 'a'.repeat(64), travelerId: traveler, departmentId: '17', subcompanyId: '18', applicationDate: '2026-05-21',
    reason: 'Confirmed synthetic client visit', destination: 'Confirmed synthetic destination', payments: [{ payee: 'Synthetic payee', bank: 'Synthetic bank', account: BANK, amount: '10.00' }],
    days: [{ date: '2026-05-18', departureTime: '2026-05-18 10', arrivalTime: '2026-05-18 12', origin: { optionId: '1,2,3', content: 'Country/Province/City A' }, destination: { optionId: '1,2,4', content: 'Country/Province/City B' },
      transport: 'Confirmed train', documentCount: 1, transportationAmount: '10.00', lodgingAmount: '0.00', localTransportAmount: '0.00', otherAmount: '0.00', subsidy: { amount: '0.00', policyBasis: 'Confirmed zero subsidy policy' }, note: 'Confirmed itinerary and transport expense' }],
    attachmentIds: ['source:invoice'], materialDecisions: [{ attachmentId: 'source:invoice', kind: 'invoice', decision: 'include', infoId: invoiceId }],
    invoices: [{ infoId: invoiceId, number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic buyer', totalAmount: '10.00', claimedAmount: '10.00', description: 'Confirmed transport allocation', allocations: [{ date: '2026-05-18', category: 'transportation', amount: '10.00' }] }],
  }, remark: 'Explicit first submission' };
}
async function fixture(t: TestContext, emptyInvoices = false) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-submit-')); t.after(() => rm(home, { recursive: true, force: true }));
  const value = intent();
  if (emptyInvoices) {
    value.expense.invoices = []; value.expense.attachmentIds = ['source:support'];
    value.expense.materialDecisions = [{ attachmentId: 'source:support', kind: 'support', decision: 'support' }];
    value.expense.days[0]!.transportationAmount = '0.00'; value.expense.days[0]!.documentCount = 0;
    value.expense.days[0]!.subsidy = { amount: '10.00', policyBasis: 'Explicit confirmed subsidy-only request' };
  }
  const form = buildExpenseCompleteForm(value.expense, { operatorId: actor });
  const retainedInvoiceRows = buildExpenseCompleteForm(intent().expense, { operatorId: actor }).dataDetails
    .filter(row => Object.values(mapping).some(field => field.group === 'invoice' && field.fieldId === row.fieldId));
  const byId = new Map(Object.values(mapping).map(field => [field.fieldId, field]));
  const controls = { submitted: false, loseResponse: false, transition: true, status: '审批中', log: true, changedForm: false, invoiceUsed: false, invoiceValid: true,
    submitWait: undefined as Promise<void> | undefined, submitReached: undefined as (() => void) | undefined, retainedInvoices: false };
  const raw = () => ({ data: { workflowBaseInfo: { requestId: target, workflowId: workflow, userId: actor, canEdit: !controls.submitted,
    flowStatus: { code: controls.submitted ? '1' : '6', desc: controls.submitted ? controls.status : '待提交' } },
    workflowRequestLogs: controls.submitted && controls.log ? [{ logType: 'SUBMIT' }] : [], formData: { formId: expenseFormId, module: 'workflow', id: target,
      dataDetails: [...form.dataDetails, ...(controls.retainedInvoices ? retainedInvoiceRows : [])].map(row => ({ ...structuredClone(row), ...(controls.changedForm && row.fieldId === mapping.account.fieldId ? { content: 'Changed account' } : {}),
        formField: { id: row.fieldId, subFormId: byId.get(row.fieldId)!.subFormId }, formData: { id: target }, rowId: byId.get(row.fieldId)!.subFormId === '-1' ? target : byId.get(row.fieldId)!.subFormId + String(row.dataIndex),
        id: byId.get(row.fieldId)!.subFormId === '-1' ? target : byId.get(row.fieldId)!.subFormId + String(row.dataIndex) })) } } });
  value.expense.expectedRevision = readExpenseTargetSnapshot(raw(), target, actor, { workflowId: workflow, formId: expenseFormId }).revision;
  const path = join(home, 'config.json'); await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultProfile: 'submit', profiles: { submit: { connections: { oa: 'oa' } } }, connections: { oa: {
    provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', webBaseUrl: 'https://oa-web.example.invalid',
    tenantKey: 'test-tenant', corpId: 'fixture', appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
    travelExpense: { workflowId: workflow, formId: expenseFormId, bindingRequestId: '19' },
  } } }), { mode: 0o600 });
  const calls: { path: string; body: string; url: URL }[] = [];
  const invoice = () => ({ id: invoiceId, number: value.expense.invoices[0]!.number, comm_info: { pro: { date: '2026-05-21', sreim: controls.invoiceUsed ? '1' : '0', valid: controls.invoiceValid },
    price: { total: '10.00', treim: controls.invoiceUsed ? '10.00' : '0', zreim: '0' }, buyer: { company: 'Synthetic buyer' } }, modify_info: { del: '0' } });
  t.mock.method(globalThis, 'fetch', async (value: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(value)), path = url.pathname.slice('/papi/openapi'.length), body = String(init.body ?? ''); calls.push({ path, body, url });
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data, private: PRIVATE });
    if (path === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_SUBMIT_CODE' });
    if (path === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: TOKEN, refreshToken: 'SYNTHETIC_SUBMIT_REFRESH', expires_in: 7200 });
    if (path === '/api/hrm/restful/queryEmployee') return result({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'Synthetic operator' }] });
    if (path === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 }, formFields: Object.values(mapping).map(field => ({ id: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: false, delete: false })) });
    if (path === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') return Response.json({ ...raw(), message: { errcode: 0 }, private: PRIVATE });
    if (path === '/api/inc/biz/v1/sync') return result({ total: 1, infos: [invoice()] });
    if (path === '/api/inc/biz/v1/get') return result({ infos: [{ ret: { ret: 0 }, info: invoice() }] });
    if (path === '/api/workflow/core/paService/v1/submitRequest') {
      assert.equal(url.searchParams.get('access_token'), TOKEN); assert.equal(new Headers(init.headers).get('tenantKey'), null);
      assert.ok(body.includes(`"userid":${actor}`)); assert.ok(body.includes(`"requestId":${target}`));
      assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['remark', 'requestId', 'userid']);
      controls.submitReached?.(); await controls.submitWait;
      if (controls.transition) { controls.submitted = true; controls.invoiceUsed = true; }
      if (controls.loseResponse) throw Error('Synthetic lost submit response');
      return Response.json({ message: { errcode: 0, requestId: 'unrelated-tracking-id' } });
    }
    throw Error('Unexpected submit test request');
  });
  const context: ExecutionContext = { config: { configPath: path, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 81).toString('base64'), APP_KEY: 'SYNTHETIC_APP_KEY', APP_SECRET: 'SYNTHETIC_APP_SECRET' } },
    profile: 'submit', signal: new AbortController().signal, timeoutMs: 3000 };
  await runOaAuth('login', context); calls.length = 0;
  const direct = (key: string) => runExpenseSubmit('direct', value, { ...context, execution: { confirm: true, idempotencyKey: key } });
  return { value, controls, context, calls, direct, home, raw };
}
function recovery(error: unknown): error is RecoveryError {
  assert.ok(error instanceof RecoveryError); assert.equal(error.exitCode, 11); assert.equal(error.retryable, false);
  assert.equal((error.message + JSON.stringify(error)).includes(BANK), false); assert.equal(JSON.stringify(error).includes(PRIVATE), false); return true;
}

test('submit binds a complete revision, performs one first-submit and observes unchanged form plus new log/state', async t => {
  const f = await fixture(t); const prepared = await runExpenseSubmit('prepare', f.value, { ...f.context, execution: { idempotencyKey: 'once' } });
  assert.equal(prepared.submissionObserved, false); assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 0);
  assert.equal(prepared.receipt, null);
  const observed = await runExpenseSubmit('apply', f.value, { ...f.context, execution: { confirm: true } }, prepared.execution!.executionId);
  assert.equal(observed.submissionObserved, true); assert.equal(observed.fullFormMatched, true); assert.equal(observed.execution?.objectId, target);
  assert.equal(observed.flowStatus?.label, '审批中');
  const formUrl = `https://oa-web.example.invalid/sp/workflow/flowpage/view/${target}`;
  assert.equal(observed.formUrl, formUrl);
  assert.deepEqual(observed.receipt, { requestId: target, state: 'submitted', formUrl, executionId: prepared.execution!.executionId });
  const before = f.calls.length; const cached = await f.direct('once');
  assert.equal(cached.readback, 'cached'); assert.deepEqual(cached.receipt, observed.receipt); assert.equal(f.calls.length, before);
  const read = await runExpenseSubmit('reconcile', f.value, f.context, observed.execution!.executionId); assert.equal(read.submissionObserved, true);
  assert.deepEqual(read.receipt, observed.receipt);
  assert.equal(f.calls.slice(before).some(call => call.path.startsWith('/api/inc/')), false, 'Post-submit occupied invoices must not prevent read-only outcome observation');
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 1);
});

test('draft authorization, stale revision and unverified invoice cannot invoke submission', async t => {
  const f = await fixture(t);
  await assert.rejects(runExpenseSubmit('direct', f.value, f.context), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(runExpenseSubmit('direct', f.value, { ...f.context, execution: { confirm: true } }), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
  assert.equal(f.calls.length, 0); f.controls.invoiceValid = false;
  await assert.rejects(f.direct('not-genuine'), { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 0);
  f.controls.invoiceValid = true; f.value.expense.expectedRevision = 'b'.repeat(64);
  await assert.rejects(f.direct('stale'), { code: 'OA_EXPENSE_SUBMIT_REVISION_MISMATCH' });
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 0);
});

test('prepared but undispatched submission cannot be reconciled as already sent', async t => {
  const f = await fixture(t); const prepared = await runExpenseSubmit('prepare', f.value, f.context); const count = f.calls.length;
  await assert.rejects(runExpenseSubmit('reconcile', f.value, f.context, prepared.execution!.executionId), { code: 'OA_EXPENSE_SUBMIT_NOT_DISPATCHED' });
  assert.equal(f.calls.length, count);
});

test('subsidy-only submission rejects undeclared active invoice rows before any write', async t => {
  const f = await fixture(t, true); f.controls.retainedInvoices = true;
  f.value.expense.expectedRevision = readExpenseTargetSnapshot(f.raw(), target, actor, { workflowId: workflow, formId: expenseFormId }).revision;
  await assert.rejects(f.direct('undeclared-invoice'), { code: 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH' });
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest') || call.path.endsWith('saveFormData')).length, 0);
});

for (const emptyInvoices of [false, true]) test(`two confirmed keys cannot concurrently submit the same target (empty invoices: ${emptyInvoices})`, async t => {
  const f = await fixture(t, emptyInvoices); let release!: () => void, reached!: () => void;
  f.controls.submitWait = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { reached = resolve; }); f.controls.submitReached = reached;
  const first = f.direct('first-parallel-key'); await requested;
  try {
    assert.equal(f.controls.submitted, false, 'The second fresh gate still sees the pre-submit draft.');
    await assert.rejects(f.direct('second-parallel-key'), { code: 'OA_EXPENSE_RESOURCE_CONFLICT', exitCode: 6 });
    assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 1);
  } finally { release(); }
  const outcome = await first.catch((error: unknown) => { recovery(error); return error as RecoveryError; });
  if (outcome instanceof RecoveryError) {
    // The concurrent operator proof can invalidate the first proof after its acknowledged write.
    assert.equal((await runExpenseSubmit('reconcile', f.value, f.context, outcome.summary.executionId)).submissionObserved, true);
  } else assert.equal(outcome.submissionObserved, true);
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 1);
});

test('reconcile abandons a stale zero-step claim locally and prevents its original owner from dispatching', async t => {
  const f = await fixture(t), prepared = await runExpenseSubmit('prepare', f.value, f.context);
  const directory = join(f.home, 'state');
  const inspect = new Database(join(directory, 'state.sqlite3'));
  const row = inspect.prepare('SELECT scope, input_hash AS inputHash, operation_version AS operationVersion FROM execution WHERE id = ?').get(prepared.execution!.executionId) as { scope: string; inputHash: string; operationVersion: string };
  inspect.prepare("UPDATE execution SET status = 'dispatching', owner = 'abandoned-owner', expires_at = ? WHERE id = ?").run(Date.now() - 300001, prepared.execution!.executionId); inspect.close();
  const before = f.calls.length;
  await assert.rejects(runExpenseSubmit('reconcile', f.value, f.context, prepared.execution!.executionId), { code: 'OA_EXPENSE_SUBMIT_NOT_DISPATCHED', exitCode: 6 });
  assert.equal(f.calls.length, before, 'A safely abandoned plan needs no OA request.');
  const state = new LocalState(directory);
  try { assert.throws(() => state.startStep({ executionId: prepared.execution!.executionId, owner: 'abandoned-owner' }, 'submit-request'), { code: 'STATE_TRANSITION_INVALID' }); }
  finally { state.close(); }
  assert.ok(row.scope); assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 0);
});

test('lost submission response reconciles the original known target without resubmission or an unused-invoice gate', async t => {
  const f = await fixture(t); f.controls.loseResponse = true;
  let failed: RecoveryError | undefined;
  try { await f.direct('lost'); } catch (error) { assert.ok(recovery(error)); failed = error; }
  assert.ok(failed); assert.equal(failed.summary.objectId, null);
  const count = f.calls.length; await assert.rejects(f.direct('lost'), recovery); assert.equal(f.calls.length, count);
  const observed = await runExpenseSubmit('reconcile', f.value, f.context, failed.summary.executionId);
  assert.equal(observed.submissionObserved, true); assert.equal(observed.execution?.status, 'uncertain');
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 1);
});

for (const mode of ['still-draft', 'missing-log', 'unknown-state', 'abnormal-archive', 'changed-form'] as const) test(`accepted submit with ${mode} is uncertain, never blind success or replay`, async t => {
  const f = await fixture(t);
  if (mode === 'still-draft') f.controls.transition = false;
  if (mode === 'missing-log') f.controls.log = false;
  if (mode === 'unknown-state') f.controls.status = 'Unclassified new state';
  if (mode === 'abnormal-archive') f.controls.status = '异常归档';
  if (mode === 'changed-form') {
    const original = f.controls;
    // Mutate only once the submit endpoint has completed, not the fresh preflight.
    const source = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await source(...args); if (String(args[0]).includes('/submitRequest')) original.changedForm = true; return response;
    });
  }
  let failed: RecoveryError | undefined;
  try { await f.direct(mode); } catch (error) { assert.ok(recovery(error)); failed = error; }
  assert.ok(failed); assert.equal(failed.summary.objectId, target);
  const count = f.calls.length; await assert.rejects(f.direct(mode), recovery); assert.equal(f.calls.length, count);
  assert.equal(f.calls.filter(call => call.path.endsWith('submitRequest')).length, 1);
});
