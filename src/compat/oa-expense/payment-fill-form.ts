import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import type { ExpenseSnapshotRow, ExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteFieldMappings as fields } from './expense-complete-form.js';
import { expenseFormId } from './expense-form.js';
import { paymentAllocationIndexes, paymentAllocationTotal, type ExpensePaymentAccount, type ExpensePaymentAllocation } from './payment-allocation.js';

interface PaymentField { fieldId: string; dataIndex: number; content: string }
export interface ExpensePaymentFillInspection {
  beforeFingerprint: string;
  patch: { formId: string; module: 'workflow'; dataDetails: PaymentField[] };
  paymentAmountFilled: boolean;
}

const accountFields = ['payee', 'bank', 'account'] as const;
const paymentFields = [...accountFields, 'paymentAmount'] as const;
const paymentSubForm = fields.payee.subFormId;
const travelSubForm = fields.traveler.subFormId;

function error(code: string, message: string): never { throw new CliError(code, message, { exitCode: 6 }); }
function invalidTarget(): never { return error('OA_EXPENSE_PAYMENT_TARGET_INVALID', 'The draft payment rows are incompatible with the requested accounts.'); }
function readbackMismatch(): never { return error('OA_EXPENSE_PAYMENT_READBACK_MISMATCH', 'OA did not return the exact saved payment fields.'); }
function blank(value: unknown): boolean { return value === null || value === ''; }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }

/** Resolve the sole employee explicitly selected in the draft's travel rows. */
export function readExpensePaymentSubject(snapshot: ExpenseTargetSnapshot): string {
  const subjects = new Set<string>();
  for (const row of snapshot.rows) {
    if (row.fieldId !== fields.traveler.fieldId) continue;
    if (row.subFormId !== travelSubForm || row.dataIndex === null) invalidTarget();
    if (row.dataOptions.length === 0 && blank(row.content)) continue;
    const [option] = row.dataOptions;
    if (row.dataOptions.length !== 1 || !record(option) || !id(option.optionId) || (option.type != null && option.type !== 'user')) {
      return error('OA_EXPENSE_PAYMENT_SUBJECT_UNVERIFIED', 'The draft does not establish one exact reimbursement employee.');
    }
    subjects.add(option.optionId);
  }
  if (subjects.size !== 1) return error('OA_EXPENSE_PAYMENT_SUBJECT_UNVERIFIED', 'The draft does not establish one exact reimbursement employee.');
  return subjects.values().next().value!;
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 100 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value) && Buffer.from(value, 'utf8').toString('utf8') === value;
}

/** Parse only exact, nonnegative OA decimal values. Extra fractional zeros are harmless. */
function cents(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 64 || /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]+)?$/u.exec(value)?.[0] !== value) return null;
  const [whole, fraction = ''] = value.split('.');
  if (/[1-9]/u.test(fraction.slice(2))) return null;
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}

function money(row: ExpenseSnapshotRow | undefined): bigint | null {
  return row && row.dataOptions.length === 0 ? cents(row.content) : null;
}

function supportedTotal(snapshot: ExpenseTargetSnapshot): bigint | null {
  const mainTotal = snapshot.rows.find(row => row.fieldId === fields.totalAmount.fieldId);
  if (mainTotal && (mainTotal.subFormId !== '-1' || mainTotal.dataIndex !== null)) invalidTarget();
  const total = money(mainTotal);
  if (total === null || total <= 0n) return null;
  const travelIndexes = new Set<number>();
  const totals = new Map<number, ExpenseSnapshotRow>();
  for (const row of snapshot.rows) {
    if (row.fieldId === fields.rowTotal.fieldId && (row.subFormId !== travelSubForm || row.dataIndex === null)) invalidTarget();
    if (row.subFormId !== travelSubForm || row.dataIndex === null) continue;
    if (!blank(row.content) || row.dataOptions.length > 0) travelIndexes.add(row.dataIndex);
    if (row.fieldId === fields.rowTotal.fieldId) totals.set(row.dataIndex, row);
  }
  let sum = 0n;
  for (const index of travelIndexes) {
    const part = money(totals.get(index));
    if (part === null) return null;
    sum += part;
  }
  return travelIndexes.size > 0 && sum === total ? total : null;
}

/** Inspect and fill payment rows while preserving every field outside the requested account and amount cells. */
export function inspectExpensePaymentFill(snapshot: ExpenseTargetSnapshot, payment: ExpensePaymentAccount | ExpensePaymentAllocation[],
  options: { after?: boolean } = {}): ExpensePaymentFillInspection {
  if (snapshot.formId !== expenseFormId) invalidTarget();
  const allocations = Array.isArray(payment) ? payment : undefined;
  if (!Array.isArray(payment) && (!record(payment) || !accountFields.every(name => validText(payment[name])) ||
      !/^[0-9]{8,34}$/u.test(payment.account.replace(/[ -]/gu, '')))) {
    return error('OA_EXPENSE_PAYMENT_SOURCE_INVALID', 'The selected source does not provide one complete payment account.');
  }
  const accounts = Array.isArray(payment) ? payment : [payment];
  const indexes = paymentAllocationIndexes(snapshot.rows.filter(row => row.subFormId === paymentSubForm).map(row => row.dataIndex), accounts.length);
  if (!indexes) invalidTarget();
  const rows = new Map<string, ExpenseSnapshotRow>();
  for (const row of snapshot.rows) {
    if (!paymentFields.some(name => fields[name].fieldId === row.fieldId)) continue;
    if (row.subFormId !== paymentSubForm || row.dataIndex === null || row.dataOptions.length !== 0) invalidTarget();
    const key = `${row.fieldId}:${row.dataIndex}`;
    if (!indexes.includes(row.dataIndex) || rows.has(key)) invalidTarget();
    rows.set(key, row);
  }

  const total = supportedTotal(snapshot);
  if (allocations && (total === null || paymentAllocationTotal(allocations) !== total)) {
    if (options.after) readbackMismatch();
    if (total === null) return error('OA_EXPENSE_PAYMENT_TOTAL_UNVERIFIED', 'Read and close the draft reimbursement total before allocating payments.');
    return error('OA_EXPENSE_PAYMENT_AMOUNT_CONFLICT', 'Payment allocations must add up to the verified reimbursement total.');
  }

  const patch: PaymentField[] = [];
  const controlled = new Set<string>(accountFields.map(name => fields[name].fieldId));
  if (total !== null) controlled.add(fields.paymentAmount.fieldId);
  accounts.forEach((account, index) => {
    const dataIndex = indexes[index]!;
    for (const name of accountFields) {
      const { fieldId } = fields[name];
      const current = rows.get(`${fieldId}:${dataIndex}`)?.content ?? null;
      if (current === account[name]) continue;
      if (options.after) readbackMismatch();
      if (!blank(current)) return error('OA_EXPENSE_PAYMENT_ACCOUNT_CONFLICT', 'The draft already contains a different payment account field.');
      patch.push({ fieldId, dataIndex, content: account[name] });
    }
    if (total === null) return;
    const expectedAmount = allocations?.[index]?.amount ?? `${total / 100n}.${String(total % 100n).padStart(2, '0')}`;
    const { fieldId } = fields.paymentAmount;
    const current = rows.get(`${fieldId}:${dataIndex}`)?.content ?? null;
    const amount = cents(current);
    if (amount !== cents(expectedAmount)) {
      if (options.after) readbackMismatch();
      if (!blank(current) && amount !== 0n) return error('OA_EXPENSE_PAYMENT_AMOUNT_CONFLICT', 'The draft payment amount conflicts with the verified reimbursement total.');
      patch.push({ fieldId, dataIndex, content: expectedAmount });
    }
  });
  if (snapshot.rows.length + patch.filter(row => !rows.has(`${row.fieldId}:${row.dataIndex}`)).length > 1000) invalidTarget();
  // The controlled content and generated record IDs may change. Preserve any unrelated field,
  // physical ID and unexpected metadata exactly, even when sharing the same payment row.
  const preservedRows = snapshot.rows.filter(row => !controlled.has(row.fieldId));
  const controlledExtras = snapshot.rows.filter(row => controlled.has(row.fieldId) && Object.keys(row.extra).length > 0)
    .map(({ fieldId, dataIndex, extra }) => allocations ? { fieldId, dataIndex, extra } : { fieldId, extra });
  const { targetRequestId, operatorId, workflowId, formId, formDataId } = snapshot;
  const beforeFingerprint = hashWriteInput({ contract: 'travel-expense-payment-fill-v1', targetRequestId, operatorId, workflowId,
    formId, formDataId, ...(allocations ? { indexes } : { dataIndex: indexes[0] }), preservedRows, controlledExtras });
  return { beforeFingerprint, patch: { formId, module: 'workflow', dataDetails: patch }, paymentAmountFilled: total !== null };
}
