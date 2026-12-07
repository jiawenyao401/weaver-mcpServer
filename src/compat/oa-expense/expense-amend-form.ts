import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { executionSummarySchema, hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema, type OaWorkflowWriteReceipt } from '../../providers/oa/form-url.js';
import { expenseCompleteFieldMappings } from './expense-complete-form.js';
import { receptionExpenseFormId, receptionExpenseWorkflowId, receptionInvoiceFields } from './reception-expense-fields.js';
import { expenseFieldMappings, expenseFormId } from './expense-form.js';
import { homeExpenseFieldMappings, homeExpenseFormId, homeExpenseWorkflowId } from './home-expense-form.js';

export const amendOperation = 'oa.expense.amend';
const contract = 'travel-expense-text-amend-v1';
const names = ['reason', 'destination'] as const;
export type ExpenseAmendField = typeof names[number];
export interface ExpenseAmendInput {
  targetRequestId: string;
  updates: Partial<Record<ExpenseAmendField, { expected: string; value: string }>>;
}
export interface ExpenseAmendResult {
  targetRequestId: string; formUrl: string | null; execution: PublicExecutionSummary | null; changedFields: ExpenseAmendField[];
  receipt: OaWorkflowWriteReceipt | null;
  amendmentObserved: boolean; preservedFieldsMatched: boolean | null;
  readback: 'not-run' | 'live' | 'cached'; businessComplete: false; dryRun: boolean;
}
const decimalId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*$' };
const changeSchema = { type: 'object', additionalProperties: false, required: ['expected', 'value'], properties: {
  expected: { type: 'string', maxLength: 4096 },
  value: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } },
} };
export const expenseAmendInputSchema = {
  type: 'object', additionalProperties: false, required: ['targetRequestId', 'updates'], properties: {
    targetRequestId: decimalId,
    updates: { type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 2,
      properties: { reason: changeSchema, destination: changeSchema } },
  },
};
export const expenseAmendOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'execution', 'changedFields', 'amendmentObserved', 'preservedFieldsMatched', 'readback', 'businessComplete', 'dryRun'],
  properties: { targetRequestId: decimalId, formUrl: oaFormUrlSchema, execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    receipt: oaWorkflowWriteReceiptSchema,
    changedFields: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { enum: names } },
    amendmentObserved: { type: 'boolean' }, preservedFieldsMatched: { type: ['boolean', 'null'] },
    readback: { enum: ['not-run', 'live', 'cached'] }, businessComplete: { const: false }, dryRun: { type: 'boolean' } },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<ExpenseAmendInput>(expenseAmendInputSchema);
function invalidInput(): never { throw new CliError('OA_EXPENSE_AMEND_INPUT_INVALID', 'Provide exact expected text and a different supported replacement for at least one expense text field.', { exitCode: 2 }); }
function invalidTarget(): never { throw new CliError('OA_EXPENSE_AMEND_TARGET_INVALID', 'OA did not return one supported expense target and complete field snapshot.', { exitCode: 6 }); }
function mismatch(): never { throw new CliError('OA_EXPENSE_AMEND_TEXT_MISMATCH', 'The expense text does not match the exact value bound to this amendment.', { exitCode: 6 }); }
function object(value: unknown): value is Record<string, unknown> {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).every(key => {
        const property = Object.getOwnPropertyDescriptor(value, key);
        return typeof key === 'string' && property?.enumerable === true && 'value' in property;
      });
  } catch { return false; }
}
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function exactUnicode(value: string): boolean { return Buffer.from(value, 'utf8').toString('utf8') === value; }

/** Expected text is a precondition, not text to normalize or send back to OA. */
export function validateAmendInput(value: unknown): ExpenseAmendInput {
  if (!validate(value) || !id(value.targetRequestId)) invalidInput();
  for (const name of names) {
    const update = value.updates[name];
    if (update && (update.expected.length > 4096 || update.value.length > 100 || update.expected === update.value ||
      !exactUnicode(update.expected) || !exactUnicode(update.value))) invalidInput();
  }
  return structuredClone(value);
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface JsonBudget { nodes: number; bytes: number }
function json(value: unknown, budget: JsonBudget, depth = 0): Json {
  if (++budget.nodes > 20000 || depth > 16) invalidTarget();
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value);
    if (!exactUnicode(value) || budget.bytes > 4 * 1024 * 1024) invalidTarget();
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) invalidTarget();
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 1000 || Reflect.ownKeys(value).length !== value.length + 1) invalidTarget();
    return Array.from({ length: value.length }, (_, index) => {
      const property = Object.getOwnPropertyDescriptor(value, String(index));
      if (!property || !('value' in property) || !property.enumerable) invalidTarget();
      return json(property.value, budget, depth + 1);
    });
  }
  if (!object(value)) invalidTarget();
  const entries = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(value).length !== Object.keys(entries).length || Object.keys(entries).length > 1000) invalidTarget();
  return Object.fromEntries(Object.entries(entries).map(([key, property]) => {
    if (!('value' in property) || !property.enumerable) invalidTarget();
    budget.bytes += Buffer.byteLength(key);
    if (budget.bytes > 4 * 1024 * 1024) invalidTarget();
    return [key, json(property.value, budget, depth + 1)];
  }));
}
function optionalObject(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (!object(value)) invalidTarget();
  return value;
}
function aliases(values: unknown[], required: boolean, subform = false): string | null {
  const present = values.filter(value => value !== undefined && value !== null);
  if (!present.length) { if (required) invalidTarget(); return null; }
  if (present.some(value => !id(value) && !(subform && value === '-1')) || new Set(present).size !== 1) invalidTarget();
  return present[0] as string;
}
function index(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    if (!id(value)) invalidTarget();
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalidTarget();
  return value;
}
export interface ExpenseSnapshotRow {
  fieldId: string; subFormId: string; dataIndex: number | null;
  detailId: string | null; rowId: string | null; formDataId: string | null;
  content: Json; dataOptions: Json[]; extra: Record<string, Json>;
}
const rowProperties = new Set(['id', 'detailId', 'rowId', 'fieldId', 'subFormId', 'subForm', 'dataIndex',
  'formData', 'formField', 'content', 'dataOptions', 'createTime', 'updateTime']);
function row(value: unknown, budget: JsonBudget, formDataId: string | null, invoiceField: { fieldId: string; subFormId: string }): ExpenseSnapshotRow {
  if (!object(value)) invalidTarget();
  const meta = optionalObject(value.formField), sub = optionalObject(value.subForm), fieldSub = optionalObject(meta?.subForm);
  const parent = optionalObject(value.formData);
  const fieldId = aliases([value.fieldId, meta?.id], true)!;
  const dataIndex = index(value.dataIndex);
  const subFormId = aliases([value.subFormId, sub?.id, meta?.subFormId, fieldSub?.id], false, true) ?? '-1';
  if ((dataIndex === null) !== (subFormId === '-1')) invalidTarget();
  const parentId = aliases([parent?.id], false);
  if (formDataId && parentId && formDataId !== parentId) invalidTarget();
  const detailId = aliases([value.id, value.detailId], false), rowId = aliases([value.rowId], false);
  const content = value.content === undefined ? null : json(value.content, budget);
  const source = value.dataOptions === undefined || value.dataOptions === null ? []
    : Array.isArray(value.dataOptions) ? value.dataOptions : [value.dataOptions];
  const dataOptions = json(source, budget) as Json[];
  const isInvoiceField = fieldId === invoiceField.fieldId && subFormId === invoiceField.subFormId;
  for (const option of dataOptions) {
    if (!object(option)) invalidTarget();
    if (isInvoiceField && object(option.optionObj) && typeof option.optionObj.costTimeInfo === 'string') {
      // OA regenerates this display timing for each invoice read.
      delete option.optionObj.costTimeInfo;
    }
  }
  const extra = Object.fromEntries(Object.entries(value).filter(([key]) => !rowProperties.has(key))
    .map(([key, part]) => [key, json(part, budget)]));
  return { fieldId, subFormId, dataIndex, detailId, rowId, formDataId: parentId, content, dataOptions, extra };
}
export interface ExpenseAmendInspection {
  beforeFingerprint: string; currentFingerprint: string;
  patch: { formId: typeof expenseFormId; module: 'workflow'; dataDetails: { fieldId: string; content: string }[] };
  changedFields: ExpenseAmendField[];
}

export interface ExpenseTargetSnapshot {
  targetRequestId: string; operatorId: string; workflowId: string; formId: string; formDataId: string | null;
  rows: ExpenseSnapshotRow[]; revision: string; statusLabel: string; statusCode: string | null;
  canEdit: boolean | null; logs: Record<string, Json>[];
}

export function expenseDraftPosition(snapshot: ExpenseTargetSnapshot) {
  if (snapshot.formId === receptionExpenseFormId) {
    const expenseRowIndices = [...new Set(snapshot.rows.flatMap(row =>
      row.subFormId === receptionInvoiceFields.invoice.subFormId && row.dataIndex !== null ? [row.dataIndex] : []))].sort((a, b) => a - b);
    return { revision: snapshot.revision, travelRowIndices: [], expenseRowIndices };
  }
  const traveler = snapshot.formId === homeExpenseFormId ? homeExpenseFieldMappings.reimbursee : expenseCompleteFieldMappings.traveler;
  const travelRowIndices = snapshot.rows.flatMap(row => {
    if (row.fieldId !== traveler.fieldId || row.subFormId !== traveler.subFormId || row.dataIndex === null || row.dataOptions.length !== 1) return [];
    const [employee] = row.dataOptions;
    return object(employee) && id(employee.optionId) && (employee.type == null || employee.type === 'user') ? [row.dataIndex] : [];
  });
  return { revision: snapshot.revision, travelRowIndices };
}

/** A creation receipt may prove the planned cells even when OA omits fields needed to identify a full revision. */
export function readDraftPosition(raw: unknown, requestId: string, operatorId: string, target: { workflowId: string; formId: string }) {
  try {
    return expenseDraftPosition(readExpenseTargetSnapshot(raw, requestId, operatorId, target));
  } catch (error) {
    if (error instanceof CliError && error.code === 'OA_EXPENSE_AMEND_TARGET_INVALID') return null;
    throw error;
  }
}

/** A shared full business projection for draft edits, completion and submission; no raw values are persisted. */
export function readExpenseTargetSnapshot(raw: unknown, targetRequestId: string, operatorId: string,
  target: { workflowId: string; formId: string }, options: { requireEditable?: boolean } = {}): ExpenseTargetSnapshot {
  if (!id(targetRequestId) || !id(operatorId) || !object(target) || !id(target.workflowId) || !object(raw) || !object(raw.data)) invalidTarget();
  const home = target.formId === homeExpenseFormId && target.workflowId === homeExpenseWorkflowId;
  const reception = target.formId === receptionExpenseFormId && target.workflowId === receptionExpenseWorkflowId;
  if (target.formId !== expenseFormId && !home && !reception) invalidTarget();
  const data = raw.data, base = optionalObject(data.workflowBaseInfo), form = optionalObject(data.formData);
  const nestedForm = optionalObject(form?.form);
  if (!base || !form || aliases([base.requestId, data.requestId], true) !== targetRequestId ||
    aliases([base.workflowId, data.workflowId], true) !== target.workflowId || base.userId !== operatorId ||
    aliases([form.formId, nestedForm?.id], true) !== target.formId || (form.module != null && form.module !== 'workflow')) invalidTarget();
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  const rawCode = object(base.flowStatus) ? base.flowStatus.code : null;
  if (rawCode != null && typeof rawCode !== 'string') invalidTarget();
  if (typeof status !== 'string' || !status.trim() || status.length > 256 ||
    (base.canEdit !== undefined && typeof base.canEdit !== 'boolean') || !Array.isArray(data.workflowRequestLogs) ||
    data.workflowRequestLogs.length > 1000 || data.workflowRequestLogs.some(log => !object(log) ||
      typeof log.logType !== 'string' || !log.logType.trim() || log.logType.length > 128)) invalidTarget();
  if (options.requireEditable ?? true) {
    const label = status.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
    if (base.canEdit !== true || (home || reception) && rawCode != null && rawCode !== '0' && rawCode !== '6' ||
      !['待提交', '草稿', 'draft', 'pending', 'pending submission'].includes(label) ||
      data.workflowRequestLogs.some(log => (log as Record<string, string>).logType!.trim().toUpperCase() === 'SUBMIT')) invalidTarget();
  }
  if (!Array.isArray(form.dataDetails) || !form.dataDetails.length || form.dataDetails.length > 1000) invalidTarget();
  const formDataId = aliases([form.id], false), budget = { nodes: 0, bytes: 0 };
  const invoiceField = reception ? receptionInvoiceFields.invoice : home ? homeExpenseFieldMappings.invoice : expenseCompleteFieldMappings.invoice;
  const rows = form.dataDetails.map(value => row(value, budget, formDataId, invoiceField));
  const fieldKeys = new Set<string>(), physicalRows = new Map<string, string>(), physicalIndexes = new Map<string, number | null>();
  const fieldSubforms = new Map<string, string>();
  for (const item of rows) {
    const key = `${item.fieldId}:${item.dataIndex ?? 'main'}`;
    if (fieldKeys.has(key)) invalidTarget();
    fieldKeys.add(key);
    if (fieldSubforms.has(item.fieldId) && fieldSubforms.get(item.fieldId) !== item.subFormId) invalidTarget();
    fieldSubforms.set(item.fieldId, item.subFormId);
    const rowKey = `${item.subFormId}:${item.dataIndex ?? 'main'}`;
    if (item.rowId !== null) {
      if (physicalRows.has(rowKey) && physicalRows.get(rowKey) !== item.rowId) invalidTarget();
      physicalRows.set(rowKey, item.rowId);
      const physicalKey = `${item.subFormId}:${item.rowId}`;
      if (physicalIndexes.has(physicalKey) && physicalIndexes.get(physicalKey) !== item.dataIndex) invalidTarget();
      physicalIndexes.set(physicalKey, item.dataIndex);
    }
  }
  const stableRows = [...rows].sort((a, b) => (a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0) || (a.dataIndex ?? 0) - (b.dataIndex ?? 0));
  const header = { targetRequestId, operatorId, workflowId: target.workflowId, formId: target.formId, formDataId, module: 'workflow' };
  return { ...header, rows: stableRows, revision: hashWriteInput({ contract: 'travel-expense-target-v1', ...header, rows: stableRows }),
    statusLabel: status, statusCode: rawCode == null ? null : rawCode, canEdit: base.canEdit === undefined ? null : base.canEdit as boolean,
    logs: json(data.workflowRequestLogs, { nodes: 0, bytes: 0 }) as Record<string, Json>[] };
}

/** The same full business projection checks preparation, fresh dispatch and read-only recovery. */
export function inspectAmendTarget(raw: unknown, rawInput: ExpenseAmendInput, operatorId: string,
  target: { workflowId: string; formId: string }, options: { after?: boolean; requireEditable?: boolean } = {}): ExpenseAmendInspection {
  const input = validateAmendInput(rawInput);
  const { rows, formDataId } = readExpenseTargetSnapshot(raw, input.targetRequestId, operatorId, target,
    { requireEditable: options.requireEditable ?? !options.after });
  const changedFields = names.filter(name => input.updates[name] !== undefined);
  const reverse = new Map<string, string>();
  for (const name of changedFields) {
    const mapping = expenseFieldMappings[name], found = rows.filter(item => item.fieldId === mapping.fieldId);
    const update = input.updates[name]!;
    if (found.length !== 1 || found[0]!.subFormId !== '-1' || found[0]!.dataIndex !== null || found[0]!.dataOptions.length) invalidTarget();
    if (found[0]!.content !== (options.after ? update.value : update.expected)) mismatch();
    reverse.set(mapping.fieldId, update.expected);
  }
  const projected = rows.map(item => ({ ...item,
    // A patched text record may be rewritten; unchanged records retain their physical proof.
    detailId: reverse.has(item.fieldId) ? null : item.detailId,
  })).sort((a, b) => (a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0) || (a.dataIndex ?? 0) - (b.dataIndex ?? 0));
  const header = { contract, targetRequestId: input.targetRequestId, operatorId, workflowId: target.workflowId,
    formId: target.formId, formDataId, module: 'workflow' };
  const currentFingerprint = hashWriteInput({ ...header, rows: projected });
  const beforeFingerprint = hashWriteInput({ ...header, rows: projected.map(item => reverse.has(item.fieldId)
    ? { ...item, content: reverse.get(item.fieldId)! } : item) });
  return { beforeFingerprint, currentFingerprint, changedFields,
    patch: { formId: expenseFormId, module: 'workflow', dataDetails: changedFields.map(name =>
      ({ fieldId: expenseFieldMappings[name].fieldId, content: input.updates[name]!.value })) } };
}
