import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaBudget, type OaClient, type OaInvocationContext } from './session.js';
import { isOaTenantKey } from './transport.js';

export interface InvoiceQueryInput { number: string; pageSize?: number; maxPages?: number }
export interface InvoiceInspectInput { infoId: string }
export interface OaInvoice {
  id: string; number: string; code: string | null; date: string | null; totalAmount: string | null;
  reimbursement: { sreim: string | null; treim: string | null; zreim: string | null; reimingMoney: string | null; reimedMoney: string | null };
}
export interface InvoiceQueryResult {
  number: string; items: OaInvoice[];
  coverage: { pagesRead: number; recordsRead: number; total: number; complete: boolean; nextStart: number | null;
    scope: 'operator-visible'; allReimbursementStates: true };
  eligibility: 'unknown';
}
export interface InvoiceInspectResult { item: OaInvoice; eligibility: 'unknown' }

const syncBlankUsage = new WeakSet<OaInvoice>();
/** A private pool observation. Public invoice output still treats blank amounts as unavailable. */
export function hasOaInvoiceSyncBlankUsage(invoice: OaInvoice): boolean {
  return syncBlankUsage.has(invoice);
}

const numberSchema = { type: 'string', minLength: 20, maxLength: 20, pattern: '^[0-9]{20}$', not: { const: '00000000000000000000' } };
const idSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*$' };
const nullableText = { type: ['string', 'null'], maxLength: 128 };
const itemSchema = { type: 'object', additionalProperties: false,
  required: ['id', 'number', 'code', 'date', 'totalAmount', 'reimbursement'], properties: {
    id: idSchema, number: { type: 'string', minLength: 1, maxLength: 128 }, code: nullableText, date: nullableText, totalAmount: nullableText,
    reimbursement: { type: 'object', additionalProperties: false, required: ['sreim', 'treim', 'zreim', 'reimingMoney', 'reimedMoney'],
      properties: { sreim: nullableText, treim: nullableText, zreim: nullableText, reimingMoney: nullableText, reimedMoney: nullableText } },
  } };
export const invoiceQueryInputSchema = { type: 'object', additionalProperties: false, required: ['number'], properties: {
  number: numberSchema, pageSize: { type: 'integer', minimum: 1, maximum: 100 }, maxPages: { type: 'integer', minimum: 1, maximum: 10 },
} };
export const invoiceInspectInputSchema = { type: 'object', additionalProperties: false, required: ['infoId'], properties: { infoId: idSchema } };
export const invoiceQueryOutputSchema = { type: 'object', additionalProperties: false, required: ['number', 'items', 'coverage', 'eligibility'], properties: {
  number: numberSchema, items: { type: 'array', maxItems: 1000, items: itemSchema }, eligibility: { const: 'unknown' },
  coverage: { type: 'object', additionalProperties: false,
    required: ['pagesRead', 'recordsRead', 'total', 'complete', 'nextStart', 'scope', 'allReimbursementStates'], properties: {
      pagesRead: { type: 'integer', minimum: 1, maximum: 10 }, recordsRead: { type: 'integer', minimum: 0, maximum: 1000 },
      total: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, complete: { type: 'boolean' },
      nextStart: { type: ['integer', 'null'], minimum: 0, maximum: 1000 }, scope: { const: 'operator-visible' }, allReimbursementStates: { const: true },
    } },
} };
export const invoiceInspectOutputSchema = { type: 'object', additionalProperties: false, required: ['item', 'eligibility'],
  properties: { item: itemSchema, eligibility: { const: 'unknown' } } };

function inputInvalid(): never { throw new CliError('OA_INVOICE_INPUT_INVALID', 'Provide the supported exact invoice number or canonical invoice entity ID and bounded pagination.', { exitCode: 2 }); }
function invalid(): never { throw new CliError('OA_INVOICE_RESPONSE_INVALID', 'OA returned unsupported or inconsistent invoice data.', { exitCode: 6 }); }
function incomplete(): never { throw new CliError('OA_INVOICE_PAGINATION_INCONSISTENT', 'OA invoice search coverage changed or could not be verified.', { exitCode: 6 }); }
function rejected(): never { throw new CliError('OA_INVOICE_BUSINESS_ERROR', 'OA rejected an invoice result.', { exitCode: 6 }); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isId(value: unknown): value is string { return typeof value === 'string' && value.length <= 128 && /^[1-9][0-9]*$/u.exec(value)?.[0] === value; }
function integer(value: unknown, min: number, max: number): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max; }
function queryInput(value: InvoiceQueryInput): Required<InvoiceQueryInput> {
  if (!object(value) || Object.keys(value).some(key => !['number', 'pageSize', 'maxPages'].includes(key)) ||
    typeof value.number !== 'string' || !/^[0-9]{20}$/u.test(value.number) || value.number.length !== 20 || !/[1-9]/u.test(value.number)) inputInvalid();
  const pageSize = value.pageSize ?? 100, maxPages = value.maxPages ?? 10;
  if (!integer(pageSize, 1, 100) || !integer(maxPages, 1, 10)) inputInvalid();
  return { number: value.number, pageSize, maxPages };
}
function inspectInput(value: InvoiceInspectInput): string {
  if (!object(value) || Object.keys(value).length !== 1 || !isId(value.infoId)) inputInvalid();
  return value.infoId;
}
function zero(value: unknown): boolean { return value === '0' || value === 0; }
function receipt(value: unknown): void {
  if (!object(value) || !Object.hasOwn(value, 'ret')) invalid();
  if (!zero(value.ret)) rejected();
}
function payload(value: unknown): Record<string, unknown> {
  if (!object(value) || !object(value.message) || !zero(value.message.errcode) || !object(value.data)) invalid();
  if (Object.hasOwn(value, 'errcode') && !zero(value.errcode)) invalid();
  const data = value.data;
  if (data.res_base !== undefined && data.res_base !== null) receipt(data.res_base);
  if (data.fail !== undefined && typeof data.fail !== 'boolean') invalid();
  if (data.fail === true) rejected();
  return data;
}
function count(value: unknown): number {
  if (integer(value, 0, Number.MAX_SAFE_INTEGER)) return value;
  if (typeof value !== 'string' || value.length > 16 || /^(?:0|[1-9][0-9]*)$/u.exec(value)?.[0] !== value) invalid();
  const result = Number(value);
  if (!integer(result, 0, Number.MAX_SAFE_INTEGER)) invalid();
  return result;
}
function text(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 128 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) invalid();
  return value;
}
function optionalObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!object(value)) invalid();
  return value;
}
function identity(value: unknown): { row: Record<string, unknown>; id: string; number: string } {
  if (!object(value) || !isId(value.id)) invalid();
  if (value.fid !== undefined && value.fid !== null && (!isId(value.fid) || value.fid !== value.id)) invalid();
  const number = text(value.number);
  if (number === null) invalid();
  if (value.ret !== undefined && value.ret !== null) receipt(value.ret);
  return { row: value, id: value.id, number };
}
function item(value: unknown, source: 'sync' | 'detail'): OaInvoice {
  const { row, id, number } = identity(value);
  const common = optionalObject(row.comm_info), pro = optionalObject(common.pro), price = optionalObject(common.price);
  const projected = { id, number, code: text(row.code), date: text(pro.date), totalAmount: text(price.total), reimbursement: {
    sreim: text(pro.sreim), treim: text(price.treim), zreim: text(price.zreim),
    reimingMoney: text(price.reimingMoney), reimedMoney: text(price.reimedMoney),
  } };
  // Preserve the exact pool proof without exposing raw data or erasing an explicitly unknown alternate amount.
  if (source === 'sync' && projected.reimbursement.sreim === '0' && price.treim === '' && price.zreim === '' &&
    object(row.modify_info) && zero(row.modify_info.del) &&
    (['reimingMoney', 'reimedMoney'] as const).every(key => !Object.hasOwn(price, key) || projected.reimbursement[key] !== null)) {
    syncBlankUsage.add(projected);
  }
  return projected;
}

/** Source-confirmed versioned OpenAPI reads. No retry, cookie fallback, admission or eligibility inference. */
export class OaInvoiceReader {
  constructor(private readonly options: { request: OaClient['request']; operator: VerifiedOaOperator; budget: OaBudget; tenantKey: string }) {
    if (!isOaTenantKey(options.tenantKey)) inputInvalid();
  }
  #active(): void { this.options.budget.check(); this.options.operator.query(); }
  async #read(path: '/api/inc/biz/v1/get' | '/api/inc/biz/v1/sync', body: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.#active();
    const actor = this.options.operator.query();
    const request = { method: 'POST' as const, path, query: actor, json: { ...body, userid: actor.userid }, tenantKey: this.options.tenantKey };
    let result: Record<string, unknown>;
    try { result = await this.options.request(request, { signal: this.options.budget.signal, preserveNumbers: true }); }
    catch (error) { if (error instanceof CliError && error.code === 'CANCELLED') this.options.budget.check(); throw error; }
    this.#active();
    return payload(result);
  }
  async query(input: InvoiceQueryInput): Promise<InvoiceQueryResult> {
    const { number, pageSize, maxPages } = queryInput(input);
    const seen = new Set<string>(), items: OaInvoice[] = [];
    let total: number | undefined, recordsRead = 0;
    for (let pagesRead = 1; ; pagesRead++) {
      const data = await this.#read('/api/inc/biz/v1/sync', { content: number, sreim: '0', mask: 281474976710655, mext: 524287,
        page_size: pageSize, start_pos: recordsRead, bill_type: 0, req_type: 1, flag: 0 });
      const currentTotal = count(data.total);
      if (total !== undefined && currentTotal !== total) incomplete();
      total = currentTotal;
      const rows = data.infos == null && total === 0 ? [] : data.infos;
      if (!Array.isArray(rows) || rows.length > pageSize) invalid();
      if (rows.length !== Math.min(pageSize, total - recordsRead)) incomplete();
      for (const row of rows) {
        const current = identity(row);
        if (seen.has(current.id)) incomplete();
        seen.add(current.id);
        if (current.number === number) items.push(item(row, 'sync'));
      }
      recordsRead += rows.length;
      const complete = recordsRead === total;
      this.#active();
      if (complete || pagesRead === maxPages) return { number, items, coverage: { pagesRead, recordsRead, total,
        complete, nextStart: complete ? null : recordsRead, scope: 'operator-visible', allReimbursementStates: true }, eligibility: 'unknown' };
    }
  }
  async inspect(input: InvoiceInspectInput): Promise<InvoiceInspectResult> {
    const infoId = inspectInput(input);
    const data = await this.#read('/api/inc/biz/v1/get', { ids: [infoId] });
    if (!Array.isArray(data.infos) || data.infos.length !== 1 || !object(data.infos[0])) invalid();
    const record = data.infos[0];
    receipt(record.ret);
    const found = item(record.info, 'detail');
    if (found.id !== infoId) invalid();
    this.#active();
    return { item: found, eligibility: 'unknown' };
  }
}

export async function runOaInvoiceQuery(input: InvoiceQueryInput, context: OaInvocationContext): Promise<InvoiceQueryResult> {
  const checked = queryInput(input);
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    return new OaInvoiceReader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey }).query(checked);
  }, { requireOperator: true });
}
export async function runOaInvoiceInspect(input: InvoiceInspectInput, context: OaInvocationContext): Promise<InvoiceInspectResult> {
  const infoId = inspectInput(input);
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    return new OaInvoiceReader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey }).inspect({ infoId });
  }, { requireOperator: true });
}
