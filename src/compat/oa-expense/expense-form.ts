import { Ajv } from 'ajv';
import { createHash } from 'node:crypto';
import { CliError } from '../../runtime/errors.js';
import type { FormFieldsResult } from '../../providers/oa/form.js';

import type { OaConnectionConfig } from '../../runtime/config.js';

import { expenseFormId } from '../../providers/oa/specialized-templates.js';

export { expenseFormId };

export function requireTravelExpenseBinding({ connection }: { connection: Pick<OaConnectionConfig, 'travelExpense'> }) {
  const target = connection.travelExpense;
  if (!target || target.formId !== expenseFormId) throw new CliError('OA_EXPENSE_BINDING_REQUIRED',
    'The OA profile lacks a verified travel expense binding.', { exitCode: 2,
      hint: 'Stop this workflow. Ask the configuration maintainer to verify the workflow and form pair for this environment.' });
  // Preserve the persisted target shape independently of the selected verification method.
  return Object.freeze({ workflowId: target.workflowId, formId: target.formId,
    ...(target.bindingRequestId === undefined ? {} : { bindingRequestId: target.bindingRequestId }) });
}
const incompleteDraftWarning = '本单为不完整草稿，尚未完成报销，不得据此提交';
const maxConfirmedNotesLength = 100 - incompleteDraftWarning.length - '；'.length;
export const expensePendingFacts = Object.freeze([
  '实际行程及起止时刻待核实',
  '票据归属、费用分类及可报金额待核实',
  '补贴政策及领取情况待核实',
  '收款人、开户行及账号待补充',
  '结构化发票记录及验真尚未完成',
  incompleteDraftWarning,
]);

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S',
  not: { pattern: '[\\u0000-\\u001F\\u007F]' } });
const dateSchema = { type: 'string', minLength: 10, maxLength: 10, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
export const expenseInputSchema = {
  type: 'object', additionalProperties: false,
  required: ['mode', 'travelerName', 'applicationDate', 'reason', 'destination', 'materials'],
  properties: {
    mode: { const: 'incomplete' }, travelerName: text(256), applicationDate: dateSchema,
    reason: text(2000), destination: text(256),
    fillApplicantOrganization: { const: true,
      description: 'Resolve and fill the configured OA applicant’s department and company. Use for new agent travel drafts.' },
    confirmedNotes: { ...text(maxConfirmedNotesLength), not: { pattern: '[\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029]' },
      description: 'Confirmed trip facts for the OA trip note, up to 77 UTF-16 code units. The incomplete-draft warning is appended.' },
    travelDates: { type: 'object', additionalProperties: false, required: ['start', 'end'],
      description: 'Confirmed inclusive trip date range. Omit when actual travel dates are unconfirmed.',
      properties: { start: dateSchema, end: dateSchema } },
    materials: { type: 'array', minItems: 0, maxItems: 10, uniqueItems: true,
      items: { type: 'object', additionalProperties: false, required: ['path', 'kind'],
        properties: { path: text(4096), kind: { enum: ['invoice', 'support'] }, sha256: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' } },
        if: { properties: { kind: { const: 'invoice' } } }, then: { properties: { sha256: false } } } },
  },
};
export interface ExpenseInput {
  mode: 'incomplete'; travelerName: string; applicationDate: string; reason: string; destination: string;
  confirmedNotes?: string;
  fillApplicantOrganization?: true;
  travelDates?: { start: string; end: string }; materials: { path: string; kind: 'invoice' | 'support'; sha256?: string }[];
}
export interface ExpenseField { fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string; type?: 'department' | 'subcompany' }[] }
export interface ExpenseForm { formId: typeof expenseFormId; module: 'workflow'; dataDetails: ExpenseField[] }
export interface ExpenseApplicantOrganization { departmentId: string; subcompanyId: string }

export const expenseApplicantOrganizationFields = Object.freeze({
  department: Object.freeze({ fieldId: '1253299610586439686', dataKey: 'sqbm', componentKey: 'Department', subFormId: '-1' } as const),
  subcompany: Object.freeze({ fieldId: '1261248478487396357', dataKey: 'sqdw', componentKey: 'Subcompany', subFormId: '-1' } as const),
});
const organizationFields = expenseApplicantOrganizationFields;

export const expenseFieldMappings = Object.freeze({
  applicant: { fieldId: '1253299610586439685', dataKey: 'sqr', componentKey: 'Employee', subFormId: '-1' },
  applicationDate: { fieldId: '1253299610586439687', dataKey: 'sqrq', componentKey: 'DateComponent', subFormId: '-1' },
  reason: { fieldId: '1253299610586439688', dataKey: 'ccsy', componentKey: 'Text', subFormId: '-1' },
  destination: { fieldId: '1302769739714297858', dataKey: 'mdd', componentKey: 'Text', subFormId: '-1' },
  attachments: { fieldId: '1253299885531455490', dataKey: 'fj', componentKey: 'FileComponent', subFormId: '-1' },
  traveler: { fieldId: '1253299885531455493', dataKey: 'ccr', componentKey: 'Employee', subFormId: '1253299885531455491' },
  pending: { fieldId: '1253301307157241868', dataKey: 'tssm', componentKey: 'Text', subFormId: '1253299885531455491' },
} as const);
for (const field of Object.values(expenseFieldMappings)) Object.freeze(field);
const selected = expenseFieldMappings;

const validate = new Ajv({ allErrors: true, strict: true }).compile<ExpenseInput>(expenseInputSchema);
function inputInvalid(): never {
  throw new CliError('OA_EXPENSE_INPUT_INVALID', 'The incomplete expense input or confirmed identities are invalid.', { exitCode: 2 });
}
function metadataInvalid(): never {
  throw new CliError('OA_EXPENSE_METADATA_INVALID', 'The live expense field metadata does not permit this incomplete draft.', { exitCode: 6 });
}
function mismatch(): never {
  throw new CliError('OA_EXPENSE_DRAFT_MISMATCH', 'The saved expense draft does not match its incomplete target.', { exitCode: 6 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function positiveId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value;
}
function validDate(value: string): boolean {
  if (value.startsWith('0000')) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function fileId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/u.exec(value)?.[0] === value;
}

/** The catalog and direct business callers use this same strict schema and date checks. */
export function validateExpenseInput(value: unknown): ExpenseInput {
  if (!validate(value) || !validDate(value.applicationDate) ||
    new Set(value.materials.map(item => item.path)).size !== value.materials.length) inputInvalid();
  const { confirmedNotes, travelDates } = value;
  if (travelDates !== undefined && (!validDate(travelDates.start) || !validDate(travelDates.end) || travelDates.start > travelDates.end)) inputInvalid();
  // JSON Schema length counts code points. OA limits the entire rendered Text field in UTF-16 units.
  if (confirmedNotes !== undefined && (confirmedNotes.length > maxConfirmedNotesLength ||
    Buffer.from(confirmedNotes, 'utf8').toString('utf8') !== confirmedNotes)) inputInvalid();
  return { mode: 'incomplete', travelerName: value.travelerName.normalize('NFC').trim().replace(/\s+/gu, ' '),
    applicationDate: value.applicationDate, reason: value.reason.normalize('NFC').trim(),
    destination: value.destination.normalize('NFC').trim(), ...(travelDates === undefined ? {} : { travelDates: { ...travelDates } }),
    ...(value.fillApplicantOrganization === true ? { fillApplicantOrganization: true as const } : {}),
    materials: value.materials.map(item => ({ ...item })), ...(confirmedNotes === undefined ? {} : { confirmedNotes }) };
}

/** Every live field must explicitly allow omission; the selected mappings are fixed. */
export function validateExpenseMetadata(value: FormFieldsResult, fillApplicantOrganization = false): string {
  if (!object(value) || value.formId !== expenseFormId || !Array.isArray(value.fields) ||
    value.fields.length < Object.keys(selected).length || value.fields.length > 1000) metadataInvalid();
  const nullableText = (item: unknown) => item === null || (typeof item === 'string' && item.length <= 256);
  const fields = value.fields.map(field => {
    if (!object(field) || !positiveId(field.fieldId) || !nullableText(field.dataKey) || !nullableText(field.componentKey) ||
      field.required !== false || field.deleted !== false ||
      (field.subFormId !== null && field.subFormId !== '-1' && !positiveId(field.subFormId))) metadataInvalid();
    return { fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey,
      required: false, deleted: false, subFormId: field.subFormId };
  });
  const byId = new Map(fields.map(field => [field.fieldId, field]));
  if (byId.size !== fields.length) metadataInvalid();
  const mappings = fillApplicantOrganization ? { ...selected, ...organizationFields } : selected;
  for (const expected of Object.values(mappings)) {
    const found = byId.get(expected.fieldId);
    if (!found || found.dataKey !== expected.dataKey || found.componentKey !== expected.componentKey || found.subFormId !== expected.subFormId) metadataInvalid();
  }
  fields.sort((left, right) => left.fieldId < right.fieldId ? -1 : left.fieldId > right.fieldId ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(['oa.travel-expense.incomplete:v1', expenseFormId, fields])).digest('hex');
}

function shortReason(value: ExpenseInput): string {
  const { travelDates, reason } = value;
  return travelDates === undefined ? reason : `用户提供日期范围：${travelDates.start}至${travelDates.end}；事由：${reason}`;
}

function draftNote(confirmedNotes: string | undefined): string {
  return confirmedNotes === undefined ? expensePendingFacts.join('；') : `${confirmedNotes}；${incompleteDraftWarning}`;
}

/** New plans reject unsupported text locally. Old input normalization remains available for recovery. */
export function validateExpenseTextLimits(input: ExpenseInput): void {
  const value = validateExpenseInput(input);
  if (shortReason(value).length > 100 || value.destination.length > 100) inputInvalid();
}

function organizationRows(organization: ExpenseApplicantOrganization): ExpenseField[] {
  return [
    { fieldId: organizationFields.department.fieldId, dataOptions: [{ optionId: organization.departmentId, type: 'department' }] },
    { fieldId: organizationFields.subcompany.fieldId, dataOptions: [{ optionId: organization.subcompanyId, type: 'subcompany' }] },
  ];
}

function buildForm(input: unknown, identities: { operatorId: string; travelerId: string }, uploadedFileIds: readonly string[], legacy: boolean,
  organization?: ExpenseApplicantOrganization): ExpenseForm {
  const value = validateExpenseInput(input);
  if ((value.fillApplicantOrganization === true) !== (organization !== undefined) ||
    (organization !== undefined && (!positiveId(organization.departmentId) || !positiveId(organization.subcompanyId) ||
      organization.departmentId === organization.subcompanyId))) inputInvalid();
  const pending = draftNote(value.confirmedNotes);
  let reason: string;
  if (legacy) {
    const { travelDates } = value;
    if (travelDates === undefined || value.confirmedNotes !== undefined || organization !== undefined) inputInvalid();
    reason = `被报销人：${value.travelerName}；用户提供日期范围：${travelDates.start}至${travelDates.end}；已知事由：${value.reason}；待补充声明：${pending}`;
  } else {
    validateExpenseTextLimits(value);
    reason = shortReason(value);
  }
  if (!object(identities) || Object.keys(identities).length !== 2 || !positiveId(identities.operatorId) || !positiveId(identities.travelerId) ||
    !Array.isArray(uploadedFileIds) || uploadedFileIds.length !== value.materials.length ||
    !uploadedFileIds.every(fileId) || new Set(uploadedFileIds).size !== uploadedFileIds.length) inputInvalid();
  return { formId: expenseFormId, module: 'workflow', dataDetails: [
    { fieldId: selected.applicant.fieldId, dataOptions: [{ optionId: identities.operatorId }] },
    ...(organization === undefined ? [] : organizationRows(organization)),
    { fieldId: selected.applicationDate.fieldId, content: value.applicationDate },
    { fieldId: selected.reason.fieldId, content: reason },
    { fieldId: selected.destination.fieldId, content: value.destination },
    ...(uploadedFileIds.length ? [{ fieldId: selected.attachments.fieldId, dataOptions: uploadedFileIds.map(optionId => ({ optionId })) }] : []),
    { fieldId: selected.traveler.fieldId, dataIndex: 1, dataOptions: [{ optionId: identities.travelerId }] },
    { fieldId: selected.pending.fieldId, dataIndex: 1, content: pending },
  ] };
}

/** Build six known fields and supplied support attachments; no itinerary, amount, account or invoice entity is fabricated. */
export function buildExpenseForm(input: unknown, identities: { operatorId: string; travelerId: string }, uploadedFileIds: readonly string[],
  organization?: ExpenseApplicantOrganization): ExpenseForm {
  return buildForm(input, identities, uploadedFileIds, false, organization);
}

/** Reconstruct v1 expectations for read-only recovery. New writes use buildExpenseForm. */
export function buildLegacyExpenseForm(input: unknown, identities: { operatorId: string; travelerId: string }, uploadedFileIds: readonly string[]): ExpenseForm {
  return buildForm(input, identities, uploadedFileIds, true);
}

const numericFields = new Set(['1253299610586439689', '1253300877710843914', '1253300877710843915',
  '1253300877710843916', '1253300877710843917', '1253300877710843918', '1253301307157241864',
  '1253301307157241865', '1253301307157241866', '1253301307157241867', '1266384292806893595', '1261249637910462469']);
const bankOrTimeFields = new Set(['1266384292806893592', '1266384292806893593', '1266384292806893594',
  '1253300757384650752', '1253300757384650754']);
type ReadField = { id: string; index: number | null; content: unknown; options: string[]; numeric: boolean };
function blank(value: unknown): boolean { return value === null || value === undefined || (typeof value === 'string' && !value.trim()); }
function zero(value: unknown): boolean {
  return value === 0 || (typeof value === 'string' && /^-?0(?:\.0+)?(?:[eE][+-]?[0-9]+)?$/u.exec(value)?.[0] === value);
}
function consistentId(values: unknown[]): string {
  const present = values.filter(value => value !== undefined && value !== null);
  if (!present.length || !present.every(positiveId) || new Set(present).size !== 1) mismatch();
  return present[0] as string;
}
function index(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (!positiveId(value)) mismatch();
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) mismatch();
  return value;
}
function readField(value: unknown): ReadField {
  if (!object(value) || (value.formField !== undefined && value.formField !== null && !object(value.formField))) mismatch();
  const meta = object(value.formField) ? value.formField : {};
  const id = consistentId([value.fieldId, meta.id]);
  const content = value.content ?? null;
  if (content !== null && !['string', 'number', 'boolean'].includes(typeof content)) mismatch();
  let source = value.dataOptions;
  if (source === undefined || source === null) source = [];
  if (object(source)) source = [source];
  if (!Array.isArray(source) || source.length > 1000) mismatch();
  const options = source.map(option => {
    if (!object(option) || !fileId(option.optionId)) mismatch();
    return option.optionId;
  });
  if (new Set(options).size !== options.length || (options.length > 0 && !blank(content))) mismatch();
  options.sort();
  return { id, index: index(value.dataIndex), content, options,
    numeric: !bankOrTimeFields.has(id) && (numericFields.has(id) || ['Money', 'NumberComponent'].includes(String(meta.componentKey ?? meta.type))) };
}
function rowKey(row: ReadField): string { return `${row.id}:${row.index ?? 'main'}`; }
function rows(value: unknown): Map<string, ReadField> {
  if (!Array.isArray(value) || value.length > 1000) mismatch();
  const result = new Map<string, ReadField>();
  for (const item of value) {
    const row = readField(item), key = rowKey(row);
    if (result.has(key)) mismatch();
    result.set(key, row);
  }
  return result;
}

function legacyNoticeTruncation(expected: unknown, actual: unknown): boolean {
  if (typeof expected !== 'string' || typeof actual !== 'string' || expected.length <= 100 ||
    actual.length !== 100 || actual !== expected.slice(0, 100)) return false;
  const marker = '；待补充声明：';
  const suffix = marker + expensePendingFacts.join('；');
  if (!expected.endsWith(suffix)) return false;
  const prefix = expected.slice(0, -suffix.length);
  // The saved prefix must include every user fact and the complete notice marker.
  // Using the full fixed suffix avoids mistaking the same words inside user facts for this boundary.
  if (prefix.length + marker.length > 100) return false;
  const match = /^被报销人：([^\u0000-\u001F\u007F]+)；用户提供日期范围：([0-9]{4}-[0-9]{2}-[0-9]{2})至([0-9]{4}-[0-9]{2}-[0-9]{2})；已知事由：([^\u0000-\u001F\u007F]+)$/u.exec(prefix);
  return match?.[0] === prefix && Boolean(match[1]!.trim()) && Boolean(match[4]!.trim()) &&
    validDate(match[2]!) && validDate(match[3]!) && match[2]! <= match[3]!;
}

/** Full target comparison. Success never promotes an incomplete draft into a complete reimbursement. */
export function verifyExpenseDraft(raw: unknown, target: { requestId: string; workflowId: string; form: ExpenseForm; confirmedNotes?: string;
  organization?: ExpenseApplicantOrganization },
  options: { allowLegacyRepeatedNoticeTruncation?: boolean } = {}): { serverDefaultsPresent: boolean; repeatedNoticeTruncated: boolean } {
  if (!object(target) || !positiveId(target.requestId) || !positiveId(target.workflowId) || !object(target.form) ||
    target.form.formId !== expenseFormId || target.form.module !== 'workflow') mismatch();
  const expected = rows(target.form.dataDetails);
  const attachmentKey = `${selected.attachments.fieldId}:main`;
  const orgRows = target.organization === undefined ? [] : organizationRows(target.organization);
  if (expected.size !== Object.keys(selected).length + orgRows.length - (expected.has(attachmentKey) ? 0 : 1)) mismatch();
  for (const row of orgRows) {
    const found = expected.get(`${row.fieldId}:main`);
    if (!found || found.options.length !== 1 || found.options[0] !== row.dataOptions![0]!.optionId || !positiveId(found.options[0])) mismatch();
  }
  for (const field of Object.values(selected)) {
    const found = expected.get(`${field.fieldId}:${field.subFormId === '-1' ? 'main' : 1}`);
    if (field.fieldId === selected.attachments.fieldId && !found) continue;
    if (!found) mismatch();
    if (field.componentKey === 'Employee' && (found.options.length !== 1 || !positiveId(found.options[0]))) mismatch();
    if (field.componentKey === 'FileComponent' && (found.options.length > 10 || !blank(found.content))) mismatch();
    if (['Text', 'DateComponent'].includes(field.componentKey) &&
      (found.options.length !== 0 || typeof found.content !== 'string' || blank(found.content))) mismatch();
  }
  if (expected.get(`${selected.pending.fieldId}:1`)?.content !== draftNote(target.confirmedNotes)) mismatch();
  if (!object(raw) || !object(raw.data) || !object(raw.data.workflowBaseInfo) || !object(raw.data.formData)) mismatch();
  const data = raw.data, base = data.workflowBaseInfo as Record<string, unknown>, form = data.formData as Record<string, unknown>;
  if (consistentId([base.requestId, data.requestId]) !== target.requestId || !positiveId(base.requestId) ||
    consistentId([base.workflowId, data.workflowId]) !== target.workflowId || !positiveId(base.workflowId)) mismatch();
  const applicant = expected.get(`${selected.applicant.fieldId}:main`)!.options[0];
  if (base.userId !== undefined && base.userId !== null && (!positiveId(base.userId) || base.userId !== applicant)) mismatch();
  if (form.form !== undefined && form.form !== null && !object(form.form)) mismatch();
  const nestedForm = object(form.form) ? form.form : {};
  if (consistentId([form.formId, nestedForm.id]) !== expenseFormId) mismatch();
  if (form.module !== undefined && form.module !== null && form.module !== 'workflow') mismatch();
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  const label = typeof status === 'string' ? status.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
  if (!['待提交', '草稿', 'draft', 'pending', 'pending submission'].includes(label)) mismatch();
  if (data.workflowRequestLogs !== undefined && data.workflowRequestLogs !== null) {
    if (!Array.isArray(data.workflowRequestLogs) || data.workflowRequestLogs.some(log => !object(log) ||
      (typeof log.logType === 'string' && log.logType.toUpperCase() === 'SUBMIT'))) mismatch();
  }
  const actual = rows(form.dataDetails);
  let repeatedNoticeTruncated = false;
  for (const [key, wanted] of expected) {
    const found = actual.get(key);
    if (!found || found.options.length !== wanted.options.length || found.options.some((id, i) => id !== wanted.options[i])) mismatch();
    if (key === attachmentKey) { if (!blank(found.content)) mismatch(); continue; }
    if (wanted.options.length === 0 && (typeof found.content !== 'string' || found.content !== wanted.content)) {
      if (options.allowLegacyRepeatedNoticeTruncation !== true || key !== `${selected.reason.fieldId}:main` ||
        !legacyNoticeTruncation(wanted.content, found.content)) mismatch();
      repeatedNoticeTruncated = true;
    }
  }
  let serverDefaultsPresent = false;
  const selectedIds = new Set<string>(Object.values(selected).map(field => field.fieldId));
  for (const [key, found] of actual) {
    if (expected.has(key)) continue;
    if (!expected.has(attachmentKey) && key === attachmentKey && found.options.length === 0 && blank(found.content)) continue;
    if (selectedIds.has(found.id) || found.options.length > 0) mismatch();
    if (blank(found.content)) continue;
    if (!found.numeric || !zero(found.content)) mismatch();
    serverDefaultsPresent = true;
  }
  return { serverDefaultsPresent, repeatedNoticeTruncated };
}
