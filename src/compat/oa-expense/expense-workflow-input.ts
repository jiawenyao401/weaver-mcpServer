import { Ajv } from 'ajv';
import { isAbsolute } from 'node:path';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { validateOaDocumentPaths } from '../../providers/oa/attachments.js';
import { oaInvoiceExtension } from '../../providers/oa/attachment-format.js';
import { expenseInputSchema, validateExpenseInput, validateExpenseTextLimits, type ExpenseInput } from './expense-form.js';
import { invoiceMaterialsInputSchema, invoiceOriginalPathSchema, knownInvoiceInputSchema, type InvoiceMaterialsInput } from '../../providers/oa/invoice-materials.js';
import { inputIssueHint, makeInputIssues, schemaInputIssues, type InputIssue, type InputIssueDetails } from '../../runtime/input-issues.js';

type InvoiceFacts = NonNullable<InvoiceMaterialsInput['materials'][number]['invoice']>;
export interface WorkflowSupportMaterial { path: string; kind: 'support'; sha256?: string }
export interface WorkflowInvoiceMaterial {
  path: string; kind: 'invoice'; sha256: string; invoice: InvoiceFacts; claimedAmount?: string; description: string;
}
export interface ExpenseWorkflowInput extends Omit<ExpenseInput, 'materials'> {
  materials: (WorkflowSupportMaterial | WorkflowInvoiceMaterial)[];
}
type RawInvoice = Omit<WorkflowInvoiceMaterial, 'description'> & { description?: string };
type RawInput = Omit<ExpenseInput, 'materials'> & { materials: (WorkflowSupportMaterial | RawInvoice)[] };
const text = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } };
const money = { type: 'string', maxLength: 16, pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])', not: { const: '0.00' } };
const structuredInvoice = invoiceMaterialsInputSchema.properties.materials.items.oneOf[0]!;
const documentPath = { ...invoiceOriginalPathSchema, pattern: '\\.(?:[pP][dD][fF]|[dD][oO][cC][xX]?)(?![\\s\\S])' };
/** The same public draft headers now accept canonical invoice facts without a second command family. */
export const defaultExpenseInputSchema = { ...expenseInputSchema, properties: {
  ...expenseInputSchema.properties, materials: { ...expenseInputSchema.properties.materials, items: { oneOf: [
    expenseInputSchema.properties.materials.items,
    { ...structuredInvoice, properties: { ...structuredInvoice.properties, path: invoiceOriginalPathSchema, invoice: knownInvoiceInputSchema, claimedAmount: money, description: text } },
  ] } },
}, allOf: [{ if: { type: 'object', required: ['materials'], properties: { materials: { type: 'array', contains: {
  type: 'object', required: ['kind', 'invoice'], properties: { kind: { const: 'invoice' }, invoice: { type: 'object' } },
} } } }, then: { type: 'object', properties: { materials: { type: 'array', items: { type: 'object',
  if: { properties: { kind: { const: 'support' } } }, then: { properties: { path: documentPath } } } } } } }] };
const validate = new Ajv({ strict: true, allErrors: true }).compile<RawInput>(defaultExpenseInputSchema);
const fields = ['number', 'date', 'buyer', 'totalAmount', 'seller', 'netAmount', 'taxAmount'] as const;
const required = ['number', 'date', 'buyer', 'totalAmount'] as const;
const moneyPattern = /^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/u;
function invalid(details: InputIssueDetails = makeInputIssues([{ path: '', code: 'INVALID_VALUE', expected: 'schema-defined-value' }])): never {
  throw new CliError('OA_EXPENSE_WORKFLOW_INPUT_INVALID', 'Provide a supported travel draft and complete source-bound invoice facts; unsupported or missing facts cannot fall back to ordinary attachments.', {
    exitCode: 2, details, ...(inputIssueHint(details) ? { hint: inputIssueHint(details)! } : {}),
  });
}
function issue(path: string, code: InputIssue['code'], expected: InputIssue['expected']): never { return invalid(makeInputIssues([{ path, code, expected }])); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function own(value: unknown, key: string): unknown {
  if (!object(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}
function unicode(value: string): boolean { return Buffer.from(value, 'utf8').toString('utf8') === value; }
function clean(value: string): string { if (!unicode(value)) invalid();return value.normalize('NFC').trim(); }
function calendar(value: string): boolean {
  if (/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u.exec(value)?.[0] !== value) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function cents(value: string): bigint { return BigInt(value.replace('.', '')); }

/** Detect structured invoice intent before validation, including malformed intent; never execute accessors. */
export function hasWorkflowInvoices(value: unknown): boolean {
  const materials = own(value, 'materials');
  return Array.isArray(materials) && materials.some(material => own(material, 'kind') === 'invoice' && object(material) &&
    (Object.hasOwn(material, 'invoice') || Object.hasOwn(material, 'sha256') || Object.hasOwn(material, 'claimedAmount') || Object.hasOwn(material, 'description')));
}

/** Pure parsing only. Original bytes and evidence-value matching are checked once by the workflow before any OA request. */
export function validateExpenseWorkflowInput(value: unknown): ExpenseWorkflowInput {
  try { hashWriteInput(value); } catch { return invalid(); }
  if (!validate(value)) invalid(schemaInputIssues(validate.errors, defaultExpenseInputSchema));
  const input = structuredClone(value);
  let base: ExpenseInput;
  try {
    base = validateExpenseInput({ ...input, materials: input.materials.map(material => ({ path: material.path, kind: 'support' })) });
    validateExpenseTextLimits(base);
  } catch { return invalid(); }
  const sources = new Set<string>(), numbers = new Set<string>();let invoiceCount = 0;
  const materials = input.materials.map((material, index): WorkflowSupportMaterial | WorkflowInvoiceMaterial => {
    const path = `/materials/${index}`;
    if (!unicode(material.path)) issue(`${path}/path`, 'INVALID_VALUE', 'valid-unicode');
    if (material.kind === 'support') {
      try { validateOaDocumentPaths([material.path]); }
      catch { issue(`${path}/path`, 'INVALID_VALUE', 'schema-defined-value'); }
      return { path: material.path, kind: 'support', ...(material.sha256 === undefined ? {} : { sha256: material.sha256 }) };
    }
    if (!isAbsolute(material.path)) issue(`${path}/path`, 'INVALID_VALUE', 'absolute-original-invoice-path');
    if (!oaInvoiceExtension(material.path)) issue(`${path}/path`, 'UNSUPPORTED_FILE_TYPE', 'original-pdf-or-ofd');
    if (material.kind !== 'invoice' || typeof material.sha256 !== 'string' || /^[a-f0-9]{64}$/u.exec(material.sha256)?.[0] !== material.sha256 ||
      !object(material.invoice) || material.invoice.format !== 'cn-20-digit' || material.invoice.currency !== 'CNY') invalid();
    const invoice = material.invoice;
    for (const field of fields) {
      const fact = invoice[field];
      if (fact === null || fact === undefined) { if ((required as readonly string[]).includes(field)) issue(`${path}/invoice/${field}`, 'MISSING_FACT', 'non-null-invoice-fact');continue; }
      if (!unicode(fact.value)) issue(`${path}/invoice/${field}/value`, 'INVALID_VALUE', 'valid-unicode');
      fact.value = clean(fact.value);
      if (!fact.value) issue(`${path}/invoice/${field}/value`, 'MISSING_FACT', 'non-null-invoice-fact');
      if (fact.evidence.length < 1) issue(`${path}/invoice/${field}/evidence`, 'MISSING_EVIDENCE', 'at-least-one-evidence-quote');
      if (fact.evidence.some(evidence => !unicode(evidence.quote))) issue(`${path}/invoice/${field}/evidence`, 'INVALID_VALUE', 'valid-unicode');
    }
    const number = invoice.number!.value, date = invoice.date!.value, buyer = invoice.buyer!.value, totalAmount = invoice.totalAmount!.value;
    if (/^[0-9]{20}$/u.exec(number)?.[0] !== number || !/[1-9]/u.test(number)) issue(`${path}/invoice/number/value`, 'INVALID_INVOICE_NUMBER', 'twenty-digit-invoice-number');
    if (!calendar(date)) issue(`${path}/invoice/date/value`, 'INVALID_DATE', 'calendar-date-yyyy-mm-dd');
    if (buyer.length > 100) issue(`${path}/invoice/buyer/value`, 'INVALID_VALUE', 'bounded-input');
    if (moneyPattern.exec(totalAmount)?.[0] !== totalAmount || cents(totalAmount) <= 0n) issue(`${path}/invoice/totalAmount/value`, 'INVALID_AMOUNT', 'cny-two-decimal-amount');
    if (sources.has(material.sha256)) issue(`${path}/sha256`, 'DUPLICATE_SOURCE', 'unique-original-and-invoice');
    if (numbers.has(number)) issue(`${path}/invoice/number/value`, 'DUPLICATE_INVOICE', 'unique-original-and-invoice');
    for (const field of ['netAmount', 'taxAmount'] as const) {
      const fact = invoice[field];if (fact !== undefined && fact !== null && moneyPattern.exec(fact.value)?.[0] !== fact.value) invalid();
    }
    sources.add(material.sha256);numbers.add(number);invoiceCount++;
    const description = clean(material.description ?? base.reason);
    if (!description || description.length > 100 || /[\u0000-\u001F\u007F]/u.test(description)) invalid();
    if (material.claimedAmount !== undefined && (moneyPattern.exec(material.claimedAmount)?.[0] !== material.claimedAmount ||
      cents(material.claimedAmount) <= 0n || cents(material.claimedAmount) > cents(totalAmount)))
      issue(`${path}/claimedAmount`, 'INVALID_AMOUNT', 'positive-claim-not-exceeding-face-total');
    return { path: material.path, kind: 'invoice', sha256: material.sha256, invoice, description,
      ...(material.claimedAmount === undefined ? {} : { claimedAmount: material.claimedAmount }) };
  });
  if (!invoiceCount) invalid();
  return { ...base, materials };
}
