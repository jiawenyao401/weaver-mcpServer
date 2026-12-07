import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CliError } from '../src/runtime/errors.js';
import { expensePendingFacts } from '../src/compat/oa-expense/expense-form.js';
import type { ExpenseSnapshotRow } from '../src/compat/oa-expense/expense-amend-form.js';
import { buildExpenseCompleteForm, calculateExpenseCompleteTotals, expenseCompleteFieldMappings as fields,
  validateExpenseCompleteInput, validateExpenseCompleteMetadata, verifyExpenseCompleteRows,
  type ExpenseCompleteForm, type ExpenseCompleteInput } from '../src/compat/oa-expense/expense-complete-form.js';

const actor = '9007199254740993123', traveler = '9007199254740993124';
const privateBank = 'PRIVATE_BANK_ACCOUNT_CANARY';
function input(): ExpenseCompleteInput {
  return { targetRequestId: '9007199254740993130', expectedRevision: 'a'.repeat(64), travelerId: traveler,
    departmentId: '9007199254740993140', subcompanyId: '9007199254740993141', applicationDate: '2026-05-21',
    reason: '已确认客户拜访', destination: '已确认目的地',
    payments: [{ payee: '合成收款人', bank: '合成银行', account: '000001234', amount: '0.12' },
      { payee: '合成收款人二', bank: '合成银行二', account: privateBank, amount: '0.25' }],
    days: [{ date: '2026-05-18', departureTime: '2026-05-18 10', arrivalTime: '2026-05-18 12',
      origin: { optionId: '1,2,3', content: '中国/合成省/合成市一' }, destination: { optionId: '1,2,4', content: '中国/合成省/合成市二' },
      transport: '已确认火车', documentCount: 1, transportationAmount: '0.10', lodgingAmount: '0.20',
      localTransportAmount: '0.00', otherAmount: '0.00', subsidy: { amount: '0.07', policyBasis: '该日按用户明确政策领取0.07元' },
      note: '该日交通住宿分摊与补贴均由明确事实提供' }],
    attachmentIds: ['file:invoice', 'file:support'],
    materialDecisions: [{ attachmentId: 'file:invoice', kind: 'invoice', decision: 'include', infoId: '9007199254740993150' },
      { attachmentId: 'file:support', kind: 'support', decision: 'support' }],
    invoices: [{ infoId: '9007199254740993150', number: '26317000000000000017', date: '2026-05-21', buyer: '合成购买方',
      totalAmount: '0.35', claimedAmount: '0.30', description: '明确纳入部分交通住宿费用', allocations: [
        { date: '2026-05-18', category: 'transportation', amount: '0.10' }, { date: '2026-05-18', category: 'lodging', amount: '0.20' },
      ] }],
  };
}
function rejects(action: () => unknown, code = 'OA_EXPENSE_COMPLETE_INPUT_INVALID') {
  assert.throws(action, error => {
    assert.ok(error instanceof CliError); assert.equal(error.code, code);
    assert.equal((error.message + JSON.stringify(error)).includes(privateBank), false); return true;
  });
}
function snapshot(form: ExpenseCompleteForm): ExpenseSnapshotRow[] {
  const byId = new Map(Object.values(fields).map(field => [field.fieldId, field]));
  return form.dataDetails.map(row => ({ fieldId: row.fieldId, subFormId: byId.get(row.fieldId)!.subFormId,
    dataIndex: row.dataIndex ?? null, rowId: '9007199254740993160', detailId: '9007199254740993160', formDataId: '9007199254740993130',
    content: row.content ?? null, dataOptions: structuredClone(row.dataOptions ?? []), extra: {} }));
}

test('complete domain preserves exact cents, explicit partial allocations and independent subform indices', () => {
  const value = input(); assert.deepEqual(validateExpenseCompleteInput(value), value);
  const totals = calculateExpenseCompleteTotals(value);
  assert.equal(totals.totalAmount, '0.37'); assert.equal(totals.paymentAmount, '0.37');
  assert.equal(totals.includedInvoiceAmount, '0.30'); assert.equal(totals.subsidyAmount, '0.07');
  const form = buildExpenseCompleteForm(value, { operatorId: actor });
  assert.equal(form.dataDetails.length, 37);
  const get = (name: keyof typeof fields, index?: number) => form.dataDetails.find(row => row.fieldId === fields[name].fieldId && row.dataIndex === index)!;
  assert.equal(get('applicant').dataOptions![0]!.optionId, actor); assert.equal(get('traveler', 1).dataOptions![0]!.optionId, traveler);
  assert.equal(get('account', 1).content, '000001234'); assert.equal(get('account', 2).content, privateBank);
  assert.equal(get('invoiceAmount', 1).content, '0.30'); assert.equal(get('invoice', 1).dataOptions![0]!.optionId, value.invoices[0]!.infoId);
  assert.equal(get('rowTotal', 1).content, '0.37'); assert.equal(get('dayCount', 1).content, '1');
  assert.ok(form.dataDetails.every(row => !('subFormId' in row)));
  for (const key of ['relatedRequest', 'projectName', 'budget', 'expenseBearer', 'legacyOrigin', 'legacyDestination', 'relatedFlow', 'relatedAttachment'] as const)
    assert.ok(form.dataDetails.every(row => row.fieldId !== fields[key].fieldId));
  verifyExpenseCompleteRows(snapshot(form), form);
});

test('missing facts, unsafe IDs, money precision, negative values and silent text truncation are rejected', () => {
  const cases: ((v: ExpenseCompleteInput) => void)[] = [
    v => { delete (v.days[0] as Partial<ExpenseCompleteInput['days'][number]>).otherAmount; },
    v => { v.days[0]!.subsidy.amount = '0.070'; }, v => { v.days[0]!.subsidy.amount = '-0.07'; },
    v => { (v.payments[0] as unknown as { account: number }).account = 1234; },
    v => { v.travelerId += '\n'; }, v => { v.payments[0]!.amount += '\n'; },
    v => { v.days[0]!.origin.optionId += '\n'; }, v => { v.attachmentIds[0] += '\n'; }, v => { v.expectedRevision = 'A'.repeat(64); },
    v => { v.reason = '😀'.repeat(51); }, v => { v.reason = '\ud800'; },
    v => { v.days[0]!.note = expensePendingFacts.join('；'); }, v => { v.days[0]!.note = expensePendingFacts.at(-1)!; },
    v => { (v as unknown as { userid: string }).userid = actor; },
  ];
  for (const mutate of cases) { const value = input(); mutate(value); rejects(() => validateExpenseCompleteInput(value)); }
});

test('day rows need real valid calendar/hour facts and one continuous chronological day per row', () => {
  for (const mutate of [
    (v: ExpenseCompleteInput) => { v.days[0]!.departureTime = '2026-05-18 24'; },
    (v: ExpenseCompleteInput) => { v.days[0]!.arrivalTime = '2026-05-18 12:30'; },
    (v: ExpenseCompleteInput) => { v.days[0]!.arrivalTime = '2026-05-19 00'; },
    (v: ExpenseCompleteInput) => { v.days[0]!.departureTime = '2026-05-18 13'; },
    (v: ExpenseCompleteInput) => { v.applicationDate = '2026-02-30'; },
    (v: ExpenseCompleteInput) => { v.invoices[0]!.date = '2026-02-30'; },
    (v: ExpenseCompleteInput) => { v.days.push(structuredClone(v.days[0]!)); },
    (v: ExpenseCompleteInput) => { v.days[0]!.origin.optionId = '1,2'; },
    (v: ExpenseCompleteInput) => { v.days[0]!.destination.content = '中国/省'; },
  ]) { const value = input(); mutate(value); rejects(() => validateExpenseCompleteInput(value)); }
});

test('payments, per-invoice claims and per-day classified amounts must all close without inference', () => {
  for (const mutate of [
    (v: ExpenseCompleteInput) => { v.payments[0]!.amount = '0.13'; },
    (v: ExpenseCompleteInput) => { v.invoices[0]!.claimedAmount = '0.31'; },
    (v: ExpenseCompleteInput) => { v.invoices[0]!.totalAmount = '0.29'; },
    (v: ExpenseCompleteInput) => { v.invoices[0]!.allocations[0]!.date = '2026-05-19'; },
    (v: ExpenseCompleteInput) => { v.invoices[0]!.allocations[0]!.amount = '0.11'; },
    (v: ExpenseCompleteInput) => { v.days[0]!.documentCount = 0; },
    (v: ExpenseCompleteInput) => { v.invoices.push(structuredClone(v.invoices[0]!)); },
    (v: ExpenseCompleteInput) => { v.invoices = []; },
  ]) { const value = input(); mutate(value); rejects(() => validateExpenseCompleteInput(value)); }
});

test('every ordinary attachment is classified and declared legacy invoice associations resolve', () => {
  const mutations: ((v: ExpenseCompleteInput) => void)[] = [
    v => { v.materialDecisions = []; }, v => { v.materialDecisions.push(structuredClone(v.materialDecisions[0]!)); },
    v => { v.materialDecisions[0]!.attachmentId = 'not-in-batch'; },
    v => { v.materialDecisions[0] = { attachmentId: 'file:invoice', kind: 'invoice', decision: 'include', infoId: '999' }; },
    v => { v.materialDecisions[0] = { attachmentId: 'file:invoice', kind: 'invoice', decision: 'exclude', reason: '' }; },
  ];
  for (const mutate of mutations) { const value = input(); mutate(value); rejects(() => validateExpenseCompleteInput(value)); }
  const subsidyOnly = input(); subsidyOnly.invoices = []; subsidyOnly.days[0]!.transportationAmount = '0.00'; subsidyOnly.days[0]!.lodgingAmount = '0.00';
  subsidyOnly.payments = [{ ...subsidyOnly.payments[0]!, amount: '0.07' }];
  subsidyOnly.materialDecisions[0] = { attachmentId: 'file:invoice', kind: 'invoice', decision: 'exclude', reason: '明确不申领该票费用，仅按已决政策领取补贴' };
  assert.equal(calculateExpenseCompleteTotals(subsidyOnly).totalAmount, '0.07');
});

test('dedicated invoice entities do not require duplicate originals in ordinary attachments', () => {
  const value = input(); value.attachmentIds = ['file:support'];
  value.materialDecisions = [{ attachmentId: 'file:support', kind: 'support', decision: 'support' }];
  assert.deepEqual(validateExpenseCompleteInput(value), value);
  value.attachmentIds = []; value.materialDecisions = [];
  assert.deepEqual(validateExpenseCompleteInput(value), value);
  const form = buildExpenseCompleteForm(value, { operatorId: actor });
  assert.ok(form.dataDetails.some(row => row.fieldId === fields.invoice.fieldId));
  assert.ok(!form.dataDetails.some(row => row.fieldId === fields.attachments.fieldId));
});

test('metadata follows all 41 mappings and production component spellings, not loose case aliases', () => {
  const metadata = JSON.parse(readFileSync(new URL('./fixtures/travel-expense-complete-metadata.json', import.meta.url), 'utf8'));
  const form = buildExpenseCompleteForm(input(), { operatorId: actor });
  assert.equal(Object.keys(fields).length, 41); assert.equal(fields.subcompany.componentKey, 'Subcompany'); assert.equal(fields.relatedRequest.componentKey, 'Workflow');
  assert.match(validateExpenseCompleteMetadata(metadata, form), /^[a-f0-9]{64}$/);
  for (const mutate of [
    (m: typeof metadata) => { m.fields.find((f: { fieldId: string }) => f.fieldId === fields.subcompany.fieldId)!.componentKey = 'SubCompany'; },
    (m: typeof metadata) => { m.fields.find((f: { fieldId: string }) => f.fieldId === fields.relatedRequest.fieldId)!.componentKey = 'Flow'; },
    (m: typeof metadata) => { m.fields[0].deleted = true; },
    (m: typeof metadata) => { m.fields.push({ fieldId: '9999', dataKey: 'new', componentKey: 'Text', subFormId: '-1', required: true, deleted: false }); },
  ]) { const value = structuredClone(metadata); mutate(value); rejects(() => validateExpenseCompleteMetadata(value, form), 'OA_EXPENSE_COMPLETE_METADATA_INVALID'); }
});

test('readback accepts exact known zero-tail formatting and OA option display enrichment but no rounding', () => {
  const form = buildExpenseCompleteForm(input(), { operatorId: actor }), rows = snapshot(form);
  const content = (id: string) => rows.find(row => row.fieldId === id)!;
  content(fields.transportationAmount.fieldId).content = '0.100000';
  content(fields.dayCount.fieldId).content = '1.000';
  content(fields.departureTime.fieldId).content = '2026-05-18 10:00:00';
  content(fields.applicationDate.fieldId).content = '2026-05-21 00:00:00';
  const applicant = content(fields.applicant.fieldId); applicant.dataOptions[0] = { ...applicant.dataOptions[0] as object, content: 'display only', optionObj: { id: actor } };
  verifyExpenseCompleteRows(rows, form);
  content(fields.transportationAmount.fieldId).content = '0.10001';
  rejects(() => verifyExpenseCompleteRows(rows, form), 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH');
});

test('readback rejects changed tax-inclusive claim, bank strings, duplicate or extra active subform rows and nonzero minutes', () => {
  for (const mutate of [
    (rows: ExpenseSnapshotRow[]) => { rows.find(r => r.fieldId === fields.invoiceAmount.fieldId)!.content = '0.35'; },
    (rows: ExpenseSnapshotRow[]) => { rows.find(r => r.fieldId === fields.account.fieldId && r.dataIndex === 1)!.content = '1234'; },
    (rows: ExpenseSnapshotRow[]) => { rows.push(structuredClone(rows[0]!)); },
    (rows: ExpenseSnapshotRow[]) => { const row = structuredClone(rows.find(r => r.fieldId === fields.paymentAmount.fieldId)!); row.dataIndex = 3; rows.push(row); },
    (rows: ExpenseSnapshotRow[]) => { rows.find(r => r.fieldId === fields.departureTime.fieldId)!.content = '2026-05-18 10:15'; },
    (rows: ExpenseSnapshotRow[]) => { rows.find(r => r.fieldId === fields.origin.fieldId)!.dataOptions[0] = { optionId: '1,2,999', content: '中国/合成省/合成市一' }; },
  ]) {
    const form = buildExpenseCompleteForm(input(), { operatorId: actor }), rows = snapshot(form); mutate(rows);
    rejects(() => verifyExpenseCompleteRows(rows, form), 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH');
  }
});
