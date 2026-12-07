import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { LocalState } from '../src/runtime/state.js';
import { hashWriteInput, RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { buildExpenseCompleteForm, expenseCompleteFieldMappings as mapping, type ExpenseCompleteInput } from '../src/compat/oa-expense/expense-complete-form.js';
import type { ExpenseCompleteResult } from '../src/compat/oa-expense/expense-complete.js';

const actor = '9007199254740993123', traveler = '9007199254740993124', target = '9007199254740993125', otherTarget = '9007199254740993128';
const workflow = '9007199254740993126', invoiceId = '9007199254740993127', unknownField = '9007199254740993191';
const BANK = 'PRIVATE_COMPLETION_BANK_CANARY', TOKEN = 'SYNTHETIC_COMPLETION_TOKEN', PRIVATE = 'PRIVATE_COMPLETION_UPSTREAM_CANARY';
interface Row extends Record<string, unknown> { fieldId: string; content?: unknown; dataIndex?: number; dataOptions?: Record<string, unknown>[] }
function intent(): ExpenseCompleteInput {
  return { targetRequestId: target, expectedRevision: 'a'.repeat(64), travelerId: traveler, departmentId: '17', subcompanyId: '18', applicationDate: '2026-05-21',
    reason: 'Explicit confirmed trip purpose', destination: 'Explicit confirmed destination', payments: [{ payee: 'Synthetic payee', bank: 'Synthetic bank', account: BANK, amount: '10.00' }],
    days: [{ date: '2026-05-18', departureTime: '2026-05-18 10', arrivalTime: '2026-05-18 12', origin: { optionId: '1,2,3', content: 'Country/Province/City A' }, destination: { optionId: '1,2,4', content: 'Country/Province/City B' },
      transport: 'Confirmed train', documentCount: 1, transportationAmount: '10.00', lodgingAmount: '0.00', localTransportAmount: '0.00', otherAmount: '0.00', subsidy: { amount: '0.00', policyBasis: 'Confirmed zero subsidy policy' }, note: 'Confirmed itinerary and allocation' }],
    attachmentIds: ['source:invoice', 'source:support'], materialDecisions: [{ attachmentId: 'source:invoice', kind: 'invoice', decision: 'include', infoId: invoiceId }, { attachmentId: 'source:support', kind: 'support', decision: 'support' }],
    invoices: [{ infoId: invoiceId, number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic buyer', totalAmount: '10.00', claimedAmount: '10.00', description: 'Confirmed transport allocation', allocations: [{ date: '2026-05-18', category: 'transportation', amount: '10.00' }] }],
  };
}
function wire(body: string): Record<string, unknown> {
  return JSON.parse(body, (key, value, context?: { source?: string }) => ['requestId', 'userid'].includes(key) && typeof value === 'number' ? context!.source : value);
}
async function fixture(t: TestContext, dedicatedOnly = false) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-complete-')); t.after(() => rm(home, { recursive: true, force: true }));
  const value = intent();
  if (dedicatedOnly) { value.attachmentIds = ['source:support']; value.materialDecisions = [{ attachmentId: 'source:support', kind: 'support', decision: 'support' }]; }
  const form = buildExpenseCompleteForm(value, { operatorId: actor }), definitions = new Map(Object.values(mapping).map(field => [field.fieldId as string, field]));
  function initialRows(): Row[] {
    const rows: Row[] = form.dataDetails.map(detail => ({ ...structuredClone(detail),
      ...(detail.fieldId === mapping.reason.fieldId ? { content: 'Existing original trip purpose' } : {}),
      ...(detail.fieldId === mapping.account.fieldId ? { content: 'Existing original account' } : {}),
      ...(detail.fieldId === mapping.attachments.fieldId ? { dataOptions: value.attachmentIds.map(optionId => ({ optionId, content: `${optionId}.pdf`, optionObj: { revision: 7, state: { available: true } } })), opaqueAttachment: { revision: 11 } } : {}),
      ...(detail.fieldId === mapping.reason.fieldId ? { opaqueControlledState: { keep: true } } : {}),
    }));
    rows.push({ fieldId: unknownField, content: PRIVATE, opaqueUnknown: { keep: false, details: [null, 3, 'stable'] } }); return rows;
  }
  const targets = new Map([[target, initialRows()], [otherTarget, initialRows()]]), saves: string[] = [];
  const controls = { canEdit: true, invoiceValid: true, invoiceUsed: false, metadataChanged: false, loseSave: false,
    drift: '' as '' | 'unknown' | 'attachment' | 'controlled' | 'row-identity' | 'new-row', saveWait: undefined as Promise<void> | undefined, saveReached: undefined as (() => void) | undefined,
    beforeInvoiceGet: undefined as (() => Promise<void>) | undefined };
  const raw = (id: string) => ({ workflowBaseInfo: { requestId: id, workflowId: workflow, userId: actor, canEdit: controls.canEdit, flowStatus: { code: '6', desc: '待提交' } },
    workflowRequestLogs: [], formData: { formId: expenseFormId, module: 'workflow', id,
      dataDetails: targets.get(id)!.map((item, index) => ({ ...structuredClone(item), id: `${id}${index}`, rowId: `${id}${item.dataIndex ?? 0}`, formData: { id },
        formField: { id: item.fieldId, subFormId: definitions.get(item.fieldId)?.subFormId ?? '-1' },
        ...(controls.drift === 'row-identity' && saves.includes(id) && item.fieldId === mapping.reason.fieldId ? { rowId: `${id}999` } : {}) })) } });
  const path = join(home, 'config.json'); await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultProfile: 'complete', profiles: { complete: { connections: { oa: 'oa' } }, parallel: { connections: { oa: 'oa' } } }, connections: { oa: {
    provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', webBaseUrl: 'https://oa-web.example.invalid', tenantKey: 'test-tenant', corpId: 'fixture', appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
    travelExpense: { workflowId: workflow, formId: expenseFormId, bindingRequestId: '19' },
  } } }), { mode: 0o600 });
  const calls: { path: string; body: string; url: URL; headers: Headers }[] = [];
  const invoice = () => ({ id: invoiceId, number: value.invoices[0]!.number, comm_info: { pro: { date: value.invoices[0]!.date, sreim: controls.invoiceUsed ? '1' : '0', valid: controls.invoiceValid },
    price: { total: '10.00', treim: controls.invoiceUsed ? '10.00' : '0', zreim: '0' }, buyer: { company: 'Synthetic buyer' } }, modify_info: { del: '0' } });
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(address)), route = url.pathname.slice('/papi/openapi'.length), body = String(init.body ?? ''); calls.push({ path: route, body, url, headers: new Headers(init.headers) });
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data, private: PRIVATE });
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_COMPLETION_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: TOKEN, refreshToken: 'SYNTHETIC_COMPLETION_REFRESH', expires_in: 7200 });
    if (route === '/api/hrm/restful/queryEmployee') return result({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'Synthetic operator' }] });
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 }, formFields: [...Object.values(mapping).map(field => ({ id: field.fieldId, dataKey: field.dataKey,
      componentKey: field.componentKey, subFormId: field.subFormId, required: false, delete: controls.metadataChanged && field.fieldId === mapping.account.fieldId })),
      { id: unknownField, dataKey: 'opaquePreserved', componentKey: 'Text', subFormId: '-1', required: false, delete: false }] });
    if (route === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') return result(raw(url.searchParams.get('requestId')!));
    if (route === '/api/inc/biz/v1/sync') return result({ total: 1, infos: [invoice()] });
    if (route === '/api/inc/biz/v1/get') { await controls.beforeInvoiceGet?.(); return result({ infos: [{ ret: { ret: 0 }, info: invoice() }] }); }
    if (route === '/api/workflow/core/paService/v1/saveFormData') {
      assert.equal(url.searchParams.get('access_token'), TOKEN); assert.equal(new Headers(init.headers).get('tenantKey'), null);
      assert.ok(body.includes(`"userid":${actor}`)); const request = wire(body), id = request.requestId as string;
      assert.ok(body.includes(`"requestId":${id}`)); assert.deepEqual(Object.keys(request).sort(), ['formData', 'requestId', 'userid']);
      const patch = request.formData as { formId: string; dataDetails: Row[] }; assert.equal(patch.formId, expenseFormId);
      assert.ok(patch.dataDetails.every(row => row.fieldId !== mapping.attachments.fieldId && row.fieldId !== unknownField), 'The sparse save must exclude attachments and unknown fields.');
      controls.saveReached?.(); await controls.saveWait; const rows = targets.get(id)!;
      for (const changed of patch.dataDetails) {
        const existing = rows.find(row => row.fieldId === changed.fieldId && row.dataIndex === changed.dataIndex);
        if (existing) { delete existing.content; delete existing.dataOptions; Object.assign(existing, changed); } else rows.push(structuredClone(changed));
      }
      saves.push(id);
      if (controls.drift === 'unknown') rows.find(row => row.fieldId === unknownField)!.content = 'Unexpected unknown-field change';
      if (controls.drift === 'attachment') rows.find(row => row.fieldId === mapping.attachments.fieldId)!.dataOptions![0]!.optionObj = { revision: 8, state: { available: false } };
      if (controls.drift === 'controlled') rows.find(row => row.fieldId === mapping.account.fieldId)!.content = 'Unexpected changed account';
      if (controls.drift === 'new-row') rows.push({ fieldId: '9007199254740993192', content: 'Unexpected additional field' });
      if (controls.loseSave) throw Error('Synthetic lost completion response');
      return Response.json({ message: { errcode: 0, requestId: 'unrelated-tracking-id' }, private: PRIVATE });
    }
    throw Error('Unexpected completion test request');
  });
  const context: ExecutionContext = { config: { configPath: path, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 82).toString('base64'), APP_KEY: 'SYNTHETIC_APP_KEY', APP_SECRET: 'SYNTHETIC_APP_SECRET' } },
    profile: 'complete', signal: new AbortController().signal, timeoutMs: 3000 };
  async function call(id: string, input: unknown, execution?: ExecutionContext['execution']) { return execute(id, input as Record<string, unknown>, { ...context, ...(execution ? { execution } : {}) }); }
  await runOaAuth('login', context);
  const inspect = async (id = target) => await call('oa.expense.inspect', { targetRequestId: id }) as { revision: string; assessment: string; attachmentIds: string[] };
  value.expectedRevision = (await inspect()).revision; calls.length = 0;
  const direct = (key: string, input = value) => call('oa.expense.complete', input, { confirm: true, idempotencyKey: key }) as Promise<ExpenseCompleteResult>;
  const prepare = (key: string, input = value) => call('operations.prepare', { operation: 'oa.expense.complete', ...input }, { idempotencyKey: key }) as Promise<ExpenseCompleteResult>;
  const reconcile = (id: string, input = value) => call('operations.reconcile', { executionId: id, ...input }) as Promise<ExpenseCompleteResult>;
  return { home, context, value, controls, calls, saves, targets, call, direct, prepare, reconcile, inspect };
}
function recovery(error: unknown): error is RecoveryError {
  assert.ok(error instanceof RecoveryError); assert.equal(error.exitCode, 11); assert.equal(error.retryable, false);
  const visible = error.message + JSON.stringify(error);
  for (const secret of [BANK, TOKEN, PRIVATE]) assert.equal(visible.includes(secret), false); return true;
}

test('inspection reports per-row travel and payment gaps from the same read without disclosing account or traveler values', async t => {
  const f = await fixture(t);
  const rows = f.targets.get(target)!;
  rows.splice(rows.findIndex(cell => cell.fieldId === mapping.origin.fieldId), 1);
  rows.find(cell => cell.fieldId === mapping.bank.fieldId)!.content = ' ';
  const before = f.calls.length;
  const report = await f.call('oa.expense.inspect', { targetRequestId: target, includeFillStatus: true }) as {
    assessment: string; fillStatus: { travel: {dataIndex: number; missing: string[]}[]; payment: { dataIndex: number; missing: string[] }[] }};
  assert.equal(report.assessment, 'not-assessed');
  assert.deepEqual(report.fillStatus.travel, [{ dataIndex: 1, missing: ['origin'] }]);
  assert.deepEqual(report.fillStatus.payment, [{ dataIndex: 1, missing: ['bank'] }]);
  assert.equal(JSON.stringify(report).includes('Existing original account'), false);
  assert.equal(f.calls.length - before, 2);
  assert.equal(Object.hasOwn(await f.inspect(), 'fillStatus'), false);
});

test('one expense inspection can hand off a saved draft with no payment row and an unknown arrival time', async t => {
  const f = await fixture(t);
  const paymentFields = new Set<string>([mapping.payee.fieldId, mapping.bank.fieldId, mapping.account.fieldId, mapping.paymentAmount.fieldId]);
  f.targets.set(target, f.targets.get(target)!.filter(cell => !paymentFields.has(cell.fieldId) && cell.fieldId !== mapping.arrivalTime.fieldId));
  const before = f.calls.length;
  const report = await f.call('oa.expense.inspect', { targetRequestId: target, includeFillStatus: true }) as {
    formUrl: string; fillStatus: { recordedTotalAmount: string | null; missingSections: string[]; travel: unknown[]; payment: unknown[] };
  };
  assert.equal(report.formUrl, 'https://oa-web.example.invalid/sp/workflow/flowpage/view/' + target);
  assert.equal(report.fillStatus.recordedTotalAmount, '10.00');
  assert.deepEqual(report.fillStatus.missingSections, ['payment']);
  assert.deepEqual(report.fillStatus.travel, [{ dataIndex: 1, missing: ['arrivalTime'] }]);
  assert.deepEqual(report.fillStatus.payment, []);
  assert.equal(f.calls.length - before, 2);
});

test('completion catalog is finite and dry-run validates complete financial input without configuration or HTTP', async t => {
  let requests = 0; t.mock.method(globalThis, 'fetch', async () => { requests++; throw Error('No remote access allowed'); });
  const value = intent(), context: ExecutionContext = { config: { configPath: '/nonexistent/completion-config.json', env: {} }, signal: new AbortController().signal, execution: { dryRun: true } };
  const result = await execute('oa.expense.complete', value as unknown as Record<string, unknown>, context) as ExpenseCompleteResult;
  assert.equal(result.dryRun, true); assert.equal(result.execution, null); assert.equal(result.businessComplete, false); assert.equal(result.totalAmount, '10.00');
  assert.equal(result.formUrl, null);
  await assert.rejects(execute('oa.expense.complete.any', {}, context), { code: 'CAPABILITY_UNAVAILABLE' });
  await assert.rejects(execute('oa.expense.complete', { ...value, approval: true }, context), { code: 'INVALID_INPUT' });
  const invalid = structuredClone(value); invalid.days[0]!.transportationAmount = '9.99';
  await assert.rejects(execute('oa.expense.complete', invalid as unknown as Record<string, unknown>, context), { code: 'OA_EXPENSE_COMPLETE_INPUT_INVALID' });
  assert.equal(requests, 0);
});

test('completion prepare/apply and status share one catalog and preserve the full sparse target', async t => {
  const f = await fixture(t), original = structuredClone(f.targets.get(target)!);
  await assert.rejects(f.call('oa.expense.complete', f.value), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(f.call('oa.expense.complete', f.value, { confirm: true }), { code: 'IDEMPOTENCY_KEY_REQUIRED' }); assert.equal(f.calls.length, 0);
  const prepared = await f.prepare('once'); assert.equal(prepared.execution?.status, 'prepared'); assert.equal(prepared.completeDraftObserved, false); assert.equal(f.saves.length, 0);
  assert.equal(prepared.formUrl, null);
  const before = f.calls.length;
  const status = await execute('operations.status', { executionId: prepared.execution!.executionId }, { ...f.context, config: { configPath: f.context.config.configPath!, env: { HUAQING_STATE_HOME: join(f.home, 'state') } } }) as PublicExecutionSummary;
  assert.equal(status.status, 'prepared'); assert.equal(f.calls.length, before, 'Status must work without credentials or HTTP.');
  const applied = await f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }) as ExpenseCompleteResult;
  assert.equal(applied.completeDraftObserved, true); assert.equal(applied.businessComplete, true); assert.equal(applied.preservedFieldsMatched, true);
  assert.equal(applied.formUrl, `https://oa-web.example.invalid/sp/workflow/flowpage/view/${target}`);
  assert.equal(applied.execution?.objectId, target); assert.equal(applied.execution?.status, 'succeeded'); assert.match(applied.revision!, /^[a-f0-9]{64}$/); assert.notEqual(applied.revision, f.value.expectedRevision);
  assert.deepEqual(f.targets.get(target)!.find(row => row.fieldId === unknownField), original.find(row => row.fieldId === unknownField));
  assert.deepEqual(f.targets.get(target)!.find(row => row.fieldId === mapping.attachments.fieldId), original.find(row => row.fieldId === mapping.attachments.fieldId));
  assert.deepEqual(f.targets.get(target)!.find(row => row.fieldId === mapping.reason.fieldId)!.opaqueControlledState, { keep: true });
  const cachedBefore = f.calls.length, cached = await f.direct('once');
  assert.equal(cached.readback, 'cached'); assert.equal(cached.formUrl, applied.formUrl); assert.equal(f.calls.length, cachedBefore); assert.equal(f.saves.length, 1);
  for (const secret of [BANK, TOKEN, PRIVATE]) assert.equal(JSON.stringify(applied).includes(secret), false);
});

test('complete financial workflow uses dedicated invoice entities without requiring their PDF in ordinary attachments', async t => {
  const f = await fixture(t, true), result = await f.direct('dedicated-only');
  assert.equal(result.completeDraftObserved, true); assert.equal(result.businessComplete, true);
  const ordinary = f.targets.get(target)!.find(row => row.fieldId === mapping.attachments.fieldId)!;
  assert.deepEqual(ordinary.dataOptions!.map(option => option.optionId), ['source:support']);
  const invoice = f.targets.get(target)!.find(row => row.fieldId === mapping.invoice.fieldId)!;
  assert.equal(invoice.dataOptions![0]!.optionId, invoiceId); assert.equal(f.saves.length, 1);
});

test('confirmed direct completion saves once and returns a fresh revision usable by later operations', async t => {
  const f = await fixture(t), result = await f.direct('direct'); const inspected = await f.inspect();
  assert.equal(result.revision, inspected.revision); assert.equal(inspected.assessment, 'not-assessed'); assert.equal(result.invoiceCount, 1); assert.equal(result.totalAmount, '10.00');
  const before = f.calls.length; assert.equal((await f.direct('direct')).readback, 'cached'); assert.equal(f.calls.length, before); assert.equal(f.saves.length, 1);
});

test('stale revision and ineligible invoice cannot dispatch a financial save', async t => {
  const f = await fixture(t), prepared = await f.prepare('stale');
  f.targets.get(target)!.find(row => row.fieldId === unknownField)!.content = 'Concurrent external update';
  await assert.rejects(f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }), { code: 'OA_EXPENSE_COMPLETE_CONFLICT' });
  f.value.expectedRevision = (await f.inspect()).revision; f.controls.invoiceValid = false;
  await assert.rejects(f.direct('unverified'), { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  f.controls.invoiceValid = true; f.controls.invoiceUsed = true;
  await assert.rejects(f.direct('used'), { code: 'OA_EXPENSE_INVOICE_IN_USE' }); assert.equal(f.saves.length, 0);
});

test('a subsidy-only completion cannot leave existing active invoice rows outside its declared intent', async t => {
  const f = await fixture(t); f.value.invoices = [];
  f.value.days[0]!.transportationAmount = '0.00'; f.value.days[0]!.documentCount = 0;
  f.value.days[0]!.subsidy = { amount: '10.00', policyBasis: 'Confirmed subsidy-only policy' };
  f.value.materialDecisions = [{ attachmentId: 'source:invoice', kind: 'invoice', decision: 'exclude', reason: 'Explicitly excluded' },
    { attachmentId: 'source:support', kind: 'support', decision: 'support' }];
  // All non-invoice business values already match. Only the undeclared old invoice subform remains active.
  const desired = buildExpenseCompleteForm(f.value, { operatorId: actor }), rows = f.targets.get(target)!;
  for (const field of desired.dataDetails.filter(item => item.fieldId !== mapping.attachments.fieldId)) {
    const current = rows.find(row => row.fieldId === field.fieldId && row.dataIndex === field.dataIndex)!;
    delete current.content; delete current.dataOptions; Object.assign(current, structuredClone(field));
  }
  f.value.expectedRevision = (await f.inspect()).revision;
  await assert.rejects(f.prepare('undeclared-invoice'), { code: 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH' });
  await assert.rejects(f.direct('undeclared-direct'), { code: 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH' });
  assert.equal(f.saves.length, 0); assert.equal(f.value.invoices.length, 0);
});

for (const drift of ['unknown', 'attachment', 'controlled', 'row-identity', 'new-row'] as const) test(`completion readback ${drift} drift remains uncertain and cannot replay`, async t => {
  const f = await fixture(t); f.controls.drift = drift; let id = '';
  await assert.rejects(f.direct('drift'), error => { assert.ok(recovery(error)); id = error.summary.executionId; assert.equal(error.summary.objectId, target); return true; });
  const before = f.calls.length; await assert.rejects(f.direct('drift'), recovery); assert.equal(f.calls.length, before);
  await assert.rejects(f.reconcile(id), recovery); assert.equal(f.saves.length, 1);
});

test('a lost completion response reconciles only the original target without replaying or rewriting history', async t => {
  const f = await fixture(t); f.controls.loseSave = true; let id = '';
  await assert.rejects(f.direct('lost'), error => { assert.ok(recovery(error)); id = error.summary.executionId; assert.equal(error.summary.objectId, null); return true; });
  const before = f.calls.length; await assert.rejects(f.direct('lost'), recovery); assert.equal(f.calls.length, before);
  const observed = await f.reconcile(id); assert.equal(observed.businessComplete, true); assert.equal(observed.readback, 'live'); assert.equal(observed.execution?.status, 'uncertain');
  assert.equal(observed.formUrl, `https://oa-web.example.invalid/sp/workflow/flowpage/view/${target}`);
  assert.equal(f.saves.length, 1);
  const status = await f.call('operations.status', { executionId: id }) as PublicExecutionSummary; assert.equal(status.status, 'uncertain');
});

for (const shared of ['target', 'invoice'] as const) test(`two completion keys cannot concurrently claim the same ${shared}`, async t => {
  const f = await fixture(t), second = structuredClone(f.value);
  if (shared === 'invoice') { second.targetRequestId = otherTarget; second.expectedRevision = (await f.inspect(otherTarget)).revision; }
  let release!: () => void, reached!: () => void; f.controls.saveWait = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { reached = resolve; }); f.controls.saveReached = reached;
  const first = f.direct('parallel-first'); await requested;
  try { await assert.rejects(f.direct('parallel-second', second), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' }); }
  finally { release(); }
  const outcome = await first.catch(error => { recovery(error); return error as RecoveryError; });
  if (outcome instanceof RecoveryError) assert.equal((await f.reconcile(outcome.summary.executionId)).completeDraftObserved, true);
  else assert.equal(outcome.completeDraftObserved, true);
  assert.deepEqual(f.saves, [target]);
});

test('a deferred competing plan cannot validate before the target reservation or transfer a stale snapshot after another save', async t => {
  const f = await fixture(t), parallel = { ...f.context, profile: 'parallel' }, second = { ...f.value, reason: 'Different confirmed replacement' };
  await runOaAuth('login', parallel);
  const prepare = async (key: string) => await execute('operations.prepare', { operation: 'oa.expense.complete', ...second }, { ...parallel, execution: { idempotencyKey: key } }) as ExpenseCompleteResult;
  const competing = await prepare('competing'), later = await prepare('later-stale');
  let release!: () => void, reached!: () => void;
  f.controls.saveWait = new Promise<void>(resolve => { release = resolve; }); const requested = new Promise<void>(resolve => { reached = resolve; }); f.controls.saveReached = reached;
  const first = f.direct('first-writer'); await requested;
  // If a competing execution reads before reserving, this deliberately delayed get lets the first save finish,
  // exposing a stale linked transfer rather than merely testing an already-reserved conflict.
  f.controls.beforeInvoiceGet = async () => { release(); await first; };
  const before = f.calls.length;
  try {
    await assert.rejects(execute('operations.apply', { executionId: competing.execution!.executionId, ...second }, { ...parallel, execution: { confirm: true } }), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
    assert.equal(f.calls.length, before, 'The competing fresh gate must not read before owning its target and invoice.');
  } finally { release(); }
  const saved = await first; f.controls.beforeInvoiceGet = undefined;
  await assert.rejects(execute('operations.apply', { executionId: later.execution!.executionId, ...second }, { ...parallel, execution: { confirm: true } }), { code: 'OA_EXPENSE_COMPLETE_CONFLICT' });
  assert.equal(f.saves.length, 1); assert.equal(f.targets.get(target)!.find(row => row.fieldId === mapping.reason.fieldId)!.content, f.value.reason);
  const db = new Database(join(f.home, 'state', 'state.sqlite3'), { readonly: true });
  try {
    const claims = db.prepare('SELECT execution_id, previous_execution_id, phase FROM expense_resource_claim').all() as { execution_id: string; previous_execution_id: string | null; phase: string }[];
    assert.equal(claims.length, 2); assert.ok(claims.every(row => row.execution_id === saved.execution!.executionId && row.previous_execution_id === null && row.phase === 'linked'));
  } finally { db.close(); }
});

test('completion reconcile safely abandons only an expired zero-step claim and prevents its old owner from dispatching', async t => {
  const f = await fixture(t), prepared = await f.prepare('crashed'), directory = join(f.home, 'state');
  const db = new Database(join(directory, 'state.sqlite3'));
  const app = (db.prepare('SELECT scope FROM auth_binding LIMIT 1').get() as { scope: string }).scope;
  db.prepare("UPDATE execution SET status = 'dispatching', owner = 'crashed-owner', expires_at = ? WHERE id = ?").run(Date.now() - 300001, prepared.execution!.executionId);
  db.prepare("INSERT INTO expense_resource_claim(application_scope,resource_key,kind,execution_id,target_request_id,phase) VALUES (?,?,'target',?,?,'reserved')")
    .run(app, hashWriteInput(['target', target]), prepared.execution!.executionId, target); db.close();
  const before = f.calls.length;
  await assert.rejects(f.reconcile(prepared.execution!.executionId), { code: 'OA_EXPENSE_COMPLETE_NOT_DISPATCHED' }); assert.equal(f.calls.length, before);
  const status = await f.call('operations.status', { executionId: prepared.execution!.executionId }) as PublicExecutionSummary; assert.equal(status.status, 'failed');
  const state = new LocalState(directory);
  try { assert.throws(() => state.startStep({ executionId: prepared.execution!.executionId, owner: 'crashed-owner' }, 'complete-form-data'), { code: 'STATE_TRANSITION_INVALID' }); }
  finally { state.close(); }
  assert.equal((await f.direct('after-crash')).completeDraftObserved, true); assert.equal(f.saves.length, 1);
});
