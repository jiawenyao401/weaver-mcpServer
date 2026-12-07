import { CliError } from '../../runtime/errors.js';
import type { VerifiedOaOperator } from './identity.js';
import { organizationById } from './organization.js';
import { OaPersonResolver } from './person.js';
import type { OaClient } from './session.js';
import { isWorkflowTextarea, plainWorkflowMoney, workflowScalarValue, workflowTextareaContent } from './workflow-draft-state.js';
import { readWorkflowFieldOptions } from './workflow-field-options.js';
import { oaFileIdSchema, readOaFileInfo } from './file-read.js';
import { isOaFileId } from './transport.js';

export type WorkflowAttachmentValue = { fileIds: string[] };
export type WorkflowFieldValue = string | { optionIds: string[] } | WorkflowAttachmentValue;
const idPattern = /^(0|[1-9][0-9]{0,18})(?![\s\S])/u;
const maxFiles = 32;
export const workflowAttachmentValueSchema = { type: 'object', additionalProperties: false, required: ['fileIds'],
  properties: { fileIds: { type: 'array', minItems: 1, maxItems: maxFiles, uniqueItems: true, items: oaFileIdSchema } } };
export const workflowFieldChoiceSchema = { type: 'object', additionalProperties: false, required: ['optionIds'],
  properties: { optionIds: { type: 'array', minItems: 1, maxItems: 32, uniqueItems: true,
    items: { type: 'string', pattern: idPattern.source } } } };
export const workflowFieldInputSchema = { anyOf: [workflowFieldChoiceSchema, workflowAttachmentValueSchema,
  { type: 'string', minLength: 1, maxLength: 4096, pattern: '\\S', not: { pattern: '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]' } }] };
const organizationType = (component: string) => component === 'Department' ? 'department'
  : component === 'Subcompany' ? 'subcompany' : undefined;
const choiceComponents = new Set(['Select', 'RadioBox', 'CheckBox', 'Employee', 'Department', 'Subcompany']);
const referenceType = (component: string) => component === 'Employee' ? 'user' : organizationType(component);

export function hasInvalidWorkflowFileIds(value: WorkflowFieldValue | null) {
  return value !== null && typeof value !== 'string' && 'fileIds' in value && !value.fileIds.every(isOaFileId);
}

function canonicalIds(component: string, ids: unknown[]): string[] | null {
  const seen = new Set<string>();
  if (!ids.length || ids.length > 32 || (ids.length !== 1 && component !== 'CheckBox')) return null;
  for (const id of ids) {
    if (typeof id !== 'string' || !idPattern.test(id) || BigInt(id) > 9223372036854775807n ||
      (referenceType(component) && id === '0') || seen.has(id)) return null;
    seen.add(id);
  }
  return [...seen].sort();
}

export function normalizedWorkflowFieldValue(component: string | null, value: WorkflowFieldValue): WorkflowFieldValue | null {
  if (typeof value === 'string') return workflowScalarValue(component, value);
  if ('fileIds' in value) return component === 'FileComponent' ? attachmentValue(value.fileIds) ?? null : null;
  if (!component || !choiceComponents.has(component)) return null;
  const ids = canonicalIds(component, value.optionIds);
  return ids && { optionIds: ids };
}

function attachmentValue(ids: unknown[]): WorkflowAttachmentValue | undefined {
  if (ids.length < 1 || ids.length > maxFiles || !ids.every(isOaFileId) || new Set(ids).size !== ids.length) return undefined;
  return { fileIds: ids };
}

/** Undefined means the server supplied a value this operation cannot safely interpret. */
export function readWorkflowAttachmentValue(row: Record<string, unknown> | undefined): WorkflowAttachmentValue | null | undefined {
  if (row?.content != null && row.content !== '') return undefined;
  const options = row?.dataOptions;
  const list = options == null ? [] : Array.isArray(options) ? options : [options];
  if (!list.length) return null;
  return attachmentValue(list.map(option => {
    if (!option || typeof option !== 'object' || Array.isArray(option) || (option.type != null && option.type !== 'file')) return undefined;
    return option.optionId;
  }));
}

export function readWorkflowFieldValue(component: string | null, row: Record<string, unknown> | undefined,
  invalid: () => never): WorkflowFieldValue | null {
  if (component === 'FileComponent') {
    const value = readWorkflowAttachmentValue(row);
    return value === undefined ? invalid() : value;
  }
  const options = row?.dataOptions;
  if (component === 'Money' && !plainWorkflowMoney(row)) invalid();
  if (component && choiceComponents.has(component)) {
    // E10 may return a single selected option as an object on detail reads.
    const list = options == null ? [] : Array.isArray(options) ? options : [options];
    if (!list.length) return row?.content == null || row.content === '' ? null : invalid();
    const type = referenceType(component);
    const ids = canonicalIds(component, list.map(option => {
      if (!option || typeof option !== 'object' || Array.isArray(option) || (type && option.type != null && type !== option.type)) invalid();
      return option.optionId;
    }));
    return ids ? { optionIds: ids } : invalid();
  }
  if (options != null && (!Array.isArray(options) || options.length)) invalid();
  if (isWorkflowTextarea(component)) {
    const text = workflowTextareaContent(row);
    return text === undefined ? invalid() : text;
  }
  if (row?.content == null || row.content === '') return null;
  if (typeof row.content !== 'string' || row.content.length > 4096) return invalid();
  return workflowScalarValue(component, row.content, true) ?? invalid();
}

export function sameWorkflowFieldValue(left: WorkflowFieldValue | null, right: WorkflowFieldValue | null) {
  if (left === null || right === null || typeof left === 'string' || typeof right === 'string') return left === right;
  if ('fileIds' in left || 'fileIds' in right) {
    return 'fileIds' in left && 'fileIds' in right && left.fileIds.length === right.fileIds.length &&
      left.fileIds.every(id => right.fileIds.includes(id));
  }
  return left.optionIds.length === right.optionIds.length && left.optionIds.every((id, i) => id === right.optionIds[i]);
}

export function workflowFieldWire(fieldId: string, component: string, value: WorkflowFieldValue) {
  if (typeof value === 'string') return { fieldId, content: value };
  if ('fileIds' in value) return { fieldId, dataOptions: value.fileIds.map(optionId => ({ optionId })) };
  const type = referenceType(component);
  return { fieldId, dataOptions: [...value.optionIds].sort().map(optionId => ({ optionId, ...(type && { type }) })) };
}

/** Recheck the selected IDs under the same operator before each planned write. */
export async function verifyWorkflowFieldChoices(client: OaClient, operator: VerifiedOaOperator, component: string,
  fieldId: string, value: WorkflowFieldValue): Promise<void> {
  if (typeof value === 'string') return;
  if ('fileIds' in value) {
    const { items, missingFileIds } = await readOaFileInfo(client, operator, { fileIds: value.fileIds, module: 'document' });
    if (missingFileIds.length || items.some(item => item.module !== 'document')) {
      throw new CliError('OA_WORKFLOW_FILE_UNAVAILABLE', 'The selected OA document is missing or is not readable by the current operator.', { exitCode: 6 });
    }
    return;
  }
  const denied = () => new CliError('OA_WORKFLOW_FIELD_CHOICE_UNAVAILABLE', 'The selected IDs could not be verified for this field.', { exitCode: 6 });
  const [id] = value.optionIds;
  operator.query();
  if (component === 'Employee') {
    await new OaPersonResolver({ request: (req, options) => client.request(req, { ...options, rejectUnsafeIntegers: true }) })
      .resolve({ id: id! }, { signal: client.budget.signal });
  } else if (organizationType(component)) {
    if (!(await organizationById(client, id!, organizationType(component)!))) throw denied();
  } else {
    const found = new Set<string>();
    let expectedTotal: number | undefined;
    let page: number | null = 1;
    while (page !== null) {
      const result = await readWorkflowFieldOptions(client, operator, { fieldId, page, pageSize: 100 });
      if (result.total > 10000 || (expectedTotal !== undefined && result.total !== expectedTotal)) throw denied();
      expectedTotal = result.total;
      for (const item of result.items) {
        if (found.has(item.optionId)) throw denied();
        found.add(item.optionId);
      }
      page = result.nextPage;
    }
    if (value.optionIds.some(selected => !found.has(selected))) throw denied();
  }
  operator.query();
}
