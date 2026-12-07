import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { failureEnvelope } from '../src/runtime/envelope.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import type { PublicExecutionSummary } from '../src/runtime/write-execution.js';

const operation = 'oa.expense.payment.fill';
const actor = '9007199254740993123', traveler = '9007199254740993124', otherTraveler = '9007199254740993128';
const target = '9007199254740993125', workflow = '9007199254740993126', source = '9007199254740993127';
const payee = '员工甲', bank = '华东商业银行营业部', account = '12345678901234567890';
const token = 'SYNTHETIC_PAYMENT_ACCESS', privateValue = 'SYNTHETIC_PAYMENT_PRIVATE';
const savePath = '/api/workflow/core/paService/v1/saveFormData';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const historyPath = '/api/workflow/list/paService/v1/getMyWorkflowRequestList';
const webBaseUrl = 'https://oa-web.example.invalid/portal';
const expectedFormUrl = `${webBaseUrl}/sp/workflow/flowpage/view/${target}`;
const total = '12.34';
interface Row {
  fieldId: string; dataIndex?: number; content?: string;
  dataOptions?: { optionId: string; type?: string; optionObj?: Record<string, unknown> }[];
}
interface PaymentResult {
  formUrl: string | null;
  execution: PublicExecutionSummary | null;
  sourceRequestId: string | null;
  paymentSaved: boolean;
  paymentAmountFilled: boolean | null;
  readback: 'not-run' | 'live' | 'cached';
  preservedFieldsMatched: boolean | null;
  businessComplete: false;
}

const paymentPatch: Row[] = [
  { fieldId: fields.payee.fieldId, dataIndex: 2, content: payee },
  { fieldId: fields.bank.fieldId, dataIndex: 2, content: bank },
  { fieldId: fields.account.fieldId, dataIndex: 2, content: account },
];

function assertPrivate(result: unknown): void {
  const serialized = JSON.stringify(result);
  for (const value of [payee, bank, account, token, privateValue]) assert.equal(serialized.includes(value), false);
}
const allocations = Array.from({ length: 20 }, (_, index) => ({
  payee: `收款方${index + 1}`, bank, account: `0000123456789${String(index + 1).padStart(2, '0')}`,
  amount: index === 19 ? '12.15' : '0.01',
}));

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-expense-payment-fill-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'expense', profiles: { expense: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', webBaseUrl, tenantKey: 'fixture-tenant', corpId: 'fixture-corp',
      appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
      travelExpense: { workflowId: workflow, formId: expenseFormId, bindingRequestId: '19' } } } }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 58).toString('base64'), APP_KEY: 'SYNTHETIC_APP_KEY', APP_SECRET: 'SYNTHETIC_APP_SECRET' } },
  profile: 'expense', signal: new AbortController().signal, timeoutMs: 3000 };
  const controls = { sourceTraveler: traveler, invoiceTimingDrifts: false };
  const rows: Row[] = [
    { fieldId: fields.applicant.fieldId, dataOptions: [{ optionId: actor }] },
    { fieldId: fields.reason.fieldId, content: 'Original travel purpose' },
    { fieldId: fields.attachments.fieldId, dataOptions: [{ optionId: 'support:original' }] },
    { fieldId: fields.invoice.fieldId, dataIndex: 1, dataOptions: [{ optionId: '9007199254740993150' }] },
    { fieldId: fields.traveler.fieldId, dataIndex: 1, dataOptions: [{ optionId: traveler, type: 'user' }] },
    { fieldId: fields.note.fieldId, dataIndex: 1, content: 'Keep the confirmed travel note' },
    { fieldId: fields.totalAmount.fieldId, content: total },
    { fieldId: fields.rowTotal.fieldId, dataIndex: 1, content: total },
    { fieldId: fields.paymentAmount.fieldId, dataIndex: 2, content: '0.00' },
  ];
  const archivedRows = (): Row[] => [
    { fieldId: fields.traveler.fieldId, dataIndex: 1, dataOptions: [{ optionId: controls.sourceTraveler, type: 'user' }] },
    ...paymentPatch.map(row => ({ ...row, dataIndex: 1 })),
    { fieldId: fields.paymentAmount.fieldId, dataIndex: 1, content: '789.01' },
  ];
  const definitions = new Map(Object.values(fields).map(field => [field.fieldId as string, field]));
  let draftReads = 0;
  function raw(requestId: string) {
    const archived = requestId === source;
    if (!archived) draftReads++;
    return { workflowBaseInfo: { requestId, workflowId: workflow, userId: actor, canEdit: !archived,
      requestName: archived ? '已办差旅报销' : '差旅草稿', flowStatus: archived ? { code: '3', desc: '正常归档' } : { code: '6', desc: '待提交' } },
    workflowRequestLogs: archived ? [{ logType: 'SUBMIT' }] : [], formData: { formId: expenseFormId, id: requestId, module: 'workflow',
      dataDetails: (archived ? archivedRows() : rows).map(row => {
        const copy = structuredClone(row);
        const invoiceDisplay = copy.dataOptions?.[0]?.optionObj;
        if (controls.invoiceTimingDrifts && row.fieldId === fields.invoice.fieldId && invoiceDisplay) {
          invoiceDisplay.costTimeInfo = `label-render:${draftReads}ms`;
        }
        return { ...copy, id: `${requestId}${row.fieldId}${row.dataIndex ?? 0}`, rowId: `${requestId}${row.dataIndex ?? 0}`,
          formData: { id: requestId }, formField: { id: row.fieldId, subFormId: definitions.get(row.fieldId)!.subFormId } };
      }) } };
  }
  const calls: { route: string; requestId: string | null }[] = [], saves: Row[][] = [];
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(address));
    const route = url.pathname.slice('/papi/openapi'.length), requestId = url.searchParams.get('requestId');
    calls.push({ route, requestId });
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data, private: privateValue });
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_PAYMENT_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: token, refreshToken: 'SYNTHETIC_PAYMENT_REFRESH', expires_in: 7200 });
    assert.equal(url.searchParams.get('access_token'), token);
    if (route === '/api/hrm/restful/queryEmployee') {
      const { ids: [id] } = JSON.parse(String(init.body));
      assert.ok(id === actor || id === traveler);
      return result({ current: 1, pageSize: 100, total: 1, data: [{ id, username: id === traveler ? payee : 'OA操作员' }] });
    }
    if (route === detailPath) {
      assert.ok(requestId === target || requestId === source);
      assert.equal(url.searchParams.get('userid'), actor);
      return result(raw(requestId));
    }
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 },
      formFields: Object.values(fields).map(field => ({ id: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey,
        subFormId: field.subFormId, required: false, delete: false })) });
    if (route === savePath) {
      const body = String(init.body);
      assert.ok(body.includes(`"userid":${actor}`) && body.includes(`"requestId":${target}`));
      const { formData } = JSON.parse(body) as { formData: { formId: string; module: string; dataDetails: Row[] } };
      assert.equal(formData.formId, expenseFormId);
      assert.equal(formData.module, 'workflow');
      saves.push(formData.dataDetails);
      for (const patch of formData.dataDetails) {
        const existing = rows.find(row => row.fieldId === patch.fieldId && row.dataIndex === patch.dataIndex);
        if (existing) Object.assign(existing, patch); else rows.push(structuredClone(patch));
      }
      return result(null);
    }
    assert.fail(`Unexpected payment test route: ${route}`);
  });
  const call = (id: string, input: Record<string, unknown>, execution?: ExecutionContext['execution']) =>
    execute(id, input, { ...context, ...(execution === undefined ? {} : { execution }) });
  await runOaAuth('login', context);
  async function input() {
    const draft = await call('oa.expense.inspect', { targetRequestId: target }) as { revision: string };
    return { targetRequestId: target, sourceRequestId: source, expectedRevision: draft.revision };
  }
  return { home, rows, calls, saves, controls, call, input };
}

test('payment fill uses only the verified archived account, derives amount from this draft and replays without HTTP', async t => {
  const f = await fixture(t), input = await f.input(), before = structuredClone(f.rows);
  const idempotencyKey = 'payment-fill-same-key';
  const prepared = await f.call('operations.prepare', { operation, ...input }, { idempotencyKey }) as PaymentResult;
  assert.equal(prepared.paymentSaved, false);
  assert.equal(prepared.readback, 'not-run');
  assert.equal(prepared.formUrl, null);
  assert.equal(f.saves.length, 0);
  assertPrivate(prepared);

  const executionId = prepared.execution!.executionId;
  const saved = await f.call('operations.apply', { executionId, ...input }, { confirm: true }) as PaymentResult;
  assert.equal(saved.paymentSaved, true);
  assert.equal(saved.paymentAmountFilled, true);
  assert.equal(saved.readback, 'live');
  assert.equal(saved.formUrl, expectedFormUrl);
  assert.equal(saved.sourceRequestId, source);
  assert.equal(saved.preservedFieldsMatched, true);
  assert.equal(saved.businessComplete, false);
  assertPrivate(saved);
  assert.deepEqual(f.saves, [[...paymentPatch, { fieldId: fields.paymentAmount.fieldId, dataIndex: 2, content: '12.34' }]]);
  assert.deepEqual(f.rows.filter(row => row.dataIndex !== 2), before.filter(row => row.dataIndex !== 2));

  const callsAfterSave = f.calls.length;
  const cached = await f.call(operation, input, { confirm: true, idempotencyKey }) as PaymentResult;
  assert.equal(cached.readback, 'cached');
  assert.equal(cached.formUrl, expectedFormUrl);
  assert.equal(cached.paymentSaved, true);
  assert.equal(cached.execution?.executionId, executionId);
  assert.equal(f.calls.length, callsAfterSave);
  assert.equal(f.saves.length, 1);
  assertPrivate(cached);
});

test('invoice option timing drift does not invalidate payment prepare, apply or live readback', async t => {
  const f = await fixture(t);
  const option = f.rows.find(row => row.fieldId === fields.invoice.fieldId)!.dataOptions![0]!;
  option.optionObj = { displayLabel: 'Synthetic invoice', nested: { stable: true } };
  const invoiceBefore = structuredClone(option);
  const beforeTiming = await f.input();
  f.controls.invoiceTimingDrifts = true;
  const input = await f.input();
  const prepared = await f.call('operations.prepare', { operation, ...input }, { idempotencyKey: 'invoice-timing' }) as PaymentResult;
  const saved = await f.call('operations.apply', { executionId: prepared.execution!.executionId, ...input }, { confirm: true }) as PaymentResult;

  assert.equal(input.expectedRevision, beforeTiming.expectedRevision);
  assert.equal(saved.paymentSaved, true);
  assert.equal(saved.preservedFieldsMatched, true);
  assert.equal(saved.readback, 'live');
  assert.deepEqual(f.saves, [[...paymentPatch, { fieldId: fields.paymentAmount.fieldId, dataIndex: 2, content: total }]]);
  assert.deepEqual(option, invoiceBefore);
  assertPrivate(saved);
});

test('invoice option IDs, business metadata and other fields still invalidate old payment revisions', async t => {
  const f = await fixture(t);
  const invoice = f.rows.find(row => row.fieldId === fields.invoice.fieldId)!.dataOptions![0]!;
  const attachment = f.rows.find(row => row.fieldId === fields.attachments.fieldId)!.dataOptions![0]!;
  const invoiceId = invoice.optionId;
  invoice.optionObj = { displayLabel: 'Synthetic invoice', nested: { costTimeInfo: 'stable business value' } };
  attachment.optionObj = { costTimeInfo: 'attachment metadata' };
  const input = await f.input();
  const expectStale = (idempotencyKey: string) => assert.rejects(f.call(operation, input, { confirm: true, idempotencyKey }),
    { code: 'OA_EXPENSE_PAYMENT_REVISION_CHANGED' });

  invoice.optionId = '9007199254740993151';
  await expectStale('changed-invoice-option-id');
  invoice.optionId = invoiceId;
  invoice.optionObj.nested = { costTimeInfo: 'changed business value' };
  await expectStale('changed-nested-invoice-field');
  invoice.optionObj.nested = { costTimeInfo: 'stable business value' };
  attachment.optionObj.costTimeInfo = 'changed attachment metadata';
  await expectStale('changed-noninvoice-option-field');

  assert.equal(f.saves.length, 0);
  assert.equal(f.calls.some(call => call.requestId === source), false);
});

test('payment fill blocks stale revisions and mismatched archived employees before writing and leaves an unverified amount alone', async t => {
  const f = await fixture(t), input = await f.input();
  const submit = (idempotencyKey: string, value = input) => f.call(operation, value, { confirm: true, idempotencyKey });
  const beforeStale = f.calls.length;
  await assert.rejects(submit('stale-revision', { ...input, expectedRevision: 'a'.repeat(64) }), error => {
    const { envelope } = failureEnvelope(operation, error, 'fixture-request');
    assert.equal(envelope.error.code, 'OA_EXPENSE_PAYMENT_REVISION_CHANGED');
    assert.match(envelope.error.hint ?? '', /oa\.expense\.inspect/u);
    assert.equal(envelope.error.retryable, false);
    return true;
  });
  assert.equal(f.calls.slice(beforeStale).some(call => call.requestId === source), false);
  assert.equal(f.saves.length, 0);

  f.controls.sourceTraveler = otherTraveler;
  await assert.rejects(submit('wrong-archived-employee'), error => {
    const { envelope } = failureEnvelope(operation, error, 'fixture-request');
    assert.equal(envelope.error.code, 'OA_EXPENSE_PAYMENT_SOURCE_REQUIRED');
    assertPrivate(envelope);
    return true;
  });
  assert.equal(f.saves.length, 0);

  f.controls.sourceTraveler = traveler;
  f.rows.find(row => row.fieldId === fields.rowTotal.fieldId)!.content = '11.00';
  const saved = await submit('account-only', await f.input()) as PaymentResult;
  assert.equal(saved.paymentSaved, true);
  assert.equal(saved.paymentAmountFilled, false);
  assert.equal(saved.readback, 'live');
  assert.deepEqual(f.saves, [paymentPatch]);
  assert.equal(f.rows.find(row => row.fieldId === fields.paymentAmount.fieldId)?.content, '0.00');
  assertPrivate(saved);
});

test('legacy confirmed account may differ from the draft traveler and avoids history and plaintext storage', async t => {
  const f = await fixture(t);
  const { targetRequestId, expectedRevision } = await f.input();
  const otherName = '员工乙';
  const input = { targetRequestId, expectedRevision, payment: { payee: otherName, bank, account } };
  const idempotencyKey = 'confirmed-payment';
  const prepared = await f.call('operations.prepare', { operation, ...input }, { idempotencyKey }) as PaymentResult;
  assert.equal(f.saves.length, 0);
  assert.equal(prepared.sourceRequestId, null);
  assertPrivate(prepared);

  const executionId = prepared.execution!.executionId;
  await assert.rejects(f.call('operations.apply', { executionId, ...input, payment: { ...input.payment, account: `${account}1` } }, { confirm: true }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.saves.length, 0);
  const saved = await f.call('operations.apply', { executionId, ...input }, { confirm: true }) as PaymentResult;
  assert.equal(saved.paymentSaved, true);
  assert.equal(saved.paymentAmountFilled, true);
  assert.equal(saved.sourceRequestId, null);
  assert.equal(saved.readback, 'live');
  assertPrivate(saved);
  assert.deepEqual(f.saves, [[{ ...paymentPatch[0], content: otherName }, ...paymentPatch.slice(1),
    { fieldId: fields.paymentAmount.fieldId, dataIndex: 2, content: total }]]);

  const observed = await f.call('operations.reconcile', { executionId, ...input }) as PaymentResult;
  assert.equal(observed.readback, 'live');
  assert.equal(observed.formUrl, expectedFormUrl);
  assert.equal(observed.preservedFieldsMatched, true);
  assert.equal(observed.sourceRequestId, null);
  assertPrivate(observed);
  assert.equal(f.saves.length, 1);
  assert.equal(f.calls.some(call => call.route === historyPath || call.requestId === source), false);

  const state = await readFile(join(f.home, 'state', 'state.sqlite3'));
  for (const privateFact of [otherName, bank, account]) assert.equal(state.includes(Buffer.from(privateFact)), false);
});

test('payment validation rejects mixed sources, invalid accounts and out-of-bounds allocations before calling OA', async t => {
  const f = await fixture(t);
  const { targetRequestId, expectedRevision } = await f.input();
  const input = { targetRequestId, expectedRevision, payment: { payee, bank, account } };
  const before = f.calls.length;
  await assert.rejects(f.call(operation, { ...input, sourceRequestId: source }, { confirm: true, idempotencyKey: 'payment-both-sources' }),
    { code: 'INVALID_INPUT' });
  await assert.rejects(f.call(operation, { ...input, payment: { ...input.payment, account: '00000000' } }, { confirm: true, idempotencyKey: 'payment-invalid-account' }),
    { code: 'OA_EXPENSE_PAYMENT_INPUT_INVALID' });
  assert.equal(f.calls.length, before);

  for (const [extra, code] of [
    [{ payment: input.payment, payments: allocations }, 'INVALID_INPUT'],
    [{ sourceRequestId: source, payments: allocations }, 'INVALID_INPUT'],
    [{ payments: [] }, 'INVALID_INPUT'],
    [{ payments: [...allocations, allocations[0]] }, 'INVALID_INPUT'],
    [{ payments: [allocations[0], allocations[0]] }, 'OA_EXPENSE_PAYMENT_INPUT_INVALID'],
    [{ payments: [{ ...allocations[0], amount: '0.00' }] }, 'OA_EXPENSE_PAYMENT_INPUT_INVALID'],
  ] as const) {
    await assert.rejects(f.call(operation, { targetRequestId, expectedRevision, ...extra }, { confirm: true }), { code });
  }
  assert.equal(f.calls.length, before);
  assert.equal(f.saves.length, 0);
  assert.equal(f.calls.some(call => call.route === historyPath || call.requestId === source), false);
});

test('a single travel payment write saves twenty allocations to the same draft and reconciles without an archive lookup', async t => {
  const f = await fixture(t);
  const before = structuredClone(f.rows.filter(row => row.dataIndex !== 2));
  const { targetRequestId, expectedRevision } = await f.input();
  const input = { targetRequestId, expectedRevision, payments: allocations };
  const execution = { confirm: true, idempotencyKey: 'travel-payment-allocations' };
  const saved = await f.call(operation, input, execution) as PaymentResult;
  assert.equal(saved.readback, 'live');
  assert.equal(saved.preservedFieldsMatched, true);
  assert.equal(saved.paymentAmountFilled, true);
  assert.equal(saved.formUrl, expectedFormUrl);
  assert.equal(saved.sourceRequestId, null);

  const paymentFields = [fields.payee, fields.bank, fields.account, fields.paymentAmount];
  const expected = allocations.flatMap(({ payee, bank, account, amount }, i) =>
    [payee, bank, account, amount].map((content, j) => ({ fieldId: paymentFields[j]!.fieldId, dataIndex: i + 2, content })));
  assert.deepEqual(f.saves, [expected]);
  assert.deepEqual(f.rows.filter(row => !paymentFields.some(field => field.fieldId === row.fieldId)), before);

  const observed = await f.call('operations.reconcile', { executionId: saved.execution!.executionId, ...input }) as PaymentResult;
  assert.equal(observed.readback, 'live');
  assert.equal(f.calls.some(call => call.route === historyPath || call.requestId === source), false);
  assert.equal(f.saves.length, 1);
  const state = await readFile(join(f.home, 'state', 'state.sqlite3'));
  for (const row of allocations) {
    assert.equal(JSON.stringify(observed).includes(row.account), false);
    assert.equal(state.includes(Buffer.from(row.account)), false);
  }
});

test('travel payment allocations are blocked before saving if amounts differ from the verified total', async t => {
  const f = await fixture(t);
  const write = async (idempotencyKey: string) => {
    const { targetRequestId, expectedRevision } = await f.input();
    return f.call(operation, { targetRequestId, expectedRevision, payments: allocations.slice(0, 2) },
      { confirm: true, idempotencyKey });
  };
  await assert.rejects(write('wrong-payment-total'), { code: 'OA_EXPENSE_PAYMENT_AMOUNT_CONFLICT' });

  f.rows.find(row => row.fieldId === fields.rowTotal.fieldId)!.content = '11.00';
  await assert.rejects(write('unverified-payment-total'), { code: 'OA_EXPENSE_PAYMENT_TOTAL_UNVERIFIED' });
  assert.equal(f.saves.length, 0);
});
