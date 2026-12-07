import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readExpenseTargetSnapshot } from '../src/compat/oa-expense/expense-amend-form.js';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { inspectExpensePaymentFill, readExpensePaymentSubject } from '../src/compat/oa-expense/payment-fill-form.js';

const requestId = '9007199254740993101', workflowId = '9007199254740993102', formDataId = '9007199254740993103';
const operatorId = '9007199254740993104', employeeId = '9007199254740993105', differentEmployeeId = '9007199254740993106';
const payment = { payee: '合成收款人', bank: '合成开户行', account: '0012 3456-7890' };

function row(name: keyof typeof fields, attributes: Record<string, unknown> = {}) {
  const { fieldId, subFormId } = fields[name];
  return { fieldId, subFormId, ...(subFormId === '-1' ? {} : { dataIndex: 1 }), ...attributes };
}

function snapshot(dataDetails: Record<string, unknown>[]) {
  return readExpenseTargetSnapshot({ data: {
    workflowBaseInfo: { requestId, workflowId, userId: operatorId, canEdit: true, flowStatus: { code: '6', desc: '待提交' } },
    workflowRequestLogs: [], formData: { id: formDataId, module: 'workflow', formId: expenseFormId, dataDetails },
  } }, requestId, operatorId, { workflowId, formId: expenseFormId });
}

const traveler = row('traveler', { dataOptions: [{ optionId: employeeId, type: 'user' }] });

test('the live travel rows establish one reimbursement subject independently of the applicant', () => {
  assert.equal(readExpensePaymentSubject(snapshot([
    row('applicant', { dataOptions: [{ optionId: operatorId }] }), traveler,
    row('traveler', { dataIndex: 2 }), row('traveler', { dataIndex: 3, dataOptions: [{ optionId: employeeId }] }),
  ])), employeeId);
  for (const rows of [
    [row('traveler')],
    [row('traveler', { content: '仅显示姓名' })],
    [row('traveler', { dataOptions: [{ optionId: employeeId }, { optionId: differentEmployeeId }] })],
    [traveler, row('traveler', { dataIndex: 2, dataOptions: [{ optionId: differentEmployeeId }] })],
  ]) {
    assert.throws(() => readExpensePaymentSubject(snapshot(rows)), { code: 'OA_EXPENSE_PAYMENT_SUBJECT_UNVERIFIED' });
  }
});

test('fill exactly one existing payment row and verify preservation through generated payment field IDs', () => {
  const travel = [traveler, row('traveler', { dataIndex: 2, dataOptions: [{ optionId: employeeId }] }),
    row('totalAmount', { content: '100.30' }), row('rowTotal', { content: '50.10' }), row('rowTotal', { dataIndex: 2, content: '50.20' }),
    row('reason', { content: '保留事由', id: '9007199254740993120' }),
    row('attachments', { dataOptions: [{ optionId: 'synthetic-file' }] }),
    row('invoice', { dataOptions: [{ optionId: '9007199254740993121' }] })];
  const stable = [...travel, row('bank', { dataIndex: 3, content: payment.bank }),
    row('account', { dataIndex: 3, content: '', marker: 'preserved' }), row('paymentAmount', { dataIndex: 3, content: '0.000' })];
  const prepared = inspectExpensePaymentFill(snapshot(stable), payment);
  assert.deepEqual(prepared.patch, { formId: expenseFormId, module: 'workflow', dataDetails: [
    { fieldId: fields.payee.fieldId, dataIndex: 3, content: payment.payee },
    { fieldId: fields.account.fieldId, dataIndex: 3, content: payment.account },
    { fieldId: fields.paymentAmount.fieldId, dataIndex: 3, content: '100.30' },
  ] });
  assert.equal(prepared.paymentAmountFilled, true);

  const observed = [...travel,
    row('payee', { dataIndex: 3, content: payment.payee, id: '9007199254740993131', rowId: '9007199254740993140' }),
    row('bank', { dataIndex: 3, content: payment.bank }),
    row('account', { dataIndex: 3, content: payment.account, marker: 'preserved', id: '9007199254740993132', rowId: '9007199254740993140' }),
    row('paymentAmount', { dataIndex: 3, content: '100.3000', id: '9007199254740993133', rowId: '9007199254740993140' })];
  const after = inspectExpensePaymentFill(snapshot(observed), payment, { after: true });
  assert.equal(after.beforeFingerprint, prepared.beforeFingerprint);
  assert.deepEqual(after.patch.dataDetails, []);
  assert.equal(after.paymentAmountFilled, true);

  const alteredOtherField = observed.map(item => item.fieldId === fields.reason.fieldId ? { ...item, content: '被修改' } : item);
  assert.notEqual(inspectExpensePaymentFill(snapshot(alteredOtherField), payment, { after: true }).beforeFingerprint, prepared.beforeFingerprint);
  const alteredMetadata = observed.map(item => item.fieldId === fields.account.fieldId ? { ...item, marker: '被修改' } : item);
  assert.notEqual(inspectExpensePaymentFill(snapshot(alteredMetadata), payment, { after: true }).beforeFingerprint, prepared.beforeFingerprint);
  assert.throws(() => inspectExpensePaymentFill(snapshot(observed.map(item => item.fieldId === fields.paymentAmount.fieldId
    ? { ...item, content: '100.31' } : item)), payment, { after: true }), { code: 'OA_EXPENSE_PAYMENT_READBACK_MISMATCH' });
});

test('a newly created row keeps amounts unchanged when any applicable live total is missing or inconsistent', () => {
  const travel = [traveler, row('totalAmount', { content: '50.00' }), row('rowTotal', { content: '49.99' }),
    row('traveler', { dataIndex: 2, dataOptions: [{ optionId: employeeId }] })];
  const prepared = inspectExpensePaymentFill(snapshot(travel), payment);
  assert.equal(prepared.paymentAmountFilled, false);
  assert.deepEqual(prepared.patch.dataDetails.map(({ fieldId, dataIndex }) => [fieldId, dataIndex]),
    [[fields.payee.fieldId, 1], [fields.bank.fieldId, 1], [fields.account.fieldId, 1]]);
  const observed = [...travel, row('payee', { content: payment.payee }), row('bank', { content: payment.bank }), row('account', { content: payment.account })];
  assert.equal(inspectExpensePaymentFill(snapshot(observed), payment, { after: true }).beforeFingerprint, prepared.beforeFingerprint);

  const withUnchangedAmount = [...travel, row('paymentAmount', { content: '19.99' })];
  const current = inspectExpensePaymentFill(snapshot(withUnchangedAmount), payment);
  assert.equal(current.paymentAmountFilled, false);
  assert.notEqual(inspectExpensePaymentFill(snapshot([...observed, row('paymentAmount', { content: '20.00' })]), payment,
    { after: true }).beforeFingerprint, current.beforeFingerprint);
});

test('payment allocation readback covers each row, sparse account details and untouched draft fields', () => {
  const allocations = [{ ...payment, amount: '14.22' },
    { payee: '另一收款方', bank: '另一开户行', account: '000088776655', amount: '15.78' }];
  const totals = [traveler, row('totalAmount', { content: '30.00' }), row('rowTotal', { content: '30.00' }),
    row('reason', { content: '保留用途' })];
  const firstBank = row('bank', { dataIndex: 3, content: payment.bank, marker: 'keep' });
  const before = inspectExpensePaymentFill(snapshot([...totals, firstBank]), allocations);
  assert.equal(before.patch.dataDetails.length, 7);
  assert.deepEqual(before.patch.dataDetails.filter(item => item.fieldId === fields.paymentAmount.fieldId),
    [{ fieldId: fields.paymentAmount.fieldId, dataIndex: 3, content: '14.22' }, { fieldId: fields.paymentAmount.fieldId, dataIndex: 4, content: '15.78' }]);
  const persisted = before.patch.dataDetails.map(item => ({ ...item, subFormId: fields.payee.subFormId }));
  const observed = [...totals, firstBank, ...persisted];
  const inspectObserved = (rows: Record<string, unknown>[]) => inspectExpensePaymentFill(snapshot(rows), allocations, { after: true });
  assert.equal(inspectObserved(observed).beforeFingerprint, before.beforeFingerprint);
  assert.throws(() => inspectObserved(observed.filter(item => item.dataIndex !== 4)), { code: 'OA_EXPENSE_PAYMENT_READBACK_MISMATCH' });
  assert.notEqual(inspectObserved(observed.map(item => item === firstBank ? { ...item, marker: 'changed' } : item)).beforeFingerprint,
    before.beforeFingerprint);
  assert.throws(() => inspectExpensePaymentFill(snapshot([...totals, firstBank, row('bank', { dataIndex: 4, content: '已有银行' })]), allocations),
    { code: 'OA_EXPENSE_PAYMENT_ACCOUNT_CONFLICT' });
  assert.throws(() => inspectExpensePaymentFill(snapshot([...totals, firstBank, row('bank', { dataIndex: 4 }), row('bank', { dataIndex: 5 })]), allocations),
    { code: 'OA_EXPENSE_PAYMENT_TARGET_INVALID' });
});

test('ambiguity, a different existing account, and positive amount conflict are rejected without echoing values', () => {
  assert.throws(() => inspectExpensePaymentFill(snapshot([traveler, row('bank'), row('account', { dataIndex: 2 })]), payment),
    { code: 'OA_EXPENSE_PAYMENT_TARGET_INVALID' });
  assert.throws(() => inspectExpensePaymentFill(snapshot([traveler, row('account', { content: 'private conflicting account' })]), payment),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'OA_EXPENSE_PAYMENT_ACCOUNT_CONFLICT');
      assert.ok(!error.message.includes('private conflicting account') && !error.message.includes(payment.account));
      return true;
    });
  const totals = [traveler, row('totalAmount', { content: '30.00' }), row('rowTotal', { content: '30.00' })];
  assert.throws(() => inspectExpensePaymentFill(snapshot([...totals, row('paymentAmount', { content: '29.00' })]), payment),
    { code: 'OA_EXPENSE_PAYMENT_AMOUNT_CONFLICT' });
  const full = [...totals, row('payee', { content: payment.payee }), row('bank', { content: payment.bank }),
    row('account', { content: payment.account }), row('paymentAmount', { content: '30.00' })];
  assert.deepEqual(inspectExpensePaymentFill(snapshot(full), payment).patch.dataDetails, []);
  assert.throws(() => inspectExpensePaymentFill(snapshot([traveler]), { ...payment, account: '0000****0000' }),
    { code: 'OA_EXPENSE_PAYMENT_SOURCE_INVALID' });
});
