import { CliError, withUpstreamError, type UpstreamStage } from '../../runtime/errors.js';
import { oaInvoiceSnapshotBlob, type OaAttachmentSnapshot } from './attachments.js';
import { oaInvoiceExtension, type oaInvoiceMediaTypes } from './attachment-format.js';
import type { VerifiedOaOperator } from './identity.js';
import type { OaBudget, OaClient } from './session.js';
import { invoiceAdmissionRejection, isOaTenantKey } from './transport.js';

export interface AdmissionExpectedFacts { number: string; date: string; buyer: string; totalAmount: string }
/** Acknowledged successful receipt IDs only; preview IDs are not persistent admission or ownership proof. */
type InvoiceFileType = keyof typeof oaInvoiceMediaTypes;
export interface InvoiceUploadAck { readonly knownIds: readonly string[]; readonly originalType: InvoiceFileType }
export interface InvoicePreviewAck { readonly stage: 'preview'; readonly knownIds: readonly string[] }
export interface InvoiceSavedAck { readonly stage: 'save'; readonly knownIds: readonly string[] }
export type InvoiceRecognitionAck = InvoicePreviewAck | InvoiceSavedAck;
export interface ValidatedInvoiceUpload { readonly imageIndex: string; readonly fileType: InvoiceFileType; readonly ocrMap: string }
type Receipt = { owner: OaInvoiceAdmission; response: unknown; kind: 'upload' | 'preview' | 'save' };
const receipts = new WeakMap<object, Receipt>();
const uploads = new WeakMap<ValidatedInvoiceUpload, OaInvoiceAdmission>();
const maxReceiptIds = 100;
const opaqueIdPattern = /^[A-Za-z0-9._:-]{1,256}$/u;
const entityIdPattern = /^[1-9][0-9]{0,127}$/u;
const maxOcrMapBytes = 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function exact(value: string, pattern: RegExp): boolean { return pattern.exec(value)?.[0] === value; }
function fileId(value: unknown): value is string { return typeof value === 'string' && exact(value, opaqueIdPattern); }
function entityId(value: unknown): value is string { return typeof value === 'string' && exact(value, entityIdPattern); }
function zero(value: unknown): boolean { return value === 0 || value === '0'; }
function invalid(stage: 'upload' | 'recognition' | 'stored' = 'recognition'): never {
  throw new CliError(stage === 'upload' ? 'OA_INVOICE_UPLOAD_RESPONSE_INVALID' : 'OA_INVOICE_ADMISSION_RESPONSE_INVALID',
    'OA did not return one supported, confirmed invoice receipt.', { exitCode: 6 });
}
function inputInvalid(): never { throw new CliError('OA_INVOICE_ADMISSION_INPUT_INVALID', 'Invoice admission requires a verified context, prepared upload and complete supported facts.', { exitCode: 2 }); }
function mismatch(): never { throw new CliError('OA_INVOICE_FACT_MISMATCH', 'OA invoice facts do not match the facts bound to this original material.', { exitCode: 6 }); }
function reject(code: unknown, stage: UpstreamStage): never {
  const value = typeof code === 'number' && Number.isSafeInteger(code) ? String(code) : code;
  throw withUpstreamError(new CliError(invoiceAdmissionRejection(value) ?? 'OA_INVOICE_ADMISSION_REJECTED',
    'OA rejected invoice admission. Do not replay the write or change the operator.', { exitCode: 6 }), value, stage);
}
function explicitFailure(data: Record<string, unknown>): boolean {
  if (data.fail !== undefined && data.fail !== false) return true;
  if (data.res_base !== undefined && data.res_base !== null && (!object(data.res_base) || !zero(data.res_base.ret))) return true;
  return Array.isArray(data.infos) && data.infos.some(row => object(row) && object(row.ret) && row.ret.ret !== undefined && !zero(row.ret.ret));
}
function dataOf(value: unknown, stage: 'upload' | 'preview' | 'save' | 'stored'): Record<string, unknown> {
  const validationStage = stage === 'preview' || stage === 'save' ? 'recognition' : stage;
  const diagnosticStage: UpstreamStage = stage === 'upload' ? 'invoice-upload' : stage === 'stored' ? 'invoice-inspect'
    : stage === 'preview' ? 'invoice-preview' : 'invoice-save';
  if (!object(value) || !object(value.data)) invalid(validationStage);
  const codes: unknown[] = [];
  if (Object.hasOwn(value, 'errcode')) codes.push(value.errcode);
  if (object(value.message) && Object.hasOwn(value.message, 'errcode')) codes.push(value.message.errcode);
  if (!codes.length) invalid(validationStage);
  if (codes.some(code => !zero(code))) reject(codes.find(code => !zero(code)), diagnosticStage);
  const data = value.data;
  if (data.fail !== undefined && typeof data.fail !== 'boolean') invalid(validationStage);
  if (data.res_base !== undefined && data.res_base !== null) {
    if (!object(data.res_base) || !Object.hasOwn(data.res_base, 'ret')) invalid(validationStage);
    if (!zero(data.res_base.ret)) reject(data.res_base.ret, diagnosticStage);
  }
  if (Array.isArray(data.infos)) for (const row of data.infos) {
    if (object(row) && object(row.ret) && row.ret.ret !== undefined && !zero(row.ret.ret)) reject(row.ret.ret, diagnosticStage);
  }
  if (data.fail === true) reject(undefined, diagnosticStage);
  return data;
}
function outerConfirmed(value: unknown): value is { data: Record<string, unknown> } {
  if (!object(value) || !object(value.data)) return false;
  const codes = [value.errcode, object(value.message) ? value.message.errcode : undefined].filter(code => code !== undefined);
  return codes.length > 0 && codes.every(zero);
}
function uploadKnownIds(value: unknown): readonly string[] {
  if (object(value) && object(value.data) && Array.isArray(value.data.ids) && value.data.ids.length > maxReceiptIds) invalid('upload');
  if (!outerConfirmed(value) || explicitFailure(value.data)) return Object.freeze([]);
  const source: unknown[] = [value.data.id];
  if (Array.isArray(value.data.ids)) source.push(...value.data.ids);
  const ids = [...new Set(source.filter(fileId))];
  if (ids.length > maxReceiptIds) invalid('upload');
  return Object.freeze(ids);
}
function recognitionKnownIds(value: unknown): readonly string[] {
  if (object(value) && object(value.data) && Array.isArray(value.data.infos) && value.data.infos.length > maxReceiptIds) invalid();
  if (!outerConfirmed(value) || (value.data.fail !== undefined && value.data.fail !== false) ||
    (value.data.res_base !== undefined && value.data.res_base !== null &&
      (!object(value.data.res_base) || !zero(value.data.res_base.ret))) || !Array.isArray(value.data.infos)) return Object.freeze([]);
  return Object.freeze([...new Set(value.data.infos.flatMap(row => object(row) && object(row.ret) && zero(row.ret.ret) &&
    object(row.info) && entityId(row.info.id) ? [row.info.id] : []))]);
}
function date(value: string): boolean {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function expected(value: AdmissionExpectedFacts): AdmissionExpectedFacts {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'buyer,date,number,totalAmount' ||
    typeof value.number !== 'string' || value.number.length !== 20 || !/^[0-9]{20}$/u.test(value.number) || !/[1-9]/u.test(value.number) ||
    typeof value.date !== 'string' || !date(value.date) || typeof value.buyer !== 'string' || !value.buyer.trim() || value.buyer.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(value.buyer) || typeof value.totalAmount !== 'string' ||
    /^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/u.exec(value.totalAmount)?.[0] !== value.totalAmount || BigInt(value.totalAmount.replace('.', '')) <= 0n) inputInvalid();
  return { ...value, buyer: value.buyer.normalize('NFC').trim() };
}
function amountInCents(value: unknown): bigint | undefined {
  // Numeric JSON source tokens arrive as strings. Only exact decimal equivalence is accepted, never rounding.
  if (typeof value !== 'string' || value.length > 128 || /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]+)?$/u.exec(value)?.[0] !== value) return undefined;
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 2 && /[1-9]/u.test(fraction.slice(2))) return undefined;
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}
function compare(info: unknown, facts: AdmissionExpectedFacts): void {
  if (!object(info) || !object(info.comm_info) || !object(info.comm_info.pro) || !object(info.comm_info.price) || !object(info.comm_info.buyer)) mismatch();
  if (info.number !== facts.number || info.comm_info.pro.date !== facts.date ||
    typeof info.comm_info.buyer.company !== 'string' || info.comm_info.buyer.company.normalize('NFC').trim() !== facts.buyer ||
    amountInCents(info.comm_info.price.total) !== BigInt(facts.totalAmount.replace('.', ''))) mismatch();
}

/** Single-original personal admission. Each raw acknowledgement reaches the ledger before validation. */
export class OaInvoiceAdmission {
  constructor(private readonly options: { request: OaClient['request']; operator: VerifiedOaOperator; budget: OaBudget; tenantKey: string }) {
    if (!isOaTenantKey(options.tenantKey)) inputInvalid();
  }
  #actor(): string {
    this.options.budget.check();
    const actor = this.options.operator.query().userid;
    if (actor !== this.options.operator.operatorId || !entityId(actor)) inputInvalid();
    return actor;
  }
  #receipt<T extends InvoiceUploadAck | InvoiceRecognitionAck>(ack: T, value: unknown, kind: Receipt['kind']): T {
    const result = Object.freeze(ack);
    receipts.set(result, { owner: this, response: value, kind });
    return result;
  }
  #raw(ack: object, kind: Receipt['kind']): unknown {
    const stored = receipts.get(ack);
    if (!stored || stored.owner !== this || stored.kind !== kind) inputInvalid();
    return stored.response;
  }
  async upload(snapshot: OaAttachmentSnapshot): Promise<InvoiceUploadAck> {
    const file = oaInvoiceSnapshotBlob(snapshot);
    const originalType = oaInvoiceExtension(snapshot.name);
    if (!originalType) inputInvalid();
    const userid = this.#actor();
    const response = await this.options.request({ method: 'POST', path: '/api/inc/file/v1/uploadFileSpilit', multipart: {
      kind: 'oa-invoice', tenantKey: this.options.tenantKey, name: snapshot.name, userid, file,
    } }, { signal: this.options.budget.signal, preserveNumbers: true });
    // Do not check cancellation/actor after an acknowledged write; caller first records knownIds.
    return this.#receipt({ knownIds: uploadKnownIds(response), originalType }, response, 'upload');
  }
  validateUpload(ack: InvoiceUploadAck): ValidatedInvoiceUpload {
    const raw = this.#raw(ack, 'upload');
    this.#actor();
    const data = dataOf(raw, 'upload');
    if (data.id !== undefined && data.id !== null && !fileId(data.id)) invalid('upload');
    if (data.ids !== undefined && data.ids !== null && (!Array.isArray(data.ids) || data.ids.length > maxReceiptIds || data.ids.some(id => !fileId(id)))) invalid('upload');
    const ids = [...new Set([...(data.id == null ? [] : [data.id]), ...(Array.isArray(data.ids) ? data.ids : [])])] as string[];
    if (ids.length !== 1 || !fileId(ids[0]) || typeof data.fileType !== 'string' ||
      data.fileType.replace(/^\./u, '').toLowerCase() !== ack.originalType ||
      typeof data.ocrMap !== 'string' || !data.ocrMap.length || Buffer.byteLength(data.ocrMap) > maxOcrMapBytes) invalid('upload');
    const result = Object.freeze({ imageIndex: ids[0], fileType: ack.originalType, ocrMap: data.ocrMap });
    uploads.set(result, this);
    return result;
  }
  async #recognize(upload: ValidatedInvoiceUpload, isSave: 0 | 1): Promise<InvoiceRecognitionAck> {
    if (uploads.get(upload) !== this) inputInvalid();
    const userid = this.#actor();
    const response = await this.options.request({ method: 'POST', path: '/api/inc/biz/v1/ocr', invoiceSave: {
      tenantKey: this.options.tenantKey, userid, imageIndex: upload.imageIndex, fileType: upload.fileType, ocrMap: upload.ocrMap, isSave,
    } }, { signal: this.options.budget.signal, preserveNumbers: true });
    return isSave === 1 ? this.#receipt({ stage: 'preview', knownIds: recognitionKnownIds(response) }, response, 'preview')
      : this.#receipt({ stage: 'save', knownIds: recognitionKnownIds(response) }, response, 'save');
  }
  async preview(upload: ValidatedInvoiceUpload): Promise<InvoicePreviewAck> { return await this.#recognize(upload, 1) as InvoicePreviewAck; }
  async save(upload: ValidatedInvoiceUpload): Promise<InvoiceSavedAck> { return await this.#recognize(upload, 0) as InvoiceSavedAck; }
  #recognitionInfo(ack: InvoiceRecognitionAck): unknown {
    const raw = this.#raw(ack, ack.stage);
    this.#actor();
    const data = dataOf(raw, ack.stage);
    if (!Array.isArray(data.infos) || data.infos.length !== 1 || !object(data.infos[0])) invalid();
    const row = data.infos[0];
    if (!object(row.ret) || !Object.hasOwn(row.ret, 'ret')) invalid();
    if (!zero(row.ret.ret)) reject(row.ret.ret, ack.stage === 'save' ? 'invoice-save' : 'invoice-preview');
    return row.info;
  }
  readPreviewFacts(ack: InvoicePreviewAck): AdmissionExpectedFacts {
    return this.#readFacts(this.#recognitionInfo(ack));
  }
  #readFacts(info: unknown): AdmissionExpectedFacts {
    if (!object(info) || !object(info.comm_info) || !object(info.comm_info.pro) ||
      !object(info.comm_info.price) || !object(info.comm_info.buyer)) invalid();
    const number = info.number, issued = info.comm_info.pro.date, company = info.comm_info.buyer.company;
    const cents = amountInCents(info.comm_info.price.total);
    if (typeof number !== 'string' || !exact(number, /^[0-9]{1,32}$/u) || !/[1-9]/u.test(number) ||
      typeof issued !== 'string' || !date(issued) || typeof company !== 'string' || company.length > 256 ||
      !company.trim() || /[\u0000-\u001f\u007f]/u.test(company) || cents === undefined || cents <= 0n) invalid();
    const whole = String(cents / 100n), fraction = String(cents % 100n).padStart(2, '0');
    return { number, date: issued, buyer: company.normalize('NFC').trim(), totalAmount: whole + '.' + fraction };
  }
  validateRecognition(ack: InvoiceSavedAck, facts: AdmissionExpectedFacts): { infoId: string };
  validateRecognition(ack: InvoicePreviewAck, facts: AdmissionExpectedFacts): { infoId: string | null };
  validateRecognition(ack: InvoiceRecognitionAck, facts: AdmissionExpectedFacts): { infoId: string | null };
  validateRecognition(ack: InvoiceRecognitionAck, value: AdmissionExpectedFacts): { infoId: string | null } {
    const facts = expected(value);
    const info = this.#recognitionInfo(ack);
    compare(info, facts);
    const id = object(info) ? info.id : undefined;
    if (ack.stage === 'save' && !entityId(id)) invalid();
    if (id !== undefined && id !== null && id !== '0' && !entityId(id)) invalid();
    return { infoId: entityId(id) ? id : null };
  }
  async verifyStored(infoId: string, value: AdmissionExpectedFacts): Promise<void> {
    const facts = expected(value);
    compare(await this.#storedInfo(infoId), facts);
  }
  async readStoredFacts(infoId: string): Promise<AdmissionExpectedFacts> {
    const info = await this.#storedInfo(infoId);
    if (!object(info) || !object(info.modify_info) || !zero(info.modify_info.del)) invalid('stored');
    return expected(this.#readFacts(info));
  }
  async #storedInfo(infoId: string): Promise<unknown> {
    if (!entityId(infoId)) inputInvalid();
    const userid = this.#actor();
    const response = await this.options.request({ method: 'POST', path: '/api/inc/biz/v1/get', query: { userid },
      json: { ids: [infoId], userid }, tenantKey: this.options.tenantKey }, { signal: this.options.budget.signal, preserveNumbers: true });
    this.#actor();
    const data = dataOf(response, 'stored');
    if (!Array.isArray(data.infos) || data.infos.length !== 1 || !object(data.infos[0])) invalid('stored');
    const row = data.infos[0];
    if (!object(row.ret) || !Object.hasOwn(row.ret, 'ret')) invalid('stored');
    if (!zero(row.ret.ret)) reject(row.ret.ret, 'invoice-inspect');
    if (!object(row.info) || row.info.id !== infoId || (row.info.fid != null && row.info.fid !== infoId)) invalid('stored');
    return row.info;
  }
}
