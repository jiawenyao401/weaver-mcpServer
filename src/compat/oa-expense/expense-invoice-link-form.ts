import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { expenseFormId } from './expense-form.js';
import { homeExpenseFieldMappings as home, homeExpenseFormId } from './home-expense-form.js';
import { expenseCompleteFieldMappings as travel } from './expense-complete-form.js';
import { readExpenseTargetSnapshot, type ExpenseSnapshotRow, type ExpenseTargetSnapshot } from './expense-amend-form.js';
import { invoiceExpenseTypeSchema, type InvoiceExpenseType } from './expense-invoice-binding.js';
import { receptionExpenseFormId, receptionInvoiceFields } from './reception-expense-fields.js';
import type { FormFieldsResult } from '../../providers/oa/form.js';

export interface InvoiceLinkInvoice {
  infoId: string; number: string; date: string; buyer: string; totalAmount: string; claimedAmount?: string; description: string;
  dataIndex?: number;
}
export interface InvoiceLinkInput {
  expenseType?: InvoiceExpenseType; mode: 'invoice-link'; targetRequestId: string; expectedRevision: string; invoices: InvoiceLinkInvoice[];
}
export interface InvoiceLinkField { fieldId: string; dataIndex: number; content?: string; dataOptions?: { optionId: string }[] }
export interface InvoiceLinkForm { formId: string; module: 'workflow'; dataDetails: InvoiceLinkField[] }
export interface InvoiceLinkInspection {
  snapshot: ExpenseTargetSnapshot; form: InvoiceLinkForm; preservedFingerprint: string; invoiceIndices: number[];
}
const contract = 'travel-expense-invoice-link-form-v1';
const idSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
const textSchema = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } };
const moneySchema = { type: 'string', maxLength: 16, pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])' };
export const invoiceLinkInputSchema = { type: 'object', additionalProperties: false,
  required: ['mode', 'targetRequestId', 'expectedRevision', 'invoices'], properties: {
    expenseType: invoiceExpenseTypeSchema, mode: { const: 'invoice-link' }, targetRequestId: idSchema,
    expectedRevision: { type: 'string', pattern: '^[a-f0-9]{64}(?![\\s\\S])' },
    invoices: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: { type: 'object', additionalProperties: false,
      required: ['infoId', 'number', 'date', 'buyer', 'totalAmount', 'description'], properties: {
        infoId: idSchema, number: { type: 'string', minLength: 20, maxLength: 20, pattern: '^[0-9]{20}(?![\\s\\S])' },
        date: { type: 'string', minLength: 10, maxLength: 10, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}(?![\\s\\S])' },
        buyer: textSchema, totalAmount: moneySchema, claimedAmount: moneySchema, description: textSchema,
        dataIndex: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
          description: 'Business reception only: an existing fee row index read from the current draft. Omit to append a new fee row.' },
      } } },
  },
  if: { not: { properties: { expenseType: { const: 'business-reception' } }, required: ['expenseType'] } },
  then: { properties: { invoices: { type: 'array', items: { type: 'object', properties: { dataIndex: false } } } } },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<InvoiceLinkInput>(invoiceLinkInputSchema);
type Column = { fieldId: string; dataKey: string; componentKey: string; subFormId: string };
interface InvoiceColumns {
  formId: string; invoice: Column; invoiceDate: Column; invoiceAmount: Column; faceAmount: Column | null;
  buyer: Column; description: Column; defaults: readonly Column[];
}
const travelColumns: InvoiceColumns = {
  formId: expenseFormId, invoice: travel.invoice, invoiceDate: travel.invoiceDate, invoiceAmount: travel.invoiceAmount,
  faceAmount: null, buyer: travel.buyer, description: travel.description, defaults: [travel.relatedFlow, travel.relatedAttachment],
};
const homeColumns: InvoiceColumns = {
  formId: homeExpenseFormId, invoice: home.invoice, invoiceDate: home.invoiceDate, invoiceAmount: home.claimedInvoiceAmount,
  faceAmount: home.invoiceAmount, buyer: home.buyer, description: home.invoiceDescription, defaults: [],
};
const receptionColumns: InvoiceColumns = { formId: receptionExpenseFormId, faceAmount: null, ...receptionInvoiceFields };
function invoiceColumns(expenseType?: InvoiceExpenseType): InvoiceColumns {
  if (expenseType === 'business-reception') return receptionColumns;
  return expenseType === 'home-travel' ? homeColumns : travelColumns;
}
function selectedColumns(fields: InvoiceColumns): Column[] {
  return [fields.invoice, fields.invoiceDate, fields.invoiceAmount, fields.buyer, fields.description, ...(fields.faceAmount ? [fields.faceAmount] : [])];
}
function error(code: string, message: string, exitCode = 6): never { throw new CliError(code, message, { exitCode }); }
function invalid(): never { return error('OA_EXPENSE_INVOICE_LINK_INPUT_INVALID', 'Provide distinct saved invoices with exact source facts, claimed amounts and the current expense revision.', 2); }
function metadataInvalid(): never { return error('OA_EXPENSE_INVOICE_LINK_METADATA_INVALID', 'The live fields do not permit the dedicated invoice-only draft update.'); }
function mismatch(): never { return error('OA_EXPENSE_INVOICE_LINK_READBACK_MISMATCH', 'The dedicated invoice rows do not match the planned append-only update.'); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function unicode(value: string): boolean { return Buffer.from(value, 'utf8').toString('utf8') === value; }
function calendar(value: string): boolean {
  if (value[0] === '0') return false;
  const date = new Date(value + 'T00:00:00.000Z');return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function cents(value: string): bigint { return BigInt(value.replace('.', '')); }
function blank(value: unknown): boolean { return value === null || value === '' || typeof value === 'string' && value.trim() === ''; }

/** This input links actual entities; an ordinary file receipt or a guessed OA person is never a substitute. */
export function validateInvoiceLinkInput(value: unknown): InvoiceLinkInput {
  try { hashWriteInput(value); } catch { return invalid(); }
  if (!validate(value)) invalid();
  const ids = new Set<string>(), numbers = new Set<string>(), indexes = new Set<number>();
  const invoices = value.invoices.map(invoice => {
    const total = cents(invoice.totalAmount);
    const claim = invoice.claimedAmount === undefined ? undefined : cents(invoice.claimedAmount);
    if (!/[1-9]/u.test(invoice.number) || !calendar(invoice.date) || !unicode(invoice.buyer) || !unicode(invoice.description) ||
      invoice.buyer.length > 100 || invoice.description.length > 100 || total <= 0n ||
      claim !== undefined && (claim > total || (claim === 0n && value.expenseType !== 'home-travel')) ||
      ids.has(invoice.infoId) || numbers.has(invoice.number) || (invoice.dataIndex !== undefined && indexes.has(invoice.dataIndex))) invalid();
    const buyer = invoice.buyer.normalize('NFC').trim(), description = invoice.description.normalize('NFC').trim();
    if (!buyer || !description || buyer.length > 100 || description.length > 100) invalid();
    ids.add(invoice.infoId);numbers.add(invoice.number);
    if (invoice.dataIndex !== undefined) indexes.add(invoice.dataIndex);
    return { ...invoice, buyer, description };
  });
  return { ...value, invoices };
}

/** Verify the template's dedicated invoice fields before constructing any sparse update. */
export function validateInvoiceLinkMetadata(value: FormFieldsResult, expenseType?: InvoiceExpenseType): string {
  const fields = invoiceColumns(expenseType);
  try { hashWriteInput(value); } catch { return metadataInvalid(); }
  if (!object(value) || value.formId !== fields.formId || !Array.isArray(value.fields) || value.fields.length < 5 || value.fields.length > 1000) metadataInvalid();
  const optionalText = (item: unknown) => item === null || typeof item === 'string' && item.length <= 256 && unicode(item);
  const definitions = value.fields.map(field => {
    if (!object(field) || !id(field.fieldId) || !optionalText(field.dataKey) || !optionalText(field.componentKey) ||
      (expenseType === 'business-reception' ? field.required !== null && typeof field.required !== 'boolean' : field.required !== false) ||
      field.deleted !== false || field.subFormId !== null && field.subFormId !== '-1' && !id(field.subFormId)) metadataInvalid();
    return { fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: field.required, deleted: false };
  });
  const byId = new Map(definitions.map(field => [field.fieldId, field]));if (byId.size !== definitions.length) metadataInvalid();
  for (const expected of selectedColumns(fields)) {
    const actual = byId.get(expected.fieldId);
    if (!actual || actual.dataKey !== expected.dataKey || actual.componentKey !== expected.componentKey || actual.subFormId !== expected.subFormId) metadataInvalid();
  }
  definitions.sort((a, b) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0);
  return hashWriteInput({ contract, formId: fields.formId, definitions });
}
function maxIndex(rows: readonly ExpenseSnapshotRow[], invoiceSubFormId: string): number {
  return rows.reduce((max, row) => row.subFormId === invoiceSubFormId ? Math.max(max, row.dataIndex ?? 0) : max, 0);
}
function assertKnownGroups(snapshot: ExpenseTargetSnapshot, fields: InvoiceColumns): void {
  const knownInvoice = [...selectedColumns(fields), ...fields.defaults];
  const known = new Map<string, string>(knownInvoice.map(field => [field.fieldId, field.subFormId]));
  for (const row of snapshot.rows) if (known.has(row.fieldId) && (row.subFormId !== known.get(row.fieldId) || row.dataIndex === null)) mismatch();
}
function optionId(row: ExpenseSnapshotRow, fields: InvoiceColumns): string | undefined {
  if (row.fieldId !== fields.invoice.fieldId || row.dataOptions.length !== 1 || !object(row.dataOptions[0])) return undefined;
  return typeof row.dataOptions[0].optionId === 'string' ? row.dataOptions[0].optionId : undefined;
}
function render(input: InvoiceLinkInput, indices: readonly number[], fields: InvoiceColumns): InvoiceLinkForm {
  const dataDetails: InvoiceLinkField[] = [];
  input.invoices.forEach((invoice, i) => {
    const dataIndex = indices[i]!;
    // Extra option content interferes with OA's dedicated invoice component index.
    dataDetails.push({ fieldId: fields.invoice.fieldId, dataIndex, dataOptions: [{ optionId: invoice.infoId }] },
      { fieldId: fields.invoiceDate.fieldId, dataIndex, content: invoice.date },
      ...(fields.faceAmount ? [{ fieldId: fields.faceAmount.fieldId, dataIndex, content: invoice.totalAmount }] : []),
      ...(invoice.claimedAmount === undefined ? [] : [{ fieldId: fields.invoiceAmount.fieldId, dataIndex, content: invoice.claimedAmount }]),
      { fieldId: fields.buyer.fieldId, dataIndex, content: invoice.buyer },
      { fieldId: fields.description.fieldId, dataIndex, content: invoice.description });
  });
  return { formId: fields.formId, module: 'workflow', dataDetails };
}
function amount(actual: unknown, expected: string): boolean {
  const text = typeof actual === 'string' ? actual : typeof actual === 'number' && Number.isSafeInteger(actual) ? String(actual) : null;
  if (text === null || text.length > 128 || /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.exec(text)?.[0] !== text) return false;
  const [whole, fraction = ''] = text.split('.');if (/[1-9]/u.test(fraction.slice(2))) return false;
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2)) === cents(expected);
}
function zeroDefault(value: unknown): boolean { return value === 0 || typeof value === 'string' && /^0(?:\.0+)?$/u.exec(value)?.[0] === value; }
function matchesInvoiceCell(row: ExpenseSnapshotRow, wanted: InvoiceLinkField, fields: InvoiceColumns): boolean {
  if (wanted.dataOptions) return blank(row.content) && optionId(row, fields) === wanted.dataOptions[0]!.optionId;
  if (row.dataOptions.length) return false;
  if (row.fieldId === fields.invoiceAmount.fieldId || row.fieldId === fields.faceAmount?.fieldId) return amount(row.content, wanted.content!);
  return row.content === wanted.content || (row.fieldId === fields.invoiceDate.fieldId &&
    (row.content === wanted.content + ' 00:00:00' || row.content === wanted.content + 'T00:00:00'));
}
function verifyNewRows(rows: readonly ExpenseSnapshotRow[], form: InvoiceLinkForm, fields: InvoiceColumns): void {
  const invoiceSubFormId = fields.invoice.subFormId;
  const defaults = new Map(fields.defaults.map(field => [field.fieldId, field]));
  const expected = new Map(form.dataDetails.map(row => [`${row.fieldId}:${row.dataIndex}`, row]));
  const actual = new Map<string, ExpenseSnapshotRow>();
  for (const row of rows) {
    if (row.subFormId !== invoiceSubFormId || row.dataIndex === null || Object.keys(row.extra).length) mismatch();
    const key = `${row.fieldId}:${row.dataIndex}`, wanted = expected.get(key);
    if (actual.has(key)) mismatch();actual.set(key, row);
    if (!wanted) {
      const unconfirmedAmount = row.fieldId === fields.invoiceAmount.fieldId && expected.has(`${fields.invoice.fieldId}:${row.dataIndex}`);
      const column = defaults.get(row.fieldId);
      if (row.dataOptions.length || (unconfirmedAmount || column?.componentKey === 'Money' ? !blank(row.content) && !zeroDefault(row.content)
        : !column || !blank(row.content))) mismatch();
      continue;
    }
    if (!matchesInvoiceCell(row, wanted, fields)) mismatch();
  }
  if ([...expected.keys()].some(key => !actual.has(key))) mismatch();
}

function findLinkedInvoiceIndex(rows: readonly ExpenseSnapshotRow[], invoice: InvoiceLinkInvoice, fields: InvoiceColumns): number {
  const matches = rows.filter(row => row.fieldId === fields.invoice.fieldId &&
    row.dataOptions.some(option => object(option) && option.optionId === invoice.infoId));
  if (matches.length !== 1 || optionId(matches[0]!, fields) !== invoice.infoId || matches[0]!.dataIndex === null) mismatch();
  return matches[0]!.dataIndex!;
}

function inspectReceptionRows(snapshot: ExpenseTargetSnapshot, input: InvoiceLinkInput, after: boolean): InvoiceLinkInspection {
  const fields = receptionColumns, subFormId = fields.invoice.subFormId;
  const rowConflict = () => error('OA_EXPENSE_INVOICE_LINK_ROW_CONFLICT',
    'The requested fee row is missing or contains a conflicting invoice or expense value. Read the draft and confirm the row before linking.');
  const feeRows = snapshot.rows.filter(row => row.subFormId === subFormId);
  const existingIndices = new Set(input.invoices.flatMap(invoice => invoice.dataIndex === undefined ? [] : [invoice.dataIndex]));
  const appendCount = input.invoices.length - existingIndices.size;
  const appended = new Set(input.invoices.flatMap(invoice =>
    after && invoice.dataIndex === undefined ? [findLinkedInvoiceIndex(feeRows, invoice, fields)] : []));
  const original = snapshot.rows.filter(row => row.subFormId !== subFormId || !appended.has(row.dataIndex!));
  let max = maxIndex(original, subFormId);
  if (max > Number.MAX_SAFE_INTEGER - appendCount) mismatch();
  const invoiceIndices = input.invoices.map(invoice => invoice.dataIndex ?? ++max);
  if (after && (appended.size !== appendCount || input.invoices.some((invoice, i) =>
      findLinkedInvoiceIndex(feeRows, invoice, fields) !== invoiceIndices[i]))) mismatch();

  const form = render(input, invoiceIndices, fields);
  const controlled = new Map(form.dataDetails.filter(cell => existingIndices.has(cell.dataIndex))
    .map(cell => [`${cell.fieldId}:${cell.dataIndex}`, cell]));
  const rowIds = invoiceIndices.filter(index => existingIndices.has(index)).map(index => {
    const cells = feeRows.filter(row => row.dataIndex === index);
    if (!cells.length) { if (after) mismatch(); rowConflict(); }
    return cells.find(row => row.rowId !== null)?.rowId ?? null;
  });
  const controlledRows = new Map(feeRows.filter(row => controlled.has(`${row.fieldId}:${row.dataIndex}`))
    .map(row => [`${row.fieldId}:${row.dataIndex}`, row]));
  if (after) {
    verifyNewRows(feeRows.filter(row => appended.has(row.dataIndex!)),
      { ...form, dataDetails: form.dataDetails.filter(cell => appended.has(cell.dataIndex)) }, fields);
  }
  const patch = form.dataDetails.filter(cell => {
    if (!existingIndices.has(cell.dataIndex)) return true;
    const row = controlledRows.get(`${cell.fieldId}:${cell.dataIndex}`);
    if (row && matchesInvoiceCell(row, cell, fields)) return false;
    if (after) mismatch();
    if (row && (row.dataOptions.length || (!blank(row.content) &&
        !(cell.fieldId === fields.invoiceAmount.fieldId && zeroDefault(row.content))))) rowConflict();
    return true;
  });
  if (!after && snapshot.rows.length + patch.filter(cell => !controlledRows.has(`${cell.fieldId}:${cell.dataIndex}`)).length +
      appendCount * (fields.defaults.length + 1) > 1000) mismatch();

  const preserved = original.filter(row => row.subFormId !== subFormId || !controlledRows.has(`${row.fieldId}:${row.dataIndex}`));
  const controlledExtras = [...controlledRows].filter(([, row]) => Object.keys(row.extra).length > 0)
    .map(([key, row]) => [key, row.extra]);
  const { targetRequestId, operatorId, workflowId, formId, formDataId } = snapshot;
  const preservedFingerprint = hashWriteInput({ contract, targetRequestId, operatorId, workflowId, formId, formDataId,
    module: 'workflow', rows: preserved, invoiceIndices, rowIds, controlledExtras });
  return { snapshot, form: { ...form, dataDetails: patch }, preservedFingerprint, invoiceIndices };
}

/** Append a new invoice tail, then reconstruct the exact original business snapshot on readback. */
export function inspectInvoiceLinkTarget(raw: unknown, rawInput: InvoiceLinkInput, operatorId: string,
  target: { workflowId: string; formId: string }, options: { after?: boolean; requireEditable?: boolean } = {}): InvoiceLinkInspection {
  const input = validateInvoiceLinkInput(rawInput);
  const fields = invoiceColumns(input.expenseType);
  const invoiceSubFormId = fields.invoice.subFormId;
  if (target.formId !== fields.formId) metadataInvalid();
  const snapshot = readExpenseTargetSnapshot(raw, input.targetRequestId, operatorId, target,
    { requireEditable: options.requireEditable ?? !options.after });
  assertKnownGroups(snapshot, fields);
  let invoiceIndices: number[], preserved = snapshot.rows;
  if (!options.after) {
    if (snapshot.revision !== input.expectedRevision) error('OA_EXPENSE_INVOICE_LINK_REVISION_MISMATCH', 'The expense revision changed before the invoice update.');
    const desiredIds = new Set(input.invoices.map(invoice => invoice.infoId));
    if (snapshot.rows.some(row => row.fieldId === fields.invoice.fieldId && row.dataOptions.some(option => object(option) && desiredIds.has(String(option.optionId))))) {
      error('OA_EXPENSE_INVOICE_ALREADY_LINKED', 'A requested invoice is already linked. Inspect the existing draft instead of appending it again.');
    }
  }
  if (input.expenseType === 'business-reception') return inspectReceptionRows(snapshot, input, options.after === true);
  if (!options.after) {
    const max = maxIndex(snapshot.rows, invoiceSubFormId);
    if (max > Number.MAX_SAFE_INTEGER - input.invoices.length || snapshot.rows.length + input.invoices.length * 7 > 1000) mismatch();
    invoiceIndices = input.invoices.map((_, i) => max + i + 1);
  } else {
    invoiceIndices = input.invoices.map(invoice => findLinkedInvoiceIndex(snapshot.rows, invoice, fields));
    const indices = new Set(invoiceIndices);if (indices.size !== input.invoices.length) mismatch();
    const appended = snapshot.rows.filter(row => row.subFormId === invoiceSubFormId && indices.has(row.dataIndex!));
    preserved = snapshot.rows.filter(row => row.subFormId !== invoiceSubFormId || !indices.has(row.dataIndex!));
    const max = maxIndex(preserved, invoiceSubFormId);
    if (max > Number.MAX_SAFE_INTEGER - input.invoices.length || invoiceIndices.some((index, i) => index !== max + i + 1)) mismatch();
    verifyNewRows(appended, render(input, invoiceIndices, fields), fields);
  }
  const form = render(input, invoiceIndices, fields);
  const preservedFingerprint = hashWriteInput({ contract, targetRequestId: snapshot.targetRequestId, operatorId: snapshot.operatorId,
    workflowId: snapshot.workflowId, formId: snapshot.formId, formDataId: snapshot.formDataId, module: 'workflow', rows: preserved });
  return { snapshot, form, preservedFingerprint, invoiceIndices };
}
