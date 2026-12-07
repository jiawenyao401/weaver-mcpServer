const idPattern = /^[1-9][0-9]{0,127}(?![\s\S])/u;
const draftLabels = new Set(['待提交', '草稿', 'draft', 'pending submission']);

type DraftContinuation = 'editable' | 'blocked' | 'unverified';
export interface OaDraftAssessment {
  workflowId: string;
  formId: string;
  continuation: DraftContinuation;
}
export const oaDraftAssessmentSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'formId', 'continuation'],
  properties: { workflowId: { type: 'string', pattern: idPattern.source }, formId: { type: 'string', pattern: idPattern.source },
    continuation: { enum: ['editable', 'blocked', 'unverified'] } },
};
export interface OaDraftFieldAssessment extends OaDraftAssessment {
  missingRequiredFieldIds: string[] | null;
  verifiedMainFieldIds: string[];
}
export const oaDraftFieldAssessmentSchema = { ...oaDraftAssessmentSchema,
  required: [...oaDraftAssessmentSchema.required, 'missingRequiredFieldIds', 'verifiedMainFieldIds'], properties: { ...oaDraftAssessmentSchema.properties,
    verifiedMainFieldIds: { type: 'array', maxItems: 32, uniqueItems: true, items: { type: 'string', pattern: idPattern.source },
      description: '本次保存的主表输入中，已经逐项与 OA 实时回读值匹配的字段 ID。结合本次输入和 receipt 可直接报告已核实的字段、单号及链接。' },
    missingRequiredFieldIds: { anyOf: [{ type: 'array', maxItems: 1000, uniqueItems: true,
      items: { type: 'string', pattern: idPattern.source } }, { type: 'null' }] } } };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}
function consistentId(...values: unknown[]): string | null {
  const id = values.find(value => value != null);
  return typeof id === 'string' && idPattern.test(id) && values.every(value => value == null || value === id) ? id : null;
}

/** Confirm the owned draft separately from proof that OA currently allows editing it. */
export function inspectOaDraftState(raw: unknown, expected: { requestId: string; operatorId: string; workflowId?: string; formId?: string }):
  (OaDraftAssessment & { form: Record<string, unknown>; rows: unknown[] }) | null {
  if (!record(raw) || !record(raw.data)) return null;
  const { workflowBaseInfo: base, formData: form, workflowRequestLogs: logs } = raw.data;
  if (!record(base) || !record(form) || (form.form != null && !record(form.form)) || (form.module != null && form.module !== 'workflow')) return null;
  const requestId = consistentId(base.requestId, raw.data.requestId);
  const workflowId = consistentId(base.workflowId, raw.data.workflowId);
  const formId = consistentId(form.formId, record(form.form) ? form.form.id : undefined);
  if (requestId !== expected.requestId || base.userId !== expected.operatorId || !workflowId || !formId ||
    (expected.workflowId !== undefined && workflowId !== expected.workflowId) || (expected.formId !== undefined && formId !== expected.formId)) return null;

  const state = record(base.flowStatus) ? base.flowStatus : { desc: base.flowStatus };
  const code = typeof state.code === 'number' ? String(state.code) : state.code;
  // Match the draft code candidates already used by first submission. A code alone cannot prove a draft.
  const draftCode = code === '0' || code === '6';
  if (code != null && !draftCode) return null;
  if (typeof state.desc !== 'string' || state.desc.length > 256 || !Array.isArray(form.dataDetails) || form.dataDetails.length > 1000) return null;
  const label = state.desc.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
  if (!draftLabels.has(label) && !(draftCode && label === 'pending')) return null;

  let validLogs = false;
  if (logs != null) {
    if (!Array.isArray(logs) || logs.length > 1000 || logs.some(log => !record(log) ||
      (typeof log.logType === 'string' && log.logType.trim().toUpperCase() === 'SUBMIT'))) return null;
    validLogs = logs.every(log => typeof log.logType === 'string' && log.logType.length <= 128 && Boolean(log.logType.trim()));
  }
  const continuation = base.canEdit === false ? 'blocked' : base.canEdit === true && validLogs ? 'editable' : 'unverified';
  return { workflowId, formId, continuation, form, rows: form.dataDetails };
}

/** Normalize the location of every cell, including OA-created rows outside the writable fields. */
export function readOaDraftRows(form: Record<string, unknown>, details: unknown[], subforms: ReadonlyMap<string, string | null>,
  invalid: () => never) {
  function part(value: unknown) { return value == null ? undefined : record(value) ? value : invalid(); }
  function alias(values: unknown[], main = false): string | null {
    const present = values.filter(v => v != null);
    if (!present.length) return null;
    const first = present[0];
    if (typeof first !== 'string' || !(idPattern.test(first) || main && first === '-1') || present.some(v => v !== first)) invalid();
    return first;
  }
  const formDataId = alias([form.id]);
  const cells = new Set<string>(), physicalRows = new Map<string, string>(), logicalRows = new Map<string, string>();
  return details.map(value => {
    if (!record(value)) return invalid();
    const field = part(value.formField), subform = part(value.subForm), fieldSubform = part(field?.subForm);
    const fieldId = alias([value.fieldId, field?.id]);
    if (!fieldId) return invalid();
    const subFormId = alias([value.subFormId, subform?.id, field?.subFormId, fieldSubform?.id, subforms.get(fieldId)], true) ?? '-1';
    const index = value.dataIndex ?? null;
    if ((index === null) !== (subFormId === '-1') ||
      index !== null && (typeof index !== 'string' || !/^[1-9][0-9]{0,15}(?![\s\S])/u.test(index))) return invalid();
    const parent = alias([part(value.formData)?.id]);
    if (parent && formDataId && parent !== formDataId) return invalid();
    alias([value.id, value.detailId]);
    const rowId = alias([value.rowId, value.rowid]);
    if (rowId && index !== null) {
      const logical = subFormId + ':' + index, physical = subFormId + ':' + rowId;
      if (physicalRows.has(logical) && physicalRows.get(logical) !== rowId ||
          logicalRows.has(physical) && logicalRows.get(physical) !== index) return invalid();
      physicalRows.set(logical, rowId);
      logicalRows.set(physical, index);
    }
    const key = fieldId + ':' + (index ?? 'main');
    if (cells.has(key)) return invalid();
    cells.add(key);
    const { createTime: _created, updateTime: _updated, ...row } = value;
    return { key, fieldId, subFormId, row };
  }).sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
}

export function isWorkflowDraftDate(value: string): boolean {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}(?![\s\S])/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
/** An amount-only patch cannot verify or preserve an explicit currency or other Money extension. */
export function plainWorkflowMoney(row: Record<string, unknown> | undefined): boolean {
  const extra = row?.extendParams;
  const options = row?.dataOptions;
  return row?.moneyType == null && (extra == null || record(extra) && Object.keys(extra).length === 0) &&
    (options == null || Array.isArray(options) && options.length === 0);
}

export function isWorkflowTextarea(component: string | null) {
  return component === 'TextArea' || component === 'Textarea';
}

const markup = /<!--[\s\S]*?-->|<!doctype\s|<\/?[a-z][a-z0-9:-]*(?:\s[^<>]*?)?\/?>/iu;

/** Null is an empty cell. Undefined means that a plain-text patch cannot represent the stored cell. */
export function workflowTextareaContent(row: Record<string, unknown> | undefined): string | null | undefined {
  const nested = row?.dataText;
  if (nested != null && (!record(nested) || Object.keys(nested).some(key => key !== 'content' && key !== 'richContent'))) return undefined;
  let text: string | null = null;
  for (const value of [row?.content, nested?.content, nested?.richContent]) {
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || markup.test(value)) return undefined;
    const normalized = workflowScalarValue('TextArea', value, true);
    if (normalized === null || (text !== null && text !== normalized)) return undefined;
    text = normalized;
  }
  return text;
}

/** Comparable value for native scalar controls. Keep textarea line breaks and compare decimal values exactly. */
export function workflowScalarValue(component: string | null, value: string, fromOa = false): string | null {
  if (isWorkflowTextarea(component)) {
    if (value.length > 4096 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) || (!fromOa && markup.test(value))) return null;
    return value.replace(/\r\n?/gu, '\n');
  }
  if (!fromOa && (value.length > 100 || /[\u0000-\u001f\u007f]/u.test(value))) return null;
  if (component === 'Text') return value;
  if (component === 'DateComponent') {
    const date = fromOa ? value.replace(/[ T]00:00:00$/u, '') : value;
    return isWorkflowDraftDate(date) ? date : null;
  }
  if ((component !== 'NumberComponent' && component !== 'Money') || value.length > 4096 ||
    !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?![\s\S])/u.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const significant = fraction.replace(/0+$/u, '');
  return significant ? whole + '.' + significant : whole === '-0' ? '0' : whole!;
}
