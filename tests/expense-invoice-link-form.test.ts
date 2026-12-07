import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoiceLinkInputSchema, validateInvoiceLinkInput, validateInvoiceLinkMetadata, inspectInvoiceLinkTarget,
  type InvoiceLinkInput } from '../src/compat/oa-expense/expense-invoice-link-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { readExpenseTargetSnapshot } from '../src/compat/oa-expense/expense-amend-form.js';
import { receptionInvoiceFields } from '../src/compat/oa-expense/reception-expense-fields.js';
import type { FormFieldsResult } from '../src/providers/oa/form.js';

const actor = '9007199254740993123', requestId = '9007199254740993124', workflowId = '9007199254740993125';
const infoId = '9007199254740993126', oldInvoiceId = '9007199254740993127', bankCanary = 'PRIVATE_LINK_BANK_CANARY';
const target = { workflowId, formId: expenseFormId };
const byId = new Map(Object.values(fields).map(field => [field.fieldId, field]));
interface RawRow extends Record<string, unknown> { fieldId: string; content?: unknown; dataIndex?: number; dataOptions?: unknown[] }
function row(fieldId: string, content?: unknown, dataIndex?: number): RawRow {
  const definition = byId.get(fieldId), subFormId = definition?.subFormId ?? '-1';
  return { fieldId, ...(content === undefined ? {} : { content }), ...(dataIndex === undefined ? {} : { dataIndex }),
    id: fieldId + String(dataIndex ?? 0), rowId: dataIndex === undefined ? requestId : subFormId + String(dataIndex),
    formData: { id: requestId }, formField: { id: fieldId, subFormId } };
}
function invoiceRows(invoice: InvoiceLinkInput['invoices'][number], index: number): RawRow[] {
  return [
    { ...row(fields.invoice.fieldId, undefined, index), dataOptions: [{ optionId: invoice.infoId }] },
    row(fields.invoiceDate.fieldId, invoice.date, index),
    ...(invoice.claimedAmount === undefined ? [] : [row(fields.invoiceAmount.fieldId, invoice.claimedAmount, index)]),
    row(fields.buyer.fieldId, invoice.buyer, index), row(fields.description.fieldId, invoice.description, index),
  ];
}
function fixture(existing = true) {
  const dataDetails: RawRow[] = [row(fields.reason.fieldId, 'Original purpose'),
    { ...row(fields.attachments.fieldId), dataOptions: [{ optionId: 'source:invoice', content: 'Original PDF', optionObj: { keep: { version: 4 } } }] },
    row(fields.account.fieldId, bankCanary, 1), { ...row('9007199254740993198', 'Original opaque value'), opaque: { keep: [null, true, 'yes'] } },
  ];
  if (existing) dataDetails.push(...invoiceRows({ infoId: oldInvoiceId, number: '26317000000000000017', date: '2026-05-17', buyer: 'Original buyer',
    totalAmount: '2.00', claimedAmount: '2.00', description: 'Original allocation' }, 3));
  return { data: { workflowBaseInfo: { requestId, workflowId, userId: actor, canEdit: true, flowStatus: { code: '6', desc: '待提交' } },
    workflowRequestLogs: [] as { logType: string }[], formData: { id: requestId, formId: expenseFormId, module: 'workflow', dataDetails } } };
}
type Fixture = ReturnType<typeof fixture>;
function input(raw = fixture()): InvoiceLinkInput {
  return { mode: 'invoice-link', targetRequestId: requestId,
    expectedRevision: readExpenseTargetSnapshot(raw, requestId, actor, target).revision,
    invoices: [{ infoId, number: '26317000000000000018', date: '2026-05-18', buyer: 'Confirmed buyer', totalAmount: '10.00', claimedAmount: '8.00', description: 'Confirmed transport' }] };
}
function after(raw = fixture(), value = input(raw)): Fixture {
  const before = inspectInvoiceLinkTarget(raw, value, actor, target);
  const result = structuredClone(raw);
  value.invoices.forEach((invoice, i) => result.data.formData.dataDetails.push(...invoiceRows(invoice, before.invoiceIndices[i]!)));
  return result;
}
function metadata(): FormFieldsResult { return { formId: expenseFormId, fields: Object.values(fields).map(field => ({
  fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: false, deleted: false,
})) }; }
function failure(code?: string) { return (error: unknown) => {
  assert.equal((error as { retryable?: boolean }).retryable, false);
  if (code) assert.equal((error as { code?: string }).code, code);
  assert.ok(!JSON.stringify(error).includes(bankCanary)); assert.ok(!String(error).includes(bankCanary)); return true;
}; }

test('invoice-link input has a distinct discriminator and closed validated invoice facts', () => {
  assert.equal(invoiceLinkInputSchema.additionalProperties, false);
  const source = input(), actual = validateInvoiceLinkInput(source); assert.deepEqual(actual, source);
  actual.invoices[0]!.buyer = 'Changed clone'; assert.equal(source.invoices[0]!.buyer, 'Confirmed buyer');
  const base = input(), invalid: unknown[] = [
    { ...base, mode: 'incomplete' }, { ...base, targetRequestId: requestId + '\n' }, { ...base, expectedRevision: 'x'.repeat(64) },
    { ...base, invoices: [] }, { ...base, invoices: [...base.invoices, ...base.invoices] },
    { ...base, invoices: [{ ...base.invoices[0], infoId: 'file:one' }] },
    ...['0.00', '-1.00', '1.001', '1e1', '01.00'].map(claimedAmount => ({ ...base, invoices: [{ ...base.invoices[0], claimedAmount }] })),
    { ...base, invoices: [{ ...base.invoices[0], claimedAmount: '10.01' }] },
    { ...base, invoices: [{ ...base.invoices[0], number: '0'.repeat(20) }] },
    { ...base, invoices: [{ ...base.invoices[0], date: '2026-02-30' }] },
    { ...base, invoices: [{ ...base.invoices[0], date: '0001-01-01' }] },
    { ...base, invoices: [{ ...base.invoices[0], date: '0999-12-31' }] },
    { ...base, invoices: [{ ...base.invoices[0], buyer: '\ud800' }] },
    { ...base, invoices: [{ ...base.invoices[0], description: '😀'.repeat(51) }] },
    { ...base, invoices: [{ ...base.invoices[0], dataIndex: 1 }] },
    { ...base, invoices: [{ ...base.invoices[0], allocations: [] }] }, { ...base, userid: actor },
  ];
  for (const value of invalid) assert.throws(() => validateInvoiceLinkInput(value), failure('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID'));
});

test('invoice-link validation rejects accessors and non-JSON inputs without invoking getters', () => {
  let invoked = false; const value = input(); Object.defineProperty(value.invoices[0], 'buyer', { enumerable: true, get() { invoked = true; return bankCanary; } });
  assert.throws(() => validateInvoiceLinkInput(value), failure('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID')); assert.equal(invoked, false);
  assert.throws(() => validateInvoiceLinkInput({ ...input(), invoices: new Date() }), failure('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID'));
});

test('sparse patch appends only the five dedicated invoice fields after existing subform indices', () => {
  const result = inspectInvoiceLinkTarget(fixture(), input(), actor, target);
  assert.deepEqual(result.invoiceIndices, [4]); assert.equal(result.form.dataDetails.length, 5);
  assert.deepEqual(result.form.dataDetails[0], { fieldId: fields.invoice.fieldId, dataIndex: 4, dataOptions: [{ optionId: infoId }] });
  assert.equal(result.form.formId, expenseFormId); assert.equal(result.form.module, 'workflow');
  assert.ok(result.form.dataDetails.every(detail => detail.dataIndex === 4));
  assert.ok(!JSON.stringify(result.form).includes(bankCanary));
  assert.ok(!result.form.dataDetails.some(detail => detail.fieldId === fields.attachments.fieldId));
});

test('drafts without invoice rows start at one and can append several distinct invoices', () => {
  const raw = fixture(false), value = input(raw);value.invoices.push({ ...value.invoices[0]!, infoId: '9007199254740993128', number: '26317000000000000019' });
  const before = inspectInvoiceLinkTarget(raw, value, actor, target);assert.deepEqual(before.invoiceIndices, [1, 2]);
  assert.equal(before.preservedFingerprint, inspectInvoiceLinkTarget(after(raw, value), value, actor, target, { after: true }).preservedFingerprint);
});

test('exact post-readback reconstructs original complete preservation fingerprint', () => {
  const raw = fixture(), value = input(raw), before = inspectInvoiceLinkTarget(raw, value, actor, target);
  const read = after(raw, value), verified = inspectInvoiceLinkTarget(read, value, actor, target, { after: true });
  assert.equal(verified.preservedFingerprint, before.preservedFingerprint); assert.notEqual(verified.snapshot.revision, before.snapshot.revision);
  assert.deepEqual(verified.invoiceIndices, before.invoiceIndices);
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target), failure('OA_EXPENSE_INVOICE_LINK_REVISION_MISMATCH'));
});

test('expected revision and an already-linked invoice block fresh dispatch', () => {
  const raw = fixture(), wrong = input(raw); wrong.expectedRevision = 'a'.repeat(64);
  assert.throws(() => inspectInvoiceLinkTarget(raw, wrong, actor, target), failure('OA_EXPENSE_INVOICE_LINK_REVISION_MISMATCH'));
  const duplicate = input(raw); duplicate.invoices[0]!.infoId = oldInvoiceId;
  assert.throws(() => inspectInvoiceLinkTarget(raw, duplicate, actor, target), failure('OA_EXPENSE_INVOICE_ALREADY_LINKED'));
});

test('new invoice rows must be a contiguous ordered tail, never overwrite or interleave existing lines', () => {
  const raw = fixture(), value = input(raw), read = after(raw, value);
  for (const row of read.data.formData.dataDetails.filter(row => row.dataIndex === 4)) { row.dataIndex = 2; row.rowId = fields.invoice.subFormId + '2'; }
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  const missing = fixture(); assert.throws(() => inspectInvoiceLinkTarget(missing, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  const duplicate = after(raw, value); duplicate.data.formData.dataDetails.push(...invoiceRows(value.invoices[0]!, 5));
  assert.throws(() => inspectInvoiceLinkTarget(duplicate, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('all five invoice facts and no extra options must match the saved row', () => {
  for (const field of [fields.invoice, fields.invoiceDate, fields.invoiceAmount, fields.buyer, fields.description]) {
    const raw = fixture(), value = input(raw), read = after(raw, value), found = read.data.formData.dataDetails.find(row => row.fieldId === field.fieldId && row.dataIndex === 4)!;
    if (field === fields.invoice) found.dataOptions = [{ optionId: '9007199254740993199' }];else found.content = 'DIFFERENT';
    assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  }
  const raw = fixture(), value = input(raw), read = after(raw, value);
  read.data.formData.dataDetails.find(row => row.fieldId === fields.invoice.fieldId && row.dataIndex === 4)!.dataOptions!.push({ optionId: '9007199254740993199' });
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('only blank known related defaults may appear in the new invoice tail', () => {
  const raw = fixture(), value = input(raw), before = inspectInvoiceLinkTarget(raw, value, actor, target), read = after(raw, value);
  read.data.formData.dataDetails.push(row(fields.relatedFlow.fieldId, '', 4), row(fields.relatedAttachment.fieldId, null, 4));
  assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  for (const extra of [row(fields.relatedFlow.fieldId, 'Unexpected', 4), row('9007199254740993197', '', 4)]) {
    const changed = after(raw, value);if (extra.fieldId === '9007199254740993197') Object.assign(extra, { rowId: fields.invoice.subFormId + '4', formField: { id: extra.fieldId, subFormId: fields.invoice.subFormId } });
    changed.data.formData.dataDetails.push(extra);
    assert.throws(() => inspectInvoiceLinkTarget(changed, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  }
});

test('every original main, travel, payment, invoice, opaque and physical identity stays in the preservation proof', () => {
  const raw = fixture(), value = input(raw), before = inspectInvoiceLinkTarget(raw, value, actor, target);
  const changes = [
    (read: Fixture) => { read.data.formData.dataDetails.find(row => row.fieldId === fields.account.fieldId)!.content = 'OTHER_BANK'; },
    (read: Fixture) => { read.data.formData.dataDetails.find(row => row.fieldId === fields.attachments.fieldId)!.dataOptions = [{ optionId: 'source:invoice', optionObj: { keep: { version: 5 } } }]; },
    (read: Fixture) => { read.data.formData.dataDetails.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === 3)!.content = '3.00'; },
    (read: Fixture) => { read.data.formData.dataDetails.find(row => row.fieldId === fields.reason.fieldId)!.id = '9007199254740993199'; },
    (read: Fixture) => { read.data.formData.dataDetails.find(row => row.fieldId === '9007199254740993198')!.opaque = { keep: false }; },
    (read: Fixture) => { read.data.formData.dataDetails.splice(3, 1); },
  ];
  for (const change of changes) { const read = after(raw, value);change(read); assert.notEqual(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint); }
});

test('new invoice values allow only exact schema money/date equivalents and never add useful server data', () => {
  const raw = fixture(), value = input(raw), before = inspectInvoiceLinkTarget(raw, value, actor, target), read = after(raw, value);
  read.data.formData.dataDetails.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === 4)!.content = '8.000';
  read.data.formData.dataDetails.find(row => row.fieldId === fields.invoiceDate.fieldId && row.dataIndex === 4)!.content = '2026-05-18 00:00:00';
  assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  Object.assign(read.data.formData.dataDetails.find(row => row.fieldId === fields.buyer.fieldId && row.dataIndex === 4)!, { opaqueBusiness: { money: '1.00' } });
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('write metadata fixes all five IDs/types/groups and requires explicitly optional undeleted fields', () => {
  const original = metadata(), fingerprint = validateInvoiceLinkMetadata(original);assert.match(fingerprint, /^[a-f0-9]{64}$/);
  const reordered = metadata();reordered.fields.reverse();assert.equal(validateInvoiceLinkMetadata(reordered), fingerprint);
  const invalid = [metadata(), metadata(), metadata(), metadata(), metadata()];
  invalid[0]!.fields.find(field => field.fieldId === fields.invoice.fieldId)!.componentKey = 'FileComponent';
  invalid[1]!.fields.find(field => field.fieldId === fields.buyer.fieldId)!.subFormId = '-1';
  invalid[2]!.fields[0]!.required = true;invalid[3]!.fields[0]!.deleted = null;invalid[4]!.fields.pop();invalid[4]!.fields = invalid[4]!.fields.filter(field => field.fieldId !== fields.invoice.fieldId);
  for (const source of invalid) assert.throws(() => validateInvoiceLinkMetadata(source), failure('OA_EXPENSE_INVOICE_LINK_METADATA_INVALID'));
});

test('duplicate IDs or ticket numbers are rejected even when the rest of their facts differ', () => {
  for (const same of ['infoId', 'number'] as const) {
    const value = input(), invoice = value.invoices[0]!;
    value.invoices.push({ ...invoice, infoId: same === 'infoId' ? invoice.infoId : '9007199254740993190',
      number: same === 'number' ? invoice.number : '26317000000000000019', description: 'Other explicit description' });
    assert.throws(() => validateInvoiceLinkInput(value), failure('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID'));
  }
  const bad = input();bad.invoices[0]!.totalAmount = '0.00';
  assert.throws(() => validateInvoiceLinkInput(bad), failure('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID'));
});

test('new integer monetary forms are exact and nonzero extra precision never rounds into a match', () => {
  const raw = fixture(), value = input(raw), baseline = inspectInvoiceLinkTarget(raw, value, actor, target).preservedFingerprint;
  for (const content of ['8', '8.0', '8.0000', 8]) {
    const read = after(raw, value);read.data.formData.dataDetails.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === 4)!.content = content;
    assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, baseline);
  }
  for (const content of ['8.001', '8e0', '08.00', 8.001]) {
    const read = after(raw, value);read.data.formData.dataDetails.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === 4)!.content = content;
    assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  }
});

test('old invoice-group blank rows participate in append allocation and are never consumed as new rows', () => {
  const raw = fixture();raw.data.formData.dataDetails.push(row(fields.relatedFlow.fieldId, '', 7));const value = input(raw);
  const before = inspectInvoiceLinkTarget(raw, value, actor, target);assert.deepEqual(before.invoiceIndices, [8]);
  const read = after(raw, value);assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  read.data.formData.dataDetails = read.data.formData.dataDetails.filter(row => !(row.fieldId === fields.relatedFlow.fieldId && row.dataIndex === 7));
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('append indices and projected server default bounds are checked before any write', () => {
  const raw = fixture();raw.data.formData.dataDetails.push(row(fields.relatedFlow.fieldId, '', Number.MAX_SAFE_INTEGER));const value = input(raw);
  assert.throws(() => inspectInvoiceLinkTarget(raw, value, actor, target), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  const many = fixture(false);for (let i = 0; i < 990; i++) many.data.formData.dataDetails.push(row('90071992547409931' + String(1000 + i), 'Preserved'));
  assert.throws(() => inspectInvoiceLinkTarget(many, input(many), actor, target), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('draft provenance gates fresh writes and read-only observation keeps the same original ownership', () => {
  const raw = fixture(), value = input(raw), baseline = inspectInvoiceLinkTarget(raw, value, actor, target).preservedFingerprint;
  for (const mutate of [
    (read: Fixture) => { read.data.workflowBaseInfo.userId = '17'; },
    (read: Fixture) => { read.data.workflowBaseInfo.canEdit = false; },
    (read: Fixture) => { read.data.workflowBaseInfo.flowStatus.desc = '已提交'; },
    (read: Fixture) => { read.data.workflowRequestLogs.push({ logType: 'SUBMIT' }); },
  ]) { const changed = fixture();mutate(changed);assert.throws(() => inspectInvoiceLinkTarget(changed, value, actor, target), failure()); }
  const submitted = after(raw, value);submitted.data.workflowBaseInfo.canEdit = false;submitted.data.workflowBaseInfo.flowStatus.desc = '已提交';submitted.data.workflowRequestLogs.push({ logType: 'SUBMIT' });
  assert.equal(inspectInvoiceLinkTarget(submitted, value, actor, target, { after: true, requireEditable: false }).preservedFingerprint, baseline);
  submitted.data.workflowBaseInfo.userId = '17';assert.throws(() => inspectInvoiceLinkTarget(submitted, value, actor, target, { after: true }), failure());
});

const receptionTarget = { workflowId: '1253310704453410893', formId: '1253310704453410816' };
const receptionSubForm = '1258624704292749324';
const receptionInvoice = '1258626495377997824';
const receptionDate = '1258624704292749325';
const receptionClaim = '1258626495377997826';
const receptionBuyer = '1297920996585201667';
const receptionDescription = '1258624704292749327';
const receptionSubject = '1258624704292749326';
function receptionRow(fieldId: string, content?: unknown, dataIndex = 3): RawRow {
  return { ...row(fieldId, content, dataIndex), rowId: receptionSubForm + dataIndex,
    formField: { id: fieldId, subFormId: receptionSubForm } };
}
function receptionFixture(withFee = true) {
  const orig = fixture(false);
  orig.data.workflowBaseInfo.workflowId = receptionTarget.workflowId;
  const { formData } = orig.data;
  formData.dataDetails = [row('1253312392526553091')];
  formData.dataDetails[0]!.dataOptions = [{ optionId: '9007199254740993199', content: 'Supporting document' }];
  if (withFee) formData.dataDetails.push(receptionRow(receptionDescription, 'Confirmed expense'),
    receptionRow(receptionClaim, '8.000'),
    { ...receptionRow(receptionSubject), dataOptions: [{ optionId: '9007199254740993190' }] });
  return { data: { ...orig.data, formData: { ...formData, formId: receptionTarget.formId } } };
}
function receptionInput(raw = receptionFixture(), dataIndex: number | null = 3): InvoiceLinkInput {
  const base = input();
  return { ...base, expenseType: 'business-reception',
    expectedRevision: readExpenseTargetSnapshot(raw, requestId, actor, receptionTarget).revision,
    invoices: [{ ...base.invoices[0]!, description: 'Confirmed expense', ...(dataIndex === null ? {} : { dataIndex }) }] };
}

test('reception links an entity and new fact cells on the existing fee row and preserves other draft data', () => {
  const raw = receptionFixture(), value = receptionInput(raw);
  const plan = inspectInvoiceLinkTarget(raw, value, actor, receptionTarget);
  assert.deepEqual(plan.invoiceIndices, [3]);
  assert.deepEqual(plan.form.dataDetails, [
    { fieldId: receptionInvoice, dataIndex: 3, dataOptions: [{ optionId: infoId }] },
    { fieldId: receptionDate, dataIndex: 3, content: value.invoices[0]!.date },
    { fieldId: receptionBuyer, dataIndex: 3, content: value.invoices[0]!.buyer },
  ]);
  const readback = structuredClone(raw);
  readback.data.formData.dataDetails.push(...plan.form.dataDetails.map(detail =>
    ({ ...receptionRow(detail.fieldId, detail.content, detail.dataIndex), ...detail })));
  assert.equal(inspectInvoiceLinkTarget(readback, value, actor, receptionTarget, { after: true }).preservedFingerprint, plan.preservedFingerprint);
  readback.data.formData.dataDetails.find(r => r.fieldId === receptionSubject)!.dataOptions = [];
  assert.notEqual(inspectInvoiceLinkTarget(readback, value, actor, receptionTarget, { after: true }).preservedFingerprint, plan.preservedFingerprint);
  const savedInvoice = readback.data.formData.dataDetails.find(r => r.fieldId === receptionInvoice)!;
  savedInvoice.dataOptions = [{ optionId: oldInvoiceId }];
  assert.throws(() => inspectInvoiceLinkTarget(readback, value, actor, receptionTarget, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('reception refuses an absent row and conflicting fee facts before dispatch', () => {
  const raw = receptionFixture(), absent = receptionInput(raw, 1);
  assert.throws(() => inspectInvoiceLinkTarget(raw, absent, actor, receptionTarget), failure('OA_EXPENSE_INVOICE_LINK_ROW_CONFLICT'));
  for (const [id, value] of [[receptionBuyer, 'Different buyer'], [receptionDate, '2026-05-17'],
    [receptionDescription, 'Different purpose'], [receptionClaim, '7.00']] as const) {
    const changed = receptionFixture();
    changed.data.formData.dataDetails = changed.data.formData.dataDetails.filter(cell => cell.fieldId !== id);
    changed.data.formData.dataDetails.push(receptionRow(id, value));
    assert.throws(() => inspectInvoiceLinkTarget(changed, receptionInput(changed), actor, receptionTarget),
      failure('OA_EXPENSE_INVOICE_LINK_ROW_CONFLICT'));
  }
  const filled = receptionFixture();
  filled.data.formData.dataDetails.push({ ...receptionRow(receptionInvoice), dataOptions: [{ optionId: oldInvoiceId }] });
  assert.throws(() => inspectInvoiceLinkTarget(filled, receptionInput(filled), actor, receptionTarget), failure('OA_EXPENSE_INVOICE_LINK_ROW_CONFLICT'));
});

test('reception can append to an empty fee table while leaving the unconfirmed claim blank', () => {
  const raw = receptionFixture(false), value = receptionInput(raw, null);
  delete value.invoices[0]!.claimedAmount;
  const plan = inspectInvoiceLinkTarget(raw, value, actor, receptionTarget);
  assert.deepEqual(plan.invoiceIndices, [1]); assert.equal(plan.form.dataDetails.length, 4);
  const readback = structuredClone(raw);
  readback.data.formData.dataDetails.push(...plan.form.dataDetails.map(detail =>
    ({ ...receptionRow(detail.fieldId, detail.content, detail.dataIndex), ...detail })), receptionRow(receptionClaim, '0.00', 1));
  assert.equal(inspectInvoiceLinkTarget(readback, value, actor, receptionTarget, { after: true }).preservedFingerprint, plan.preservedFingerprint);
});

test('reception metadata permits mandatory invoice columns but pins their specialized control and subform', () => {
  const { defaults, ...columns } = receptionInvoiceFields;
  const value: FormFieldsResult = { formId: receptionTarget.formId, fields: [...Object.values(columns), ...defaults]
    .map(field => ({ ...field, required: field.fieldId === receptionInvoice, deleted: false })) };
  assert.match(validateInvoiceLinkMetadata(value, 'business-reception'), /^[0-9a-f]{64}$/);
  value.fields.find(field => field.fieldId === receptionInvoice)!.componentKey = 'FileComponent';
  assert.throws(() => validateInvoiceLinkMetadata(value, 'business-reception'), failure('OA_EXPENSE_INVOICE_LINK_METADATA_INVALID'));
});

test('unknown claimed amounts link known entity facts without writing a guessed invoice amount', () => {
  const raw = fixture(), value = input(raw);delete value.invoices[0]!.claimedAmount;
  const validated = validateInvoiceLinkInput(value);assert.equal(Object.hasOwn(validated.invoices[0]!, 'claimedAmount'), false);
  const before = inspectInvoiceLinkTarget(raw, value, actor, target);assert.equal(before.form.dataDetails.length, 4);
  assert.equal(before.form.dataDetails.some(detail => detail.fieldId === fields.invoiceAmount.fieldId), false);
  const read = after(raw, value);assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  for (const content of [null, '', ' ', '0', '0.00', '0.000', 0]) {
    const defaults = after(raw, value);defaults.data.formData.dataDetails.push(row(fields.invoiceAmount.fieldId, content, 4));
    assert.equal(inspectInvoiceLinkTarget(defaults, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  }
  for (const content of ['10.00', '0.01', '0.001', '-0.00', '0e0', false]) {
    const changed = after(raw, value);changed.data.formData.dataDetails.push(row(fields.invoiceAmount.fieldId, content, 4));
    assert.throws(() => inspectInvoiceLinkTarget(changed, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  }
});

test('confirmed and pending amounts remain separate across different new invoice rows', () => {
  const raw = fixture(false), value = input(raw);value.invoices.push({ ...value.invoices[0]!, infoId: '9007199254740993128', number: '26317000000000000019' });
  delete value.invoices[1]!.claimedAmount;
  const before = inspectInvoiceLinkTarget(raw, value, actor, target);assert.equal(before.form.dataDetails.length, 9);
  assert.deepEqual(before.form.dataDetails.filter(detail => detail.fieldId === fields.invoiceAmount.fieldId).map(detail => detail.dataIndex), [1]);
  const read = after(raw, value);read.data.formData.dataDetails.push(row(fields.invoiceAmount.fieldId, '0.00', 2));
  assert.equal(inspectInvoiceLinkTarget(read, value, actor, target, { after: true }).preservedFingerprint, before.preservedFingerprint);
  read.data.formData.dataDetails.find(detail => detail.fieldId === fields.invoiceAmount.fieldId && detail.dataIndex === 1)!.content = '0.00';
  assert.throws(() => inspectInvoiceLinkTarget(read, value, actor, target, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
});

test('home invoice links preserve face value and an explicit zero claim in distinct home fields', () => {
  const value = { ...input(), expenseType: 'home-travel' as const };
  value.invoices[0]!.claimedAmount = '0.00';
  assert.deepEqual(validateInvoiceLinkInput(value), value);
  const homeTarget = { workflowId: '1290510326722355255', formId: '1253331513746121491' };
  const raw = fixture(false);
  const home = { data: { ...raw.data, workflowBaseInfo: { ...raw.data.workflowBaseInfo, workflowId: homeTarget.workflowId },
    formData: { ...raw.data.formData, formId: homeTarget.formId, dataDetails: [{ fieldId: '1253331513746121567', content: 'Home trip' }] } } };
  value.expectedRevision = readExpenseTargetSnapshot(home, requestId, actor, homeTarget).revision;
  const before = inspectInvoiceLinkTarget(home, value, actor, homeTarget);
  const rows = before.form.dataDetails;
  assert.deepEqual(rows.find(item => item.fieldId === '1261538251147984899')?.dataOptions, [{ optionId: infoId }]);
  assert.equal(rows.find(item => item.fieldId === '1261538251147984901')?.content, '10.00');
  assert.equal(rows.find(item => item.fieldId === '1271869477153382401')?.content, '0.00');
  assert.equal(before.form.formId, homeTarget.formId);
  const read = structuredClone(home);
  const posted = rows.map(field => ({ ...field, subFormId: '1261538251147984898' }));
  const observed = { data: { ...read.data, formData: { ...read.data.formData, dataDetails: [...read.data.formData.dataDetails, ...posted] } } };
  assert.equal(inspectInvoiceLinkTarget(observed, value, actor, homeTarget, { after: true }).preservedFingerprint, before.preservedFingerprint);
  posted.find(field => field.fieldId === '1261538251147984901')!.content = '0.00';
  assert.throws(() => inspectInvoiceLinkTarget(observed, value, actor, homeTarget, { after: true }), failure('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH'));
  assert.throws(() => inspectInvoiceLinkTarget(fixture(), value, actor, target));
});
