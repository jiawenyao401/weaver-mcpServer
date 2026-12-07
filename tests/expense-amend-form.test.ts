import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expenseFieldMappings as fields, expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { validateAmendInput, inspectAmendTarget, readExpenseTargetSnapshot, type ExpenseAmendInput } from '../src/compat/oa-expense/expense-amend-form.js';
import { homeExpenseFieldMappings as homeFields, homeExpenseFormId } from '../src/compat/oa-expense/home-expense-form.js';
import { CliError } from '../src/runtime/errors.js';

const requestId = '9007199254740993123', operatorId = '9007199254740993124', workflowId = '9007199254740993125';
const childId = '9007199254740993130', subFormId = fields.traveler.subFormId;
const canary = 'SYNTHETIC_PRIVATE_UNTOUCHED_BANK';
const target = { workflowId, formId: expenseFormId };
test('home draft revision survives invoice display timing changes and rejects a different workflow', () => {
  const home = { workflowId: '1290510326722355255', formId: homeExpenseFormId };
  const option = { optionId: '973', optionObj: { costTimeInfo: '10 ms', buyer: 'Example' } };
  const raw = { data: { workflowBaseInfo: { requestId, userId: operatorId, workflowId: home.workflowId, canEdit: true, flowStatus: '草稿' },
    workflowRequestLogs: [], formData: { formId: home.formId, dataDetails: [{ fieldId: homeFields.invoice.fieldId,
      subFormId: homeFields.invoice.subFormId, dataIndex: 1, dataOptions: [option] }] } } };
  const read = () => readExpenseTargetSnapshot(raw, requestId, operatorId, home).revision;
  const initial = read();
  option.optionObj.costTimeInfo = '50 ms';
  assert.equal(read(), initial);
  option.optionObj.buyer = 'Changed';
  assert.notEqual(read(), initial);
  const conflicting = { data: { ...raw.data, workflowBaseInfo: { ...raw.data.workflowBaseInfo, flowStatus: { code: '3', desc: '草稿' } } } };
  assert.throws(() => readExpenseTargetSnapshot(conflicting, requestId, operatorId, home), { code: 'OA_EXPENSE_AMEND_TARGET_INVALID' });
  raw.data.workflowBaseInfo.workflowId = workflowId;
  assert.throws(() => readExpenseTargetSnapshot(raw, requestId, operatorId, { ...home, workflowId }), { code: 'OA_EXPENSE_AMEND_TARGET_INVALID' });
});
function input(): ExpenseAmendInput {
  return { targetRequestId: requestId, updates: { reason: { expected: 'Original reason', value: 'Confirmed reason' } } };
}
function main(fieldId: string, content?: unknown) {
  return { id: requestId, rowId: requestId, formData: { id: requestId }, formField: { id: fieldId, title: 'UI title' },
    ...(content === undefined ? {} : { content }), createTime: 'untrusted display date' };
}
function sub(fieldId: string, content?: unknown) {
  return { ...main(fieldId, content), id: childId, rowId: childId, dataIndex: '1', subForm: { id: subFormId },
    formField: { id: fieldId, subForm: { id: subFormId }, title: 'UI child title' } };
}
function fixture() {
  return { data: { workflowBaseInfo: { requestId, workflowId, userId: operatorId, canEdit: true,
    flowStatus: { code: '6', desc: '待提交' } }, workflowRequestLogs: [] as { logType: string }[],
  formData: { id: requestId, form: { id: expenseFormId }, module: 'workflow', updateTime: 'UI updated time', dataDetails: [
    main(fields.reason.fieldId, 'Original reason'), main(fields.destination.fieldId, 'Existing destination'),
    { ...main(fields.applicant.fieldId), dataOptions: [{ optionId: operatorId, content: 'Synthetic operator' }] },
    { ...main(fields.attachments.fieldId), dataOptions: [{ optionId: 'file:one', content: 'Synthetic PDF', type: 'File',
      optionObj: { file: { digest: 'a'.repeat(64), amountAllocation: '10.00' } } }] },
    main('9007199254740993140', canary), main('9007199254740993141'),
    sub(fields.traveler.fieldId), sub(fields.pending.fieldId, 'Pending facts stay pending'), sub('9007199254740993142'),
  ] } } };
}
type Fixture = ReturnType<typeof fixture>;
function find(raw: Fixture, id: string) { return raw.data.formData.dataDetails.find(row => row.formField.id === id)!; }
function changed(raw = fixture(), value = input()) {
  for (const [name, change] of Object.entries(value.updates)) {
    find(raw, fields[name as 'reason' | 'destination'].fieldId).content = change!.value;
  }
  return raw;
}
function inspect(raw = fixture(), value = input(), options?: { after?: boolean; requireEditable?: boolean }) {
  return inspectAmendTarget(raw, value, operatorId, target, options);
}
function failure(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError); assert.equal(error.code, code); assert.equal(error.retryable, false);
    assert.equal(JSON.stringify(error).includes(canary), false); assert.equal(error.message.includes(canary), false); return true;
  };
}

test('amendment input is closed, requires a real change and preserves exact expected text', () => {
  const source = input(); source.updates.reason!.expected = ' Old\ntext '; source.updates.reason!.value = ' Exact replacement ';
  const result = validateAmendInput(source);
  assert.deepEqual(result, source); result.updates.reason!.expected = 'changed clone';
  assert.equal(source.updates.reason!.expected, ' Old\ntext ');
  const invalid: unknown[] = [
    { ...input(), targetRequestId: requestId + '\n' }, { ...input(), updates: {} },
    { ...input(), updates: { reason: { expected: 'same', value: 'same' } } },
    { ...input(), updates: { reason: { expected: 'old', value: ' ' } } },
    { ...input(), updates: { reason: { expected: 'old', value: 'x\ny' } } },
    { ...input(), updates: { reason: { expected: 'old', value: '😀'.repeat(51) } } },
    { ...input(), updates: { reason: { expected: 'old', value: '\ud800' } } },
    { ...input(), updates: { reason: { expected: 'x'.repeat(4097), value: 'new' } } },
    { ...input(), updates: { amount: { expected: '0', value: '1' } } },
    { ...input(), userid: operatorId }, { ...input(), updates: { reason: { expected: 'old', value: 'new', force: true } } },
  ];
  for (const value of invalid) assert.throws(() => validateAmendInput(value), failure('OA_EXPENSE_AMEND_INPUT_INVALID'));
});

test('source-shaped aliases and repeated physical row IDs produce only the sparse authorized patch', () => {
  const value = input(); value.updates.destination = { expected: 'Existing destination', value: 'Confirmed destination' };
  const result = inspect(fixture(), value);
  assert.deepEqual(result.changedFields, ['reason', 'destination']);
  assert.deepEqual(result.patch, { formId: expenseFormId, module: 'workflow', dataDetails: [
    { fieldId: fields.reason.fieldId, content: 'Confirmed reason' },
    { fieldId: fields.destination.fieldId, content: 'Confirmed destination' },
  ] });
  assert.equal(result.beforeFingerprint, result.currentFingerprint);
  assert.match(result.beforeFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('after-readback reverses only authorized text to reconstruct the original full snapshot hash', () => {
  const before = inspect(), after = inspect(changed(), input(), { after: true, requireEditable: true });
  assert.equal(after.beforeFingerprint, before.beforeFingerprint); assert.notEqual(after.currentFingerprint, before.currentFingerprint);
  assert.throws(() => inspect(changed()), failure('OA_EXPENSE_AMEND_TEXT_MISMATCH'));
  assert.throws(() => inspect(fixture(), input(), { after: true }), failure('OA_EXPENSE_AMEND_TEXT_MISMATCH'));
});

test('untouched values, blank records and complete optionObj JSON participate in preservation proof', () => {
  const original = inspect().beforeFingerprint;
  const bankChanged = changed(); find(bankChanged, '9007199254740993140').content = 'SYNTHETIC_DIFFERENT_BANK';
  assert.notEqual(inspect(bankChanged, input(), { after: true }).beforeFingerprint, original);
  const missingBlank = changed(); missingBlank.data.formData.dataDetails.splice(5, 1);
  assert.notEqual(inspect(missingBlank, input(), { after: true }).beforeFingerprint, original);
  const optionChanged = changed();
  const attachment = find(optionChanged, fields.attachments.fieldId) as { dataOptions: { optionObj: { file: { amountAllocation: string } } }[] };
  attachment.dataOptions[0]!.optionObj.file.amountAllocation = '11.00';
  assert.notEqual(inspect(optionChanged, input(), { after: true }).beforeFingerprint, original);
  const extraChanged = changed(); Object.assign(find(extraChanged, fields.applicant.fieldId), { extension: { futureBusinessValue: 'unknown' } });
  assert.notEqual(inspect(extraChanged, input(), { after: true }).beforeFingerprint, original);
});

test('row order and UI timestamps or labels do not create a false business conflict', () => {
  const value = fixture(), original = inspect(value).beforeFingerprint;
  value.data.formData.dataDetails.reverse(); value.data.formData.updateTime = 'another display time';
  for (const row of value.data.formData.dataDetails) { row.formField.title = 'changed title'; row.createTime = 'new display time'; }
  assert.equal(inspect(value).beforeFingerprint, original);
});

test('unchanged physical identities are protected without falsely treating a rewritten edited text ID as a new field', () => {
  const before = inspect().beforeFingerprint, changedId = changed();
  find(changedId, fields.reason.fieldId).id = '9007199254740993199';
  assert.equal(inspect(changedId, input(), { after: true }).beforeFingerprint, before);
  const otherId = changed(); find(otherId, fields.attachments.fieldId).id = '9007199254740993199';
  assert.notEqual(inspect(otherId, input(), { after: true }).beforeFingerprint, before);
  const childIds = changed();
  for (const row of childIds.data.formData.dataDetails.filter(row => 'dataIndex' in row)) row.rowId = '9007199254740993199';
  assert.notEqual(inspect(childIds, input(), { after: true }).beforeFingerprint, before);
});

test('conflicting identities, duplicate fields and inconsistent physical child rows are rejected', () => {
  const invalid: unknown[] = [];
  const alias = fixture(); Object.assign(find(alias, fields.reason.fieldId), { fieldId: fields.destination.fieldId }); invalid.push(alias);
  const duplicate = fixture(); duplicate.data.formData.dataDetails.push(structuredClone(duplicate.data.formData.dataDetails[0]!)); invalid.push(duplicate);
  const inconsistentRow = fixture(); find(inconsistentRow, fields.traveler.fieldId).rowId = '9007199254740993199'; invalid.push(inconsistentRow);
  const badSubform = fixture(); Object.assign(find(badSubform, fields.traveler.fieldId), { subFormId: '9007199254740993198' }); invalid.push(badSubform);
  const absentSubform = fixture(); const child = find(absentSubform, fields.traveler.fieldId) as Record<string, unknown>;
  delete child.subForm; (child.formField as Record<string, unknown>).subForm = null; invalid.push(absentSubform);
  const parent = fixture(); find(parent, fields.reason.fieldId).formData.id = '9007199254740993197'; invalid.push(parent);
  for (const raw of invalid) assert.throws(() => inspectAmendTarget(raw, input(), operatorId, target), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
});

test('a fresh write requires the exact draft identity, owner and editable pending state', () => {
  const mutations = [
    (value: Fixture) => { value.data.workflowBaseInfo.requestId = '17'; },
    (value: Fixture) => { value.data.workflowBaseInfo.workflowId = '17'; },
    (value: Fixture) => { value.data.workflowBaseInfo.userId = '17'; },
    (value: Fixture) => { value.data.formData.form.id = '17'; },
    (value: Fixture) => { value.data.workflowBaseInfo.canEdit = false; },
    (value: Fixture) => { value.data.workflowBaseInfo.flowStatus.desc = '已提交'; },
    (value: Fixture) => { value.data.workflowRequestLogs.push({ logType: 'SUBMIT' }); },
  ];
  for (const mutate of mutations) {
    const raw = fixture(); mutate(raw);
    assert.throws(() => inspect(raw), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
  }
});

test('read-only reconciliation can observe the bound values after later submission but still rejects malformed provenance', () => {
  const original = inspect().beforeFingerprint, raw = changed();
  raw.data.workflowBaseInfo.canEdit = false; raw.data.workflowBaseInfo.flowStatus.desc = '已提交'; raw.data.workflowRequestLogs.push({ logType: 'SUBMIT' });
  assert.equal(inspect(raw, input(), { after: true, requireEditable: false }).beforeFingerprint, original);
  assert.throws(() => inspect(raw, input(), { after: true, requireEditable: true }), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
  const malformed = structuredClone(raw); malformed.data.workflowRequestLogs = [{} as { logType: string }];
  assert.throws(() => inspect(malformed, input(), { after: true, requireEditable: false }), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
});

test('unbounded, incomplete or unrepresentable field JSON is refused rather than dropped', () => {
  const hugeOptions = fixture(); Object.assign(find(hugeOptions, fields.attachments.fieldId), { dataOptions: Array.from({ length: 1001 }, () => ({ optionId: '17' })) });
  assert.throws(() => inspect(hugeOptions), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
  const unsupported = fixture(); Object.assign(find(unsupported, '9007199254740993140'), { content: new Date() });
  assert.throws(() => inspect(unsupported), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
  const unsafe = fixture(); Object.assign(find(unsafe, '9007199254740993140'), { content: Number.MAX_SAFE_INTEGER + 1 });
  assert.throws(() => inspect(unsafe), failure('OA_EXPENSE_AMEND_TARGET_INVALID'));
  const getter = fixture(); let invoked = false;
  Object.assign(find(getter, fields.attachments.fieldId), { dataOptions: [{ get privateValue() { invoked = true; return canary; } }] });
  assert.throws(() => inspect(getter), failure('OA_EXPENSE_AMEND_TARGET_INVALID')); assert.equal(invoked, false);
  const arrayGetter = fixture(), options: unknown[] = [];
  Object.defineProperty(options, '0', { enumerable: true, get() { invoked = true; return { optionId: '17' }; } });
  Object.assign(find(arrayGetter, fields.attachments.fieldId), { dataOptions: options });
  assert.throws(() => inspect(arrayGetter), failure('OA_EXPENSE_AMEND_TARGET_INVALID')); assert.equal(invoked, false);
  const rowGetter = fixture();
  Object.defineProperty(find(rowGetter, fields.reason.fieldId), 'unknown', { enumerable: true, get() { invoked = true; return canary; } });
  assert.throws(() => inspect(rowGetter), failure('OA_EXPENSE_AMEND_TARGET_INVALID')); assert.equal(invoked, false);
});
