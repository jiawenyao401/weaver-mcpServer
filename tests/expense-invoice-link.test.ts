import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { expenseCompleteFieldMappings as mapping } from '../src/compat/oa-expense/expense-complete-form.js';
import { homeExpenseFieldMappings as homeFields, homeExpenseFormId, homeExpenseWorkflowId } from '../src/compat/oa-expense/home-expense-form.js';
import type { InvoiceExpenseType } from '../src/compat/oa-expense/expense-invoice-binding.js';
import { receptionExpenseAttachmentFieldId, receptionExpenseFormId, receptionExpenseWorkflowId, receptionInvoiceFields } from '../src/compat/oa-expense/reception-expense-fields.js';
import { RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';

const operation = 'oa.expense.invoice.link';
const actor = '9007199254740993123', traveler = '9007199254740993124', target = '9007199254740993125';
const workflow = '9007199254740993126', invoiceId = '9007199254740993127', oldInvoiceId = '9007199254740993128';
const unknownField = '9007199254740993191', TOKEN = 'SYNTHETIC_LINK_ACCESS', PRIVATE = 'SYNTHETIC_LINK_PRIVATE_DATA';
interface LinkInput {
  expenseType?: InvoiceExpenseType; mode: 'invoice-link'; targetRequestId: string; expectedRevision: string;
  invoices: { infoId: string; number: string; date: string; buyer: string; totalAmount: string; claimedAmount?: string; description: string; dataIndex?: number }[];
}
interface LinkResult {
  formUrl: string | null;
  targetRequestId: string; execution: PublicExecutionSummary | null; linkedToDraft: boolean; readback: 'not-run' | 'live' | 'cached';
  revision: string | null; preservedFieldsMatched: boolean | null; invoiceCount: number; authenticityVerified: boolean | null;
  businessComplete: false; dryRun: boolean; claimAmountsConfirmed: boolean; pendingClaimCount: number;
}
interface Row extends Record<string, unknown> { fieldId: string; content?: unknown; dataIndex?: number; dataOptions?: Record<string, unknown>[] }
const invoiceFields = new Set<string>([mapping.invoice.fieldId, mapping.invoiceDate.fieldId, mapping.invoiceAmount.fieldId, mapping.buyer.fieldId, mapping.description.fieldId]);
function intent(): LinkInput {
  return { mode: 'invoice-link', targetRequestId: target, expectedRevision: 'a'.repeat(64), invoices: [{ infoId: invoiceId,
    number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic buyer', totalAmount: '10.00', claimedAmount: '8.00', description: 'Confirmed train expense' }] };
}
function wire(body: string): Record<string, unknown> {
  return JSON.parse(body, (key, value, context?: { source?: string }) => ['requestId', 'userid'].includes(key) && typeof value === 'number' ? context!.source : value);
}
async function fixture(t: TestContext, template?: InvoiceExpenseType) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-invoice-link-')); t.after(() => rm(home, { recursive: true, force: true }));
  const value = intent();
  if (template) value.expenseType = template;
  const isHome = template === 'home-travel', reception = template === 'business-reception';
  const { defaults: receptionDefaults, ...receptionColumns } = receptionInvoiceFields;
  const receptionAttachment = { fieldId: receptionExpenseAttachmentFieldId, dataKey: 'fj', componentKey: 'FileComponent', subFormId: '-1' };
  const fields = isHome ? { ...homeFields, invoiceAmount: homeFields.claimedInvoiceAmount, note: homeFields.pending,
    traveler: homeFields.reimbursee, description: homeFields.invoiceDescription } : reception ? { ...mapping, ...receptionColumns, attachments: receptionAttachment } : mapping;
  const binding = isHome ? { workflowId: homeExpenseWorkflowId, formId: homeExpenseFormId } : reception
    ? { workflowId: receptionExpenseWorkflowId, formId: receptionExpenseFormId } : { workflowId: workflow, formId: expenseFormId };
  const allowedInvoiceFields = isHome ? new Set([homeFields.invoice, homeFields.buyer, homeFields.invoiceDate, homeFields.invoiceAmount,
    homeFields.claimedInvoiceAmount, homeFields.invoiceDescription].map(field => field.fieldId as string))
    : reception ? new Set(Object.values(receptionColumns).map(field => field.fieldId as string)) : invoiceFields;
  const definitionFields = isHome ? Object.values(homeFields)
    : reception ? [...Object.values(receptionColumns), ...receptionDefaults, receptionAttachment] : Object.values(mapping);
  const definitions = new Map(definitionFields.map(field => [field.fieldId as string, field]));
  const rows: Row[] = [
    { fieldId: fields.applicant.fieldId, dataOptions: [{ optionId: actor, content: 'Synthetic operator' }] },
    { fieldId: fields.reason.fieldId, content: 'Known draft purpose', opaqueTextState: { keep: true } },
    ...(!reception ? [{ fieldId: fields.traveler.fieldId, dataIndex: 1, dataOptions: [{ optionId: traveler }] },
      { fieldId: fields.note.fieldId, dataIndex: 1, content: 'Bank and actual flight times still unknown' }] : []),
    { fieldId: fields.attachments.fieldId, dataOptions: [{ optionId: 'ordinary:invoice', content: 'invoice.pdf', optionObj: { stable: true } },
      { optionId: 'ordinary:support', content: 'application.pdf' }], attachmentState: { keep: true } },
    { fieldId: fields.invoice.fieldId, dataIndex: 1, dataOptions: [{ optionId: oldInvoiceId, optionObj: { old: true } }] },
    { fieldId: fields.invoiceDate.fieldId, dataIndex: 1, content: '2026-05-17' },
    { fieldId: fields.invoiceAmount.fieldId, dataIndex: 1, content: '7.00' },
    { fieldId: fields.buyer.fieldId, dataIndex: 1, content: 'Existing synthetic buyer' },
    { fieldId: fields.description.fieldId, dataIndex: 1, content: 'Existing invoice retained' },
    { fieldId: unknownField, content: PRIVATE, opaqueUnknown: { stable: [false, null, 2] } },
  ];
  if (reception) {
    value.invoices[0]!.dataIndex = 2;
    rows.push({ fieldId: fields.description.fieldId, dataIndex: 2, content: value.invoices[0]!.description },
      { fieldId: fields.invoiceAmount.fieldId, dataIndex: 2, content: '8.000' },
      { fieldId: receptionDefaults[0].fieldId, dataIndex: 2, dataOptions: [{ optionId: '9007199254740993100' }] });
  }
  const original = structuredClone(rows), calls: { path: string; body: string }[] = [], saves: { requestId: string; rows: Row[] }[] = [];
  const controls = { owner: actor, canEdit: true, submitted: false, used: false, deleted: false, duplicate: false, factMismatch: false,
    valid: true as boolean | undefined, metadataChanged: false, loseSave: false, drift: '' as '' | 'unknown' | 'attachment' | 'old-invoice' | 'row-identity' | 'new-field',
    invoiceAmountDefault: undefined as string | undefined, emptyUsageAmounts: false,
    saveReached: undefined as (() => void) | undefined, saveWait: undefined as Promise<void> | undefined };
  const raw = () => ({ workflowBaseInfo: { requestId: target, workflowId: binding.workflowId, userId: controls.owner, canEdit: controls.canEdit,
    flowStatus: { code: controls.submitted ? '1' : '6', desc: controls.submitted ? '审批中' : '待提交' } },
    workflowRequestLogs: controls.submitted ? [{ logType: 'SUBMIT' }] : [], formData: { formId: binding.formId, module: 'workflow', id: target,
      dataDetails: rows.map(item => ({ ...structuredClone(item), id: `${target}${item.fieldId}${item.dataIndex ?? 0}`, rowId: `${target}${item.dataIndex ?? 0}`,
        formData: { id: target }, formField: { id: item.fieldId, subFormId: definitions.get(item.fieldId)?.subFormId ?? '-1' },
        ...(controls.drift === 'row-identity' && saves.length > 0 && item.fieldId === fields.reason.fieldId ? { rowId: `${target}999` } : {}) })) } });
  const path = join(home, 'config.json'); await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultProfile: 'link', profiles: { link: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', webBaseUrl: 'https://oa-web.example.invalid', tenantKey: 'synthetic-link-tenant', corpId: 'synthetic-link-corp',
      appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
      ...(!reception && { [isHome ? 'homeTravelExpense' : 'travelExpense']: { ...binding, bindingRequestId: '19' } }) } } }), { mode: 0o600 });
  const invoice = () => ({ id: invoiceId, number: value.invoices[0]!.number, comm_info: { pro: { date: value.invoices[0]!.date, sreim: controls.used ? '1' : '0', valid: controls.valid },
    price: { total: controls.factMismatch ? '10.01' : '10.00', treim: controls.used ? '8.00' : controls.emptyUsageAmounts ? '' : '0',
      zreim: controls.emptyUsageAmounts ? '' : '0' }, buyer: { company: 'Synthetic buyer' } }, modify_info: { del: controls.deleted ? '1' : '0' } });
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(address)), route = url.pathname.slice('/papi/openapi'.length), body = String(init.body ?? ''); calls.push({ path: route, body });
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data, private: PRIVATE });
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_LINK_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: TOKEN, refreshToken: 'SYNTHETIC_LINK_REFRESH', expires_in: 7200 });
    if (route === '/api/hrm/restful/queryEmployee') return result({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'Synthetic operator' }] });
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 }, formFields: [...definitionFields.map(field => ({ id: field.fieldId, dataKey: field.dataKey,
      componentKey: field.componentKey, subFormId: field.subFormId, required: reception && field.fieldId === fields.invoice.fieldId, delete: controls.metadataChanged && field.fieldId === fields.invoice.fieldId })),
      { id: unknownField, dataKey: 'opaquePreserved', componentKey: 'Text', subFormId: '-1', required: false, delete: false }] });
    if (route === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') { assert.equal(url.searchParams.get('requestId'), target); return result(raw()); }
    if (route === '/api/inc/biz/v1/sync') return result({ total: controls.duplicate ? 2 : 1, infos: controls.duplicate ? [invoice(), { ...invoice(), id: oldInvoiceId }] : [invoice()] });
    if (route === '/api/inc/biz/v1/get') return result({ infos: [{ ret: { ret: 0 }, info: invoice() }] });
    if (route === '/api/workflow/core/paService/v1/saveFormData') {
      assert.equal(url.searchParams.get('access_token'), TOKEN); assert.ok(body.includes(`"userid":${actor}`)); assert.ok(body.includes(`"requestId":${target}`));
      const request = wire(body); assert.deepEqual(Object.keys(request).sort(), ['formData', 'requestId', 'userid']); assert.equal(request.requestId, target);
      const form = request.formData as { formId: string; module: string; dataDetails: Row[] }; assert.equal(form.formId, binding.formId); assert.equal(form.module, 'workflow');
      const claimedAmount = value.invoices[0]!.claimedAmount;
      assert.equal(form.dataDetails.length, reception ? 3 : (claimedAmount === undefined ? 4 : 5) + (isHome ? 1 : 0), 'Only known dedicated invoice facts may be sent.');
      assert.ok(form.dataDetails.every(row => allowedInvoiceFields.has(row.fieldId) && row.dataIndex === 2));
      if (isHome) assert.equal(form.dataDetails.find(row => row.fieldId === homeFields.invoiceAmount.fieldId)!.content, value.invoices[0]!.totalAmount);
      const field = form.dataDetails.find(row => row.fieldId === fields.invoice.fieldId)!;
      assert.deepEqual(field.dataOptions, [{ optionId: invoiceId }], 'The EInvoice field requires a persistent infoId without a content label.');
      if (claimedAmount === undefined || reception) assert.equal(form.dataDetails.some(row => row.fieldId === fields.invoiceAmount.fieldId), false);
      else assert.equal(form.dataDetails.find(row => row.fieldId === fields.invoiceAmount.fieldId)!.content, claimedAmount);
      controls.saveReached?.(); await controls.saveWait;
      for (const changed of form.dataDetails) { assert.ok(!rows.some(row => row.fieldId === changed.fieldId && row.dataIndex === changed.dataIndex)); rows.push(structuredClone(changed)); }
      if (claimedAmount === undefined && controls.invoiceAmountDefault !== undefined) rows.push({ fieldId: fields.invoiceAmount.fieldId, dataIndex: 2, content: controls.invoiceAmountDefault });
      saves.push({ requestId: target, rows: structuredClone(form.dataDetails) });
      if (controls.drift === 'unknown') rows.find(row => row.fieldId === unknownField)!.content = 'Unexpected unknown value';
      if (controls.drift === 'attachment') rows.find(row => row.fieldId === fields.attachments.fieldId)!.dataOptions![0]!.optionObj = { stable: false };
      if (controls.drift === 'old-invoice') rows.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === 1)!.content = '7.01';
      if (controls.drift === 'new-field') rows.push({ fieldId: '9007199254740993192', content: 'Unexpected new business value' });
      if (controls.loseSave) throw Error('Synthetic lost invoice-link receipt');
      return Response.json({ message: { errcode: 0, requestId: 'unrelated-tracking-id' }, private: PRIVATE });
    }
    throw Error('Unexpected invoice-link test request');
  });
  const context: ExecutionContext = { config: { configPath: path, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 121).toString('base64'), APP_KEY: 'SYNTHETIC_LINK_KEY', APP_SECRET: 'SYNTHETIC_LINK_SECRET' } }, profile: 'link', signal: new AbortController().signal, timeoutMs: 5000 };
  const call = (id: string, input: unknown, execution?: ExecutionContext['execution']) => execute(id, input as Record<string, unknown>, { ...context, ...(execution ? { execution } : {}) });
  await runOaAuth('login', context);
  const inspect = async () => await call('oa.expense.inspect', { targetRequestId: target, ...(template ? { expenseType: template } : {}) }) as {
    revision: string; assessment: string; expenseRowIndices?: number[];
  };
  value.expectedRevision = (await inspect()).revision; calls.length = 0;
  const prepare = (key: string) => call('operations.prepare', { operation, ...value }, { idempotencyKey: key }) as Promise<LinkResult>;
  const direct = (key: string, input = value) => call(operation, input, { confirm: true, idempotencyKey: key }) as Promise<LinkResult>;
  const reconcile = (id: string) => call('operations.reconcile', { executionId: id, ...value }) as Promise<LinkResult>;
  return { home, context, value, original, rows, calls, saves, controls, call, inspect, prepare, direct, reconcile };
}
function recovery(error: unknown): error is RecoveryError {
  assert.ok(error instanceof RecoveryError); assert.equal(error.exitCode, 11); assert.equal(error.retryable, false);
  const output = error.message + JSON.stringify(error); for (const hidden of [TOKEN, PRIVATE]) assert.equal(output.includes(hidden), false); return true;
}

test('invoice link is a finite public draft-only operation with an offline preview and no bank or itinerary requirement', async t => {
  let requests = 0; t.mock.method(globalThis, 'fetch', async () => { requests++; throw Error('No network allowed'); });
  const context: ExecutionContext = { config: { configPath: '/nonexistent/invoice-link-config.json', env: {} }, signal: new AbortController().signal, execution: { dryRun: true } };
  const result = await execute(operation, intent() as unknown as Record<string, unknown>, context) as LinkResult;
  assert.equal(result.dryRun, true); assert.equal(result.businessComplete, false); assert.equal(result.linkedToDraft, false); assert.equal(result.execution, null);
  assert.equal(result.invoiceCount, 1); assert.equal(result.revision, null); assert.equal(requests, 0);
  assert.equal(result.formUrl, null);
  assert.equal(result.claimAmountsConfirmed, true); assert.equal(result.pendingClaimCount, 0);
  await assert.rejects(execute(operation, { ...intent(), payments: [] }, context));
  await assert.rejects(execute('oa.expense.invoice.link.any', {}, context), { code: 'CAPABILITY_UNAVAILABLE' });
});

test('prepare/apply/status/reconcile put the real invoice ID in its own subform while all existing draft facts remain unchanged', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(operation, f.value), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(f.call(operation, f.value, { confirm: true }), { code: 'IDEMPOTENCY_KEY_REQUIRED' }); assert.equal(f.calls.length, 0);
  const prepared = await f.prepare('one-link'); assert.equal(prepared.linkedToDraft, false); assert.equal(prepared.execution!.status, 'prepared'); assert.equal(f.saves.length, 0);
  assert.equal(prepared.formUrl, null);
  const before = f.calls.length;
  const status = await execute('operations.status', { executionId: prepared.execution!.executionId }, { ...f.context,
    config: { configPath: f.context.config.configPath!, env: { HUAQING_STATE_HOME: join(f.home, 'state') } } }) as PublicExecutionSummary;
  assert.equal(status.status, 'prepared'); assert.equal(f.calls.length, before);
  const result = await f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }) as LinkResult;
  assert.equal(result.linkedToDraft, true); assert.equal(result.businessComplete, false); assert.equal(result.authenticityVerified, true);
  assert.equal(result.claimAmountsConfirmed, true); assert.equal(result.pendingClaimCount, 0);
  assert.equal(result.preservedFieldsMatched, true); assert.equal(result.readback, 'live'); assert.equal(result.execution!.objectId, target);
  assert.equal(result.formUrl, `https://oa-web.example.invalid/sp/workflow/flowpage/view/${target}`);
  assert.notEqual(result.revision, f.value.expectedRevision); assert.match(result.revision!, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.rows.filter(row => !(row.dataIndex === 2 && invoiceFields.has(row.fieldId))), f.original);
  assert.equal(f.saves.length, 1); assert.ok(!f.calls.some(call => /upload|\/(?:ocr|valid)$|doCreateRequest|submit/i.test(call.path)));
  for (const privateValue of [PRIVATE, TOKEN, 'ordinary:invoice', 'Synthetic buyer']) assert.equal(JSON.stringify(result).includes(privateValue), false);
  const observed = await f.reconcile(result.execution!.executionId); assert.equal(observed.linkedToDraft, true); assert.equal(observed.readback, 'live'); assert.equal(f.saves.length, 1);
  assert.equal(observed.formUrl, result.formUrl);
});

test('a duplicate successful key returns cached data with zero HTTP and a new key cannot duplicate an existing invoice row', async t => {
  const f = await fixture(t); const saved = await f.direct('same-key'), before = f.calls.length;
  f.controls.valid = undefined;
  const repeated = await f.direct('same-key'); assert.equal(repeated.readback, 'cached'); assert.equal(repeated.execution!.executionId, saved.execution!.executionId);
  assert.equal(repeated.formUrl, saved.formUrl);
  assert.equal(repeated.authenticityVerified, null);
  assert.equal(f.calls.length, before); assert.equal(f.saves.length, 1);
  f.value.expectedRevision = (await f.inspect()).revision; await assert.rejects(f.direct('new-key')); assert.equal(f.saves.length, 1);
});

for (const valid of [undefined, false]) test(`invoice link cannot prepare without explicit OA authenticity (valid: ${valid})`, async t => {
  const f = await fixture(t);
  f.controls.valid = valid;
  await assert.rejects(f.prepare('unverified'), { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  await assert.rejects(f.direct('unverified'), { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  assert.equal(f.saves.length, 0);
  assert.ok(!f.calls.some(call => /\/valid$/.test(call.path)));
});

test('invoice link rechecks authenticity at apply and writes nothing when a prepared ticket loses it', async t => {
  const f = await fixture(t);
  const prepared = await f.prepare('verify-before-write');
  f.controls.valid = undefined;
  await assert.rejects(f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }),
    { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  assert.equal(f.saves.length, 0);
  const status = await f.call('operations.status', { executionId: prepared.execution!.executionId }) as PublicExecutionSummary;
  assert.equal(status.status, 'failed');
  assert.deepEqual(status.steps, []);
});

test('explicit unused OA invoices with empty used amounts link once to the dedicated subform and preserve the applicant', async t => {
  const f = await fixture(t);
  f.controls.emptyUsageAmounts = true;

  const saved = await f.direct('empty-usage-amounts');
  assert.equal(saved.linkedToDraft, true);
  assert.equal(saved.readback, 'live');
  assert.equal(saved.preservedFieldsMatched, true);
  assert.equal(f.saves.length, 1);
  const invoiceField = { fieldId: mapping.invoice.fieldId, dataIndex: 2, dataOptions: [{ optionId: invoiceId }] };
  assert.deepEqual(f.saves[0]!.rows.find(row => row.fieldId === mapping.invoice.fieldId), invoiceField);
  assert.deepEqual(f.rows.find(row => row.fieldId === mapping.invoice.fieldId && row.dataIndex === 2), invoiceField);
  assert.deepEqual(f.rows.find(row => row.fieldId === mapping.applicant.fieldId),
    f.original.find(row => row.fieldId === mapping.applicant.fieldId));

  const callCount = f.calls.length;
  const repeated = await f.direct('empty-usage-amounts');
  assert.equal(repeated.readback, 'cached');
  assert.equal(f.calls.length, callCount);
  assert.equal(f.saves.length, 1);
});

for (const serverDefault of [undefined, '0.00']) test(`an unknown claim amount stays pending instead of becoming the face amount (server default: ${serverDefault ?? 'omitted'})`, async t => {
  const f = await fixture(t); delete f.value.invoices[0]!.claimedAmount; f.controls.invoiceAmountDefault = serverDefault;
  const result = await f.direct('unconfirmed-claim');
  assert.equal(result.linkedToDraft, true); assert.equal(result.businessComplete, false); assert.equal(result.claimAmountsConfirmed, false);
  assert.equal(result.pendingClaimCount, 1); assert.equal(result.preservedFieldsMatched, true); assert.equal(f.saves.length, 1);
  assert.equal(f.saves[0]!.rows.length, 4); assert.equal(f.saves[0]!.rows.some(row => row.fieldId === mapping.invoiceAmount.fieldId), false);
  const observed = await f.reconcile(result.execution!.executionId); assert.equal(observed.linkedToDraft, true); assert.equal(observed.pendingClaimCount, 1);
  assert.equal(observed.claimAmountsConfirmed, false); assert.equal(observed.businessComplete, false); assert.equal(f.saves.length, 1);
});

test('an OA auto-filled nonzero amount cannot silently confirm an unknown claim and remains uncertain without replay', async t => {
  const f = await fixture(t); delete f.value.invoices[0]!.claimedAmount; f.controls.invoiceAmountDefault = '10.00'; let executionId = '';
  await assert.rejects(f.direct('auto-filled-claim'), error => { assert.ok(recovery(error)); executionId = error.summary.executionId; return true; });
  assert.equal(f.saves[0]!.rows.some(row => row.fieldId === mapping.invoiceAmount.fieldId), false);
  const before = f.calls.length; await assert.rejects(f.direct('auto-filled-claim'), recovery); assert.equal(f.calls.length, before);
  await assert.rejects(f.reconcile(executionId), recovery); assert.equal(f.saves.length, 1);
});

test('concurrent applies of one prepared invoice link dispatch only one sparse save', async t => {
  const f = await fixture(t), prepared = await f.prepare('concurrent'); let release!: () => void, reached!: () => void;
  f.controls.saveWait = new Promise<void>(resolve => { release = resolve; }); const entered = new Promise<void>(resolve => { reached = resolve; }); f.controls.saveReached = reached;
  const first = f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }) as Promise<LinkResult>;
  await entered;
  try { await assert.rejects(f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }), recovery); }
  finally { release(); }
  const result = await first; assert.equal(result.linkedToDraft, true); assert.equal(f.saves.length, 1);
});

test('lost save receipt retains uncertainty and only reads the original draft during reconcile', async t => {
  const f = await fixture(t); f.controls.loseSave = true; let executionId = '';
  await assert.rejects(f.direct('lost-link'), error => { assert.ok(recovery(error)); executionId = error.summary.executionId; return true; });
  const before = f.calls.length; await assert.rejects(f.direct('lost-link'), recovery); assert.equal(f.calls.length, before);
  const observed = await f.reconcile(executionId); assert.equal(observed.linkedToDraft, true); assert.equal(observed.readback, 'live'); assert.equal(observed.execution!.status, 'uncertain');
  assert.equal(f.saves.length, 1); assert.equal((await f.call('operations.status', { executionId: executionId }) as PublicExecutionSummary).status, 'uncertain');
});

for (const loseReceipt of [false, true]) test(`reconcile remains read-only after a linked draft is locked or submitted (lost receipt: ${loseReceipt})`, async t => {
  const f = await fixture(t); f.controls.loseSave = loseReceipt;
  // OA may occupy the invoice as part of association. Observation must not demand it is still unused.
  f.controls.saveReached = () => { f.controls.used = true; };
  let executionId = '';
  if (loseReceipt) {
    await assert.rejects(f.direct('later-status'), error => { assert.ok(recovery(error)); executionId = error.summary.executionId; return true; });
  } else executionId = (await f.direct('later-status')).execution!.executionId;
  assert.equal(f.saves.length, 1); f.controls.canEdit = false; f.controls.submitted = true; f.controls.valid = undefined;
  const before = f.calls.length, observed = await f.reconcile(executionId);
  assert.equal(observed.linkedToDraft, true); assert.equal(observed.businessComplete, false); assert.equal(observed.readback, 'live');
  assert.equal(observed.authenticityVerified, null);
  assert.equal(observed.preservedFieldsMatched, true); assert.equal(observed.execution!.status, loseReceipt ? 'uncertain' : 'succeeded');
  assert.equal(f.saves.length, 1);
  assert.ok(f.calls.slice(before).every(call => !/saveFormData|doCreateRequest|submit|\/(?:ocr|valid|sync|get)$|upload/i.test(call.path)));
});

for (const change of ['owner', 'canEdit', 'submitted', 'used', 'deleted', 'duplicate', 'factMismatch', 'metadataChanged', 'revision', 'attachment-file-id', 'numeric-file-id'] as const) {
  test(`invoice link refuses ${change} before any sparse save`, async t => {
    const f = await fixture(t);
    if (change === 'owner') f.controls.owner = traveler;
    else if (change === 'canEdit') f.controls.canEdit = false;
    else if (change === 'revision') f.rows.find(row => row.fieldId === unknownField)!.content = 'External change';
    else if (change === 'attachment-file-id') f.value.invoices[0]!.infoId = 'ordinary:invoice';
    else if (change === 'numeric-file-id') f.value.invoices[0]!.infoId = '9007199254740993999';
    else f.controls[change] = true;
    await assert.rejects(f.direct('unsafe')); assert.equal(f.saves.length, 0);
  });
}

for (const drift of ['unknown', 'attachment', 'old-invoice', 'row-identity', 'new-field'] as const) {
  test(`invoice link catches ${drift} readback drift and never replays`, async t => {
    const f = await fixture(t); f.controls.drift = drift; let executionId = '';
    await assert.rejects(f.direct('drift'), error => { assert.ok(recovery(error)); executionId = error.summary.executionId; return true; });
    const before = f.calls.length; await assert.rejects(f.direct('drift'), recovery); assert.equal(f.calls.length, before);
    await assert.rejects(f.reconcile(executionId), recovery); assert.equal(f.saves.length, 1);
  });
}

test('a home-only profile discovers its invoice fields, links a verified entity, and reopens the same draft', async t => {
  const f = await fixture(t, 'home-travel');
  const selection = { expenseType: 'home-travel' };
  assert.deepEqual(await f.call('oa.expense.invoice.preflight', selection), {
    formId: homeExpenseFormId, workflowId: homeExpenseWorkflowId, invoiceFieldsVerified: true,
  });
  f.value.invoices[0]!.claimedAmount = '0.00';
  const prepared = await f.prepare('home-link');
  const linked = await f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }) as LinkResult;
  assert.equal(linked.authenticityVerified, true); assert.equal(linked.preservedFieldsMatched, true);
  assert.equal(linked.claimAmountsConfirmed, true); assert.equal(linked.pendingClaimCount, 0);
  assert.equal(f.saves.length, 1);
  assert.equal((await f.reconcile(prepared.execution!.executionId)).formUrl, linked.formUrl);
  assert.equal((await f.direct('home-link')).readback, 'cached');
  assert.equal(f.saves.length, 1);
});

test('a reception-only profile links a verified entity on the confirmed existing fee row', async t => {
  const f = await fixture(t, 'business-reception');
  const draft = await f.inspect();
  assert.deepEqual(draft.expenseRowIndices, [1, 2]); assert.equal(draft.revision, f.value.expectedRevision);
  assert.deepEqual(await f.call('oa.expense.invoice.preflight', { expenseType: 'business-reception' }), {
    formId: receptionExpenseFormId, workflowId: receptionExpenseWorkflowId, invoiceFieldsVerified: true,
  });
  f.controls.valid = false;
  await assert.rejects(f.prepare('reception-unverified'), { code: 'OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED' });
  assert.equal(f.saves.length, 0);
  f.controls.valid = true;
  const prepared = await f.prepare('reception-link-fee');
  const linked = await f.call('operations.apply', { executionId: prepared.execution!.executionId, ...f.value }, { confirm: true }) as LinkResult;
  assert.equal(linked.authenticityVerified, true); assert.equal(linked.preservedFieldsMatched, true);
  assert.equal(linked.targetRequestId, target); assert.notEqual(linked.revision, f.value.expectedRevision);
  assert.deepEqual(f.rows.slice(0, f.original.length), f.original);
  assert.equal((await f.reconcile(prepared.execution!.executionId)).formUrl, linked.formUrl);
  assert.equal((await f.direct('reception-link-fee')).readback, 'cached');
  assert.equal(f.saves.length, 1);
});
