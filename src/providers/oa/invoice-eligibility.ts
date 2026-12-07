import { CliError } from '../../runtime/errors.js';
import { makeInputIssues, type InputIssue } from '../../runtime/input-issues.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { hasOaInvoiceSyncBlankUsage, OaInvoiceReader, type OaInvoice } from './invoice.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaBudget, type OaClient, type OaInvocationContext } from './session.js';
import { isOaTenantKey } from './transport.js';
import type { AdmissionExpectedFacts } from './invoice-admission.js';

export interface ExpenseInvoiceGuardInput extends AdmissionExpectedFacts { infoId: string }
export interface ExpenseInvoiceGuardItem { infoId: string; number: string; usage: 'unused'; authenticityVerified: boolean }
export interface ExpenseInvoiceGuardResult { invoices: readonly ExpenseInvoiceGuardItem[]; allAuthentic: boolean; fingerprint: string; scope: 'operator-visible' }
interface GuardClient { request: OaClient['request']; budget: OaBudget; profile: { connection: { tenantKey: string } } }
type UsageFailure = { issue: InputIssue } | { code: string; message: string };
const usageAmountFields = ['treim', 'zreim', 'reimingMoney', 'reimedMoney'] as const;
const moneyPattern = /^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/u;
export const invoiceMatchInputSchema = {
  type: 'object', additionalProperties: false, required: ['number', 'date', 'buyer', 'totalAmount'],
  properties: {
    number: { type: 'string', minLength: 20, maxLength: 20, pattern: '^[0-9]{20}$', not: { const: '00000000000000000000' } },
    date: { type: 'string', pattern: '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}(?![\\s\\S])' },
    buyer: { type: 'string', minLength: 1, maxLength: 256 },
    totalAmount: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])', not: { const: '0.00' } },
  },
};
const matchScope = { const: 'operator-visible' };
export const invoiceMatchOutputSchema = { oneOf: [
  { type: 'object', additionalProperties: false, required: ['status', 'infoId', 'scope'],
    properties: { status: { const: 'absent' }, infoId: { type: 'null' }, scope: matchScope } },
  { type: 'object', additionalProperties: false, required: ['status', 'infoId', 'scope'],
    properties: { status: { const: 'matched' }, infoId: { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' }, scope: matchScope } },
] };
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function zero(value: unknown): boolean { return value === 0 || value === '0'; }
function fail(code: string, message: string, exitCode = 6): never { throw new CliError(code, message, { exitCode }); }
function invalid(): never { fail('OA_EXPENSE_INVOICE_GUARD_INPUT_INVALID', 'Provide bounded, unique invoice IDs and complete source-bound invoice facts.', 2); }
function protocol(): never { fail('OA_EXPENSE_INVOICE_GUARD_RESPONSE_INVALID', 'OA did not return one supported confirmed invoice record.'); }
function mismatch(): never { fail('OA_EXPENSE_INVOICE_FACT_MISMATCH', 'The visible OA invoice does not match the facts bound to this expense.'); }
function calendar(value: string): boolean {
  if (/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u.exec(value)?.[0] !== value) return false;
  const date = new Date(value + 'T00:00:00.000Z'); return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function normalizeFacts(invoice: AdmissionExpectedFacts): Readonly<AdmissionExpectedFacts> {
  if (!object(invoice) || typeof invoice.number !== 'string' || /^[0-9]{20}$/u.exec(invoice.number)?.[0] !== invoice.number || !/[1-9]/u.test(invoice.number) ||
      typeof invoice.date !== 'string' || !calendar(invoice.date) || typeof invoice.buyer !== 'string' || !invoice.buyer.trim() || invoice.buyer.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(invoice.buyer) || Buffer.from(invoice.buyer).toString('utf8') !== invoice.buyer ||
      typeof invoice.totalAmount !== 'string' || moneyPattern.exec(invoice.totalAmount)?.[0] !== invoice.totalAmount || BigInt(invoice.totalAmount.replace('.', '')) <= 0n) invalid();
  return Object.freeze({ number: invoice.number, date: invoice.date, buyer: invoice.buyer.normalize('NFC').trim(), totalAmount: invoice.totalAmount });
}
export function validateExpenseInvoiceGuardInputs(value: readonly ExpenseInvoiceGuardInput[]): readonly Readonly<ExpenseInvoiceGuardInput>[] {
  if (!Array.isArray(value) || value.length > 100) invalid();
  const ids = new Set<string>(), numbers = new Set<string>();
  return Object.freeze(value.map(invoice => {
    const facts = normalizeFacts(invoice);
    if (!id(invoice.infoId) || ids.has(invoice.infoId) || numbers.has(facts.number)) invalid();
    ids.add(invoice.infoId); numbers.add(invoice.number);
    return Object.freeze({ infoId: invoice.infoId, ...facts });
  }));
}
function decimal(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 128 || /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]+)?$/u.exec(value)?.[0] !== value) return null;
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 2 && /[1-9]/u.test(fraction.slice(2))) return null;
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}
function compareAmount(actual: unknown, expected: string): void { if (decimal(actual) !== BigInt(expected.replace('.', ''))) mismatch(); }
function usageIssue(path: string, value: unknown): UsageFailure {
  return value === undefined
    ? { issue: { path, code: 'MISSING_FIELD', expected: 'required-field' } }
    : { issue: { path, code: 'INVALID_VALUE', expected: 'schema-defined-value' } };
}
function usedAmount(value: unknown, name: typeof usageAmountFields[number], optional = false): UsageFailure | undefined {
  if (optional && (value === null || value === undefined)) return;
  const amount = decimal(value);
  if (amount === null) return usageIssue(`/comm_info/price/${name}`, value);
  if (amount > 0n) return { code: 'OA_EXPENSE_INVOICE_IN_USE', message: 'The invoice has a positive reimbursing or reimbursed amount and cannot be reused.' };
}
function state(value: unknown): UsageFailure | undefined {
  if (zero(value)) return;
  if (value === '1' || value === 1) return { code: 'OA_EXPENSE_INVOICE_IN_USE', message: 'The invoice is currently occupied by a reimbursement.' };
  if (value === '2' || value === 2) return { code: 'OA_EXPENSE_INVOICE_REIMBURSED', message: 'The invoice has already been reimbursed.' };
  return usageIssue('/comm_info/pro/sreim', value);
}
function deletion(value: unknown): UsageFailure | undefined {
  if (value === undefined) return usageIssue('/modify_info', value);
  if (!object(value)) return { issue: { path: '/modify_info', code: 'INVALID_TYPE', expected: 'object' } };
  if (!Object.hasOwn(value, 'del')) return usageIssue('/modify_info/del', undefined);
  if (!zero(value.del)) return { code: 'OA_EXPENSE_INVOICE_DELETED', message: 'The invoice is deleted or has an unsupported deletion state.' };
}
function assertUsage(checks: readonly (UsageFailure | undefined)[]): void {
  const first = checks.find(check => check !== undefined);
  if (!first) return;
  if ('code' in first) fail(first.code, first.message);
  throw new CliError('OA_EXPENSE_INVOICE_USAGE_UNKNOWN', 'OA did not explicitly establish that this visible invoice is unused and not deleted.', {
    exitCode: 6, details: makeInputIssues(checks.flatMap(check => check && 'issue' in check ? [check.issue] : [])),
  });
}
function projected(item: OaInvoice, facts: ExpenseInvoiceGuardInput): void {
  if (item.id !== facts.infoId || item.number !== facts.number) mismatch();
  if (item.date !== null && item.date !== facts.date) mismatch();
  if (item.totalAmount !== null) compareAmount(item.totalAmount, facts.totalAmount);
  const usage = item.reimbursement;
  assertUsage([usage.sreim !== null ? state(usage.sreim) : undefined,
    ...usageAmountFields.map(name => usedAmount(usage[name], name, true))]);
}
function payload(value: unknown): Record<string, unknown> {
  if (!object(value) || !object(value.message) || !zero(value.message.errcode) || !object(value.data) ||
    (Object.hasOwn(value, 'errcode') && !zero(value.errcode))) protocol();
  const data = value.data;
  if (data.res_base !== undefined && data.res_base !== null && (!object(data.res_base) || !zero(data.res_base.ret))) protocol();
  if (data.fail !== undefined && data.fail !== false) protocol();
  if (!Array.isArray(data.infos) || data.infos.length !== 1 || !object(data.infos[0])) protocol();
  const row = data.infos[0];
  if (!object(row.ret) || !zero(row.ret.ret) || !object(row.info)) protocol();
  return row.info;
}
function verified(value: unknown): boolean { return value === true || value === 1 || value === '1' || value === 'true'; }

/** Exact visible identity, complete facts and independently corroborated unused state. No verification write. */
export class OaExpenseInvoiceGuard {
  constructor(private readonly options: { client: GuardClient; operator: VerifiedOaOperator }) {
    if (!isOaTenantKey(options.client.profile.connection.tenantKey)) invalid();
  }
  #reader(): OaInvoiceReader {
    const { client, operator } = this.options;
    return new OaInvoiceReader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey });
  }
  #active(): string {
    this.options.client.budget.check(); const actor = this.options.operator.query().userid;
    if (actor !== this.options.operator.operatorId || !id(actor)) invalid(); return actor;
  }
  async #checkItem(item: OaInvoice, invoice: ExpenseInvoiceGuardInput, requireAuthenticity: boolean): Promise<ExpenseInvoiceGuardItem> {
    projected(item, invoice);
    const actor = this.#active();
    const response = await this.options.client.request({ method: 'POST', path: '/api/inc/biz/v1/get', query: { userid: actor },
      json: { ids: [invoice.infoId], userid: actor }, tenantKey: this.options.client.profile.connection.tenantKey },
    { signal: this.options.client.budget.signal, preserveNumbers: true });
    this.#active();
    const info = payload(response);
    if (info.id !== invoice.infoId || (info.fid != null && info.fid !== invoice.infoId) || info.number !== invoice.number ||
      !object(info.comm_info) || !object(info.comm_info.pro) || !object(info.comm_info.price) || !object(info.comm_info.buyer)) mismatch();
    const { pro, price, buyer } = info.comm_info;
    if (pro.date !== invoice.date || typeof buyer.company !== 'string' || buyer.company.normalize('NFC').trim() !== invoice.buyer) mismatch();
    compareAmount(price.total, invoice.totalAmount);
    // OA may send two empty amount strings for unused invoices. Both reads must corroborate the pair.
    const corroboratedBlank = price.treim === '' && price.zreim === '' && hasOaInvoiceSyncBlankUsage(item);
    assertUsage([state(pro.sreim), corroboratedBlank ? undefined : usedAmount(price.treim, 'treim'),
      corroboratedBlank ? undefined : usedAmount(price.zreim, 'zreim'),
      Object.hasOwn(price, 'reimingMoney') ? usedAmount(price.reimingMoney, 'reimingMoney') : undefined,
      Object.hasOwn(price, 'reimedMoney') ? usedAmount(price.reimedMoney, 'reimedMoney') : undefined,
      deletion(info.modify_info)]);
    const authenticityVerified = verified(pro.valid);
    if (requireAuthenticity && !authenticityVerified) fail('OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED', 'OA did not explicitly establish invoice authenticity for this operation.');
    return Object.freeze({ infoId: invoice.infoId, number: invoice.number, usage: 'unused', authenticityVerified });
  }
  async match(value: AdmissionExpectedFacts): Promise<string | null> {
    const facts = normalizeFacts(value);
    this.#active();
    const visible = await this.#reader().query({ number: facts.number });
    if (!visible.coverage.complete) fail('OA_EXPENSE_INVOICE_VISIBILITY_INCOMPLETE', 'The invoice-visible query did not reach complete coverage.');
    if (visible.items.length === 0) return null;
    if (visible.items.length !== 1) fail('OA_EXPENSE_INVOICE_NOT_UNIQUE', 'The invoice is not the unique exact matching entity in this operator-visible pool.');
    const item = visible.items[0]!;
    return (await this.#checkItem(item, { ...facts, infoId: item.id }, false)).infoId;
  }
  async check(value: readonly ExpenseInvoiceGuardInput[], options: { requireAuthenticity?: boolean } = {}): Promise<ExpenseInvoiceGuardResult> {
    const facts = validateExpenseInvoiceGuardInputs(value);
    if (!object(options) || Object.keys(options).some(key => key !== 'requireAuthenticity') ||
      (options.requireAuthenticity !== undefined && typeof options.requireAuthenticity !== 'boolean')) invalid();
    const requireAuthenticity = options.requireAuthenticity ?? true;
    const reader = this.#reader();
    const result: ExpenseInvoiceGuardItem[] = [];
    for (const invoice of facts) {
      this.#active();
      const visible = await reader.query({ number: invoice.number });
      if (!visible.coverage.complete) fail('OA_EXPENSE_INVOICE_VISIBILITY_INCOMPLETE', 'The invoice-visible query did not reach complete coverage.');
      if (visible.items.length !== 1 || visible.items[0]?.id !== invoice.infoId) fail('OA_EXPENSE_INVOICE_NOT_UNIQUE', 'The invoice is not the unique exact matching entity in this operator-visible pool.');
      result.push(await this.#checkItem(visible.items[0], invoice, requireAuthenticity));
    }
    this.#active();
    const invoices = Object.freeze(result);
    return Object.freeze({ invoices, allAuthentic: invoices.every(row => row.authenticityVerified), scope: 'operator-visible',
      fingerprint: hashWriteInput({ contract: 'expense-invoice-live-unused-v1', facts, invoices }) });
  }
}

export async function runOaInvoiceMatch(input: AdmissionExpectedFacts, context: OaInvocationContext) {
  const facts = normalizeFacts(input);
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const infoId = await new OaExpenseInvoiceGuard({ client, operator }).match(facts);
    return infoId === null
      ? { status: 'absent', infoId, scope: 'operator-visible' } as const
      : { status: 'matched', infoId, scope: 'operator-visible' } as const;
  }, { requireOperator: true });
}
