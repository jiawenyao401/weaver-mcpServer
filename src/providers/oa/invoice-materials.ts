import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { OA_INSPECT_MEDIA_TYPES, snapshotOaMaterials } from './attachments.js';
import type { FileReadPolicy } from '../../runtime/file-read-policy.js';
import { makeInputIssues, schemaInputIssues, type InputIssue, type InputIssueDetails } from '../../runtime/input-issues.js';

const requiredFields = ['number', 'date', 'buyer', 'totalAmount'] as const;
const fields = [...requiredFields, 'seller', 'netAmount', 'taxAmount'] as const;
type Field = typeof fields[number];
interface Fact { value: string; evidence: { page: number; quote: string }[] }
interface Invoice { format: 'cn-20-digit'; currency: 'CNY'; number: Fact | null; date: Fact | null;
  buyer: Fact | null; seller?: Fact | null; netAmount?: Fact | null; taxAmount?: Fact | null; totalAmount: Fact | null }
interface Material { path: string; sha256: string; kind: 'invoice' | 'support' | 'unknown'; invoice?: Invoice }
export interface InvoiceMaterialsInput { materials: Material[] }
const boundedText = { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } };
const factSchema = { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['value', 'evidence'],
  properties: { value: boundedText, evidence: { type: 'array', maxItems: 5, items: {
    type: 'object', additionalProperties: false, required: ['page', 'quote'], properties: {
      page: { type: 'integer', minimum: 1, maximum: 100000 }, quote: { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S' },
    },
  } } } }] };
const moneySchema = { type: 'string', maxLength: 16, pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])' };
const canonicalValues = {
  number: { type: 'string', minLength: 20, maxLength: 20, pattern: '^(?=[0-9]*[1-9])[0-9]{20}(?![\\s\\S])' },
  date: { type: 'string', minLength: 10, maxLength: 10, pattern: '^[1-9][0-9]{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])(?![\\s\\S])' },
  buyer: { ...boundedText, maxLength: 100 }, seller: boundedText,
  netAmount: moneySchema, taxAmount: moneySchema, totalAmount: { ...moneySchema, not: { const: '0.00' } },
};
const knownFact = (field: Field) => ({ ...factSchema.anyOf[1], properties: {
  value: canonicalValues[field], evidence: { ...factSchema.anyOf[1]!.properties!.evidence, minItems: 1 },
} });
/** Draft admission needs known canonical facts; the general offline checker continues to accept unknown/reviewable facts. */
export const knownInvoiceInputSchema = { type: 'object', additionalProperties: false,
  required: ['format', 'currency', ...requiredFields], properties: {
    format: { const: 'cn-20-digit' }, currency: { const: 'CNY' },
    ...Object.fromEntries(fields.map(field => [field, (requiredFields as readonly string[]).includes(field)
      ? knownFact(field) : { anyOf: [{ type: 'null' }, knownFact(field)] }])),
  },
};
const sourceProperties = { path: { type: 'string', minLength: 1, maxLength: 4096 }, sha256: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' } };
export const invoiceOriginalPathSchema = { ...sourceProperties.path, pattern: '\\.(?:[pP][dD][fF]|[oO][fF][dD])(?![\\s\\S])' };
export const invoiceMaterialsInputSchema = {
  type: 'object', additionalProperties: false, required: ['materials'], properties: { materials: {
    type: 'array', minItems: 1, maxItems: 10, items: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['path', 'sha256', 'kind', 'invoice'], properties: {
        ...sourceProperties, kind: { const: 'invoice' }, invoice: { type: 'object', additionalProperties: false,
          required: ['format', 'currency', ...requiredFields], properties: {
            format: { const: 'cn-20-digit' }, currency: { const: 'CNY' }, ...Object.fromEntries(fields.map(field => [field, factSchema])),
          } },
      } },
      { type: 'object', additionalProperties: false, required: ['path', 'sha256', 'kind'],
        properties: { ...sourceProperties, kind: { enum: ['support', 'unknown'] } } },
    ] },
  } },
};
const codes = ['UNKNOWN_KIND', 'MISSING_FACT', 'INVALID_VALUE', 'MISSING_EVIDENCE', 'EVIDENCE_VALUE_MISMATCH',
  'IMAGE_PAGE_INVALID', 'NO_INVOICES', 'AMOUNT_MISMATCH', 'DUPLICATE_SOURCE', 'DUPLICATE_INVOICE'] as const;
type IssueCode = typeof codes[number];
interface Issue { field: string; code: IssueCode }
export interface InvoiceMaterialsResult {
  status: 'consistent' | 'needs-review'; sourceCount: number; invoiceCount: number; totalAmount: string | null;
  materials: { index: number; kind: Material['kind']; sha256: string; mediaType: string; factsSha256: string; issues: Issue[] }[];
  assessment: { extractedBy: 'harness'; sourceBytesMatched: true; visualContentVerified: false;
    authenticityVerified: false; oaRegistered: false; reimbursementEligibilityVerified: false };
}
export const invoiceMaterialsOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['status', 'sourceCount', 'invoiceCount', 'totalAmount', 'materials', 'assessment'], properties: {
    status: { enum: ['consistent', 'needs-review'] }, sourceCount: { type: 'integer', minimum: 1, maximum: 10 },
    invoiceCount: { type: 'integer', minimum: 0, maximum: 10 }, totalAmount: { type: ['string', 'null'], pattern: '^(0|[1-9][0-9]{0,13})\\.[0-9]{2}$' },
    materials: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', additionalProperties: false,
      required: ['index', 'kind', 'sha256', 'mediaType', 'factsSha256', 'issues'], properties: {
        index: { type: 'integer', minimum: 0, maximum: 9 }, kind: { enum: ['invoice', 'support', 'unknown'] },
        sha256: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' }, factsSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        mediaType: { enum: OA_INSPECT_MEDIA_TYPES },
        issues: { type: 'array', maxItems: 40, items: { type: 'object', additionalProperties: false, required: ['field', 'code'],
          properties: { field: { enum: ['source', 'kind', ...fields] }, code: { enum: codes } } } },
      } } },
    assessment: { type: 'object', additionalProperties: false,
      required: ['extractedBy', 'sourceBytesMatched', 'visualContentVerified', 'authenticityVerified', 'oaRegistered', 'reimbursementEligibilityVerified'],
      properties: { extractedBy: { const: 'harness' }, sourceBytesMatched: { const: true }, visualContentVerified: { const: false },
        authenticityVerified: { const: false }, oaRegistered: { const: false }, reimbursementEligibilityVerified: { const: false } } },
  },
};
const validate = new Ajv({ strict: true, allErrors: true }).compile<InvoiceMaterialsInput>(invoiceMaterialsInputSchema);
const moneyPattern = /^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/u;
const clean = (value: string) => value.normalize('NFC').trim();
function date(value: string): boolean {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function validValue(field: Field, value: string): boolean {
  if (field === 'number') return /^[0-9]{20}$/u.test(value) && /[1-9]/u.test(value);
  if (field === 'date') return date(value);
  if (field.endsWith('Amount')) return moneyPattern.test(value) && (field !== 'totalAmount' || cents(value) > 0n);
  return value.length > 0;
}
function cents(value: string): bigint { return BigInt(value.replace('.', '')); }
function decimal(value: bigint): string { return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`; }
function evidenceMatches(field: Field, value: string, quote: string): boolean {
  const text = clean(quote);
  if (field === 'number') return [...text.matchAll(/[0-9]+/gu)].some(match => match[0] === value);
  if (field.endsWith('Amount')) return [...text.matchAll(/(?<![0-9.,+\-])[-+]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\.[0-9]+(?![0-9.,])/gu)]
    .some(match => match[0].replaceAll(',', '') === value);
  if (field === 'date') return [...text.matchAll(/(?<![0-9])([0-9]{4})(?:年|[-/.])([0-9]{1,2})(?:月|[-/.])([0-9]{1,2})日?(?![0-9])/gu)]
    .some(match => `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}` === value);
  return text.includes(value);
}

/** Project review issues by index/field only; source paths, invoice values and quoted evidence stay private. */
export function invoiceMaterialIssues(result: InvoiceMaterialsResult): InputIssueDetails {
  return makeInputIssues(result.materials.flatMap(material => material.issues.map((issue): InputIssue => {
    const base = `/materials/${material.index}`, field = issue.field;
    const path = field === 'source' ? `${base}/sha256` : field === 'kind' ? `${base}/kind` : `${base}/invoice/${field}`;
    if (issue.code === 'AMOUNT_MISMATCH') return { path, code: issue.code, expected: 'net-plus-tax-equals-total' };
    if (issue.code === 'MISSING_EVIDENCE') return { path: `${path}/evidence`, code: issue.code, expected: 'at-least-one-evidence-quote' };
    if (issue.code === 'MISSING_FACT') return { path, code: issue.code, expected: 'non-null-invoice-fact' };
    if (issue.code === 'EVIDENCE_VALUE_MISMATCH') return { path, code: issue.code, expected: 'matching-source-evidence' };
    if (issue.code === 'IMAGE_PAGE_INVALID') return { path, code: issue.code, expected: 'single-image-page' };
    if (issue.code === 'DUPLICATE_SOURCE' || issue.code === 'DUPLICATE_INVOICE') return { path, code: issue.code, expected: 'unique-original-and-invoice' };
    if (issue.code === 'UNKNOWN_KIND' || issue.code === 'NO_INVOICES') return { path, code: 'UNKNOWN_KIND', expected: 'supported-material-kind' };
    return { path: `${path}/value`, code: 'INVALID_VALUE', expected: field === 'number' ? 'twenty-digit-invoice-number'
      : field === 'date' ? 'calendar-date-yyyy-mm-dd' : field.endsWith('Amount') ? 'cny-two-decimal-amount' : 'schema-defined-value' };
  })));
}

/** Check caller-extracted facts against stable original bytes and deterministic accounting rules. No model or OA calls. */
export async function checkInvoiceMaterials(value: unknown, options: { signal?: AbortSignal; fileReadPolicy?: FileReadPolicy | undefined } = {}): Promise<InvoiceMaterialsResult> {
  if (!validate(value)) throw new CliError('OA_MATERIALS_INPUT_INVALID', 'Materials do not match the structured facts schema.', {
    exitCode: 2, details: schemaInputIssues(validate.errors, invoiceMaterialsInputSchema),
  });
  // Copy before asynchronous reads so callers cannot change facts while their source is being bound.
  const input = structuredClone(value);
  const snapshots = await snapshotOaMaterials(input.materials.map(material => material.path), options);
  if (snapshots.some((source, index) => input.materials[index]!.kind === 'invoice' &&
      source.mediaType !== 'application/pdf' && source.mediaType !== 'application/ofd' && !source.mediaType.startsWith('image/'))) {
    throw new CliError('OA_ATTACHMENT_FORMAT_INVALID', 'Use a PDF, OFD, PNG or JPEG source for invoice fact checks. Word documents are supported as ordinary materials.', { exitCode: 2 });
  }
  if (snapshots.some((source, index) => source.sha256 !== input.materials[index]!.sha256)) {
    throw new CliError('OA_MATERIAL_SOURCE_MISMATCH', 'Original bytes differ from the source digest supplied with these facts.', { exitCode: 6,
      hint: 'Read the changed original again and supply facts bound to its current SHA-256.',
      details: makeInputIssues(snapshots.flatMap((source, index) => source.sha256 === input.materials[index]!.sha256 ? []
        : [{ path: `/materials/${index}/sha256`, code: 'INVALID_VALUE', expected: 'matching-source-digest' }])),
    });
  }
  const seenSources = new Map<string, number[]>(), seenNumbers = new Map<string, number[]>();
  const totals: bigint[] = [];
  const materials = input.materials.map((material, index) => {
    const source = snapshots[index]!;
    const issues: Issue[] = [];
    const sourceIndexes = seenSources.get(source.sha256) ?? [];
    sourceIndexes.push(index); seenSources.set(source.sha256, sourceIndexes);
    if (material.kind === 'unknown') issues.push({ field: 'kind', code: 'UNKNOWN_KIND' });
    const invoice = material.invoice;
    const normalized: Record<string, unknown> = {};
    if (invoice) {
      for (const field of fields) {
        const fact = invoice[field];
        if (fact == null && !(requiredFields as readonly string[]).includes(field)) continue;
        if (fact == null) { issues.push({ field, code: 'MISSING_FACT' }); normalized[field] = null; continue; }
        const text = clean(fact.value); normalized[field] = { value: text, evidence: fact.evidence };
        if (!validValue(field, text)) issues.push({ field, code: 'INVALID_VALUE' });
        if (fact.evidence.length === 0) issues.push({ field, code: 'MISSING_EVIDENCE' });
        else {
          if (source.mediaType.startsWith('image/') && fact.evidence.some(item => item.page !== 1)) issues.push({ field, code: 'IMAGE_PAGE_INVALID' });
          if (!fact.evidence.some(item => evidenceMatches(field, text, item.quote))) issues.push({ field, code: 'EVIDENCE_VALUE_MISMATCH' });
        }
      }
      const number = invoice.number === null ? null : clean(invoice.number.value);
      if (number && validValue('number', number)) { const indexes = seenNumbers.get(number) ?? []; indexes.push(index); seenNumbers.set(number, indexes); }
      const amounts = [invoice.netAmount, invoice.taxAmount, invoice.totalAmount].map(fact => fact == null ? null : clean(fact.value));
      if (invoice.netAmount != null || invoice.taxAmount != null) {
        if (invoice.netAmount == null) issues.push({ field: 'netAmount', code: 'MISSING_FACT' });
        if (invoice.taxAmount == null) issues.push({ field: 'taxAmount', code: 'MISSING_FACT' });
        if (amounts.every((amount): amount is string => amount !== null && moneyPattern.test(amount)) &&
          cents(amounts[0]!) + cents(amounts[1]!) !== cents(amounts[2]!)) issues.push({ field: 'totalAmount', code: 'AMOUNT_MISMATCH' });
      }
      if (amounts[2] !== null && moneyPattern.test(amounts[2]!)) totals.push(cents(amounts[2]!));
    }
    return { index, kind: material.kind, sha256: source.sha256, mediaType: source.mediaType,
      factsSha256: hashWriteInput({ contract: 'harness-invoice-facts-v1', sha256: source.sha256, kind: material.kind, facts: normalized }), issues };
  });
  for (const indexes of seenSources.values()) if (indexes.length > 1) for (const index of indexes) materials[index]!.issues.push({ field: 'source', code: 'DUPLICATE_SOURCE' });
  for (const indexes of seenNumbers.values()) if (indexes.length > 1) for (const index of indexes) materials[index]!.issues.push({ field: 'number', code: 'DUPLICATE_INVOICE' });
  const invoiceCount = input.materials.filter(material => material.kind === 'invoice').length;
  if (invoiceCount === 0) materials[0]!.issues.push({ field: 'kind', code: 'NO_INVOICES' });
  const consistent = invoiceCount > 0 && materials.every(material => material.issues.length === 0);
  return { status: consistent ? 'consistent' : 'needs-review', sourceCount: materials.length, invoiceCount,
    totalAmount: consistent ? decimal(totals.reduce((sum, total) => sum + total, 0n)) : null, materials,
    assessment: { extractedBy: 'harness', sourceBytesMatched: true, visualContentVerified: false,
      authenticityVerified: false, oaRegistered: false, reimbursementEligibilityVerified: false } };
}
