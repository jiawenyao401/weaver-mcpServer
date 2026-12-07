export interface ExpensePaymentAccount { payee: string; bank: string; account: string }
export interface ExpensePaymentAllocation extends ExpensePaymentAccount { amount: string }

const maxPayments = 20;
export const expensePaymentTextSchema = {
  type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' },
};
export const expensePaymentAmountSchema = {
  type: 'string', maxLength: 16, pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])',
};
export const paymentAllocationsSchema = {
  type: 'array', minItems: 1, maxItems: maxPayments, items: {
    type: 'object', additionalProperties: false, required: ['payee', 'bank', 'account', 'amount'],
    properties: {
      payee: expensePaymentTextSchema, bank: expensePaymentTextSchema, account: expensePaymentTextSchema, amount: expensePaymentAmountSchema,
    },
  },
};

function accountDigits(account: string): string { return account.replace(/[ -]/gu, ''); }

export function validExplicitPayment(payment: ExpensePaymentAccount): boolean {
  const fields = [payment.payee, payment.bank, payment.account];
  const digits = accountDigits(payment.account);
  return fields.every(value => value.trim() === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) &&
    Buffer.from(value, 'utf8').toString('utf8') === value) && /^[0-9]{8,34}$/u.test(digits) && /[1-9]/u.test(digits);
}

export function validPaymentAllocations(payments: readonly ExpensePaymentAllocation[]): boolean {
  const accounts = new Set<string>();
  return payments.every(payment => {
    const key = JSON.stringify([payment.payee, payment.bank, accountDigits(payment.account)]);
    if (!validExplicitPayment(payment) || payment.amount === '0.00' || accounts.has(key)) return false;
    accounts.add(key);
    return true;
  });
}

export function paymentAllocationTotal(payments: readonly ExpensePaymentAllocation[]): bigint {
  return payments.reduce((total, payment) => total + BigInt(payment.amount.replace('.', '')), 0n);
}

export function paymentAllocationIndexes(existing: Iterable<number | null>, count: number): number[] | null {
  const indexes = new Set<number>();
  for (const index of existing) {
    if (index === null || !Number.isSafeInteger(index) || index < 1) return null;
    indexes.add(index);
  }
  if (indexes.size > count || count < 1 || count > maxPayments) return null;
  const sorted = [...indexes].sort((a, b) => a - b);
  let next = sorted.at(-1) ?? 0;
  if (!Number.isSafeInteger(next + (count - sorted.length))) return null;
  while (sorted.length < count) sorted.push(++next);
  return sorted;
}
