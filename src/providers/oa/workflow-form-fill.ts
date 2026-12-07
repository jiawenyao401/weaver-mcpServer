import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput,
  type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { oaDraftContext, oaDraftContextSchema, type OaDraftAction, type OaDraftContext } from './draft-execution.js';
import { blockedWorkflowMoneyFields } from './workflow-resolve-form.js';
import { resolveWorkflowDraftBinding } from './workflow-draft-binding.js';
import { oaFormUrl, oaFormUrlSchema, oaWorkflowWriteReceipt, oaWorkflowWriteReceiptSchema, type OaWorkflowWriteReceipt } from './form-url.js';
import type { FormFieldsResult } from './form.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { runExistingDraftAction } from './existing-draft-action.js';
import { assertExpenseWorkflowInScope } from './specialized-templates.js';
import type { OaClient, OaProfile } from './session.js';
import { workflowDraftFieldBinding } from './workflow-draft.js';
import { hasInvalidWorkflowFileIds, normalizedWorkflowFieldValue, readWorkflowFieldValue, sameWorkflowFieldValue, workflowAttachmentValueSchema, workflowFieldChoiceSchema, workflowFieldInputSchema,
  workflowFieldWire, verifyWorkflowFieldChoices, type WorkflowFieldValue } from './workflow-field-value.js';
import { inspectOaDraftState, readOaDraftRows, oaDraftFieldAssessmentSchema, type OaDraftFieldAssessment } from './workflow-draft-state.js';
import { saveOaWorkflowForm } from './workflow.js';
import { detailRowsInputSchema, planDetailChanges, validateDetailChanges, verifiedDetailFields, type DetailRowChange } from './workflow-detail-rows.js';

const operation = 'oa.workflow.form.fill';
const contract = 'oa-workflow-form-fill-v1';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const saveStep = 'save-form-data';
const idPattern = /^[1-9][0-9]{0,127}(?![\s\S])/u;
const idSchema = { type: 'string', pattern: idPattern.source };

interface FieldUpdate { fieldId: string; expected: WorkflowFieldValue | null; value: WorkflowFieldValue }
interface FillInput { workflowId: string; requestId: string; fields?: FieldUpdate[]; detailRows?: DetailRowChange[] }
interface FillResult {
  requestId: string; formUrl: string | null; fieldIds: string[]; saved: boolean; readback: 'not-run' | 'live' | 'cached';
  execution: PublicExecutionSummary | null; dryRun: boolean; oaContext: OaDraftContext | null;
  receipt: OaWorkflowWriteReceipt | null; draftAssessment: OaDraftFieldAssessment | null;
}

export const workflowFormFillInputSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'requestId'],
  anyOf: [{ required: ['fields'], properties: { fields: {} } }, { required: ['detailRows'], properties: { detailRows: {} } }],
  properties: { workflowId: idSchema, requestId: idSchema, detailRows: detailRowsInputSchema, fields: { type: 'array', minItems: 1, maxItems: 32, items: {
    type: 'object', additionalProperties: false, required: ['fieldId', 'expected', 'value'], properties: {
      fieldId: idSchema, expected: { anyOf: [{ type: 'string', minLength: 1, maxLength: 4096 }, workflowFieldChoiceSchema, workflowAttachmentValueSchema, { type: 'null' }] },
      value: workflowFieldInputSchema,
    },
  } } },
};
export const workflowFormFillOutputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'formUrl', 'fieldIds', 'saved', 'readback', 'execution', 'dryRun', 'oaContext'],
  properties: { requestId: idSchema, formUrl: oaFormUrlSchema, fieldIds: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: idSchema },
    detailReview: { type: 'array', maxItems: 32, items: { type: 'object', additionalProperties: false,
      required: ['subFormId', 'dataIndex', 'linkage', 'otherFieldIds'], properties: { subFormId: idSchema, dataIndex: { type: 'integer', minimum: 1 },
        linkage: { const: 'manual-review' }, otherFieldIds: { anyOf: [{ type: 'array', maxItems: 1000, items: idSchema }, { type: 'null' }] } } } },
    saved: { type: 'boolean' }, readback: { enum: ['not-run', 'live', 'cached'] },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, dryRun: { type: 'boolean' },
    receipt: oaWorkflowWriteReceiptSchema, draftAssessment: { anyOf: [oaDraftFieldAssessmentSchema, { type: 'null' }] },
    oaContext: { anyOf: [oaDraftContextSchema, { type: 'null' }] } },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<FillInput>(workflowFormFillInputSchema);

function invalidInput(): never {
  throw new CliError('OA_WORKFLOW_FORM_FILL_INPUT_INVALID', 'Provide distinct fields with exact old and new values.', { exitCode: 2 });
}
function invalidTarget(): never {
  throw new CliError('OA_WORKFLOW_FORM_FILL_TARGET_INVALID', 'OA did not return the requested editable draft, owned by the verified operator, with consistent form data.', { exitCode: 6 });
}
function changed(): never {
  throw new CliError('OA_WORKFLOW_FORM_FILL_PLAN_CHANGED', 'The OA form or its untouched values changed after preparation.', { exitCode: 6 });
}
function compare(left: string, right: string) { return left < right ? -1 : left > right ? 1 : 0; }

function inputOf(value: unknown): FillInput {
  if (!validate(value)) invalidInput();
  const fields = value.fields ?? [];
  if (new Set(fields.map(field => field.fieldId)).size !== fields.length ||
    fields.some(field => field.value === field.expected || hasInvalidWorkflowFileIds(field.value) || hasInvalidWorkflowFileIds(field.expected) ||
      typeof field.value === 'string' && (field.value.length > 4096 || /[\uD800-\uDFFF]/u.test(field.value)) ||
      typeof field.expected === 'string' && (field.expected.length > 4096 || /[\uD800-\uDFFF]/u.test(field.expected)))) invalidInput();
  const input = structuredClone(value);
  if (input.detailRows) {
    validateDetailChanges(input.detailRows, invalidInput);
    input.detailRows.sort((a,b) => compare(a.subFormId,b.subFormId) || a.dataIndex-b.dataIndex);
    for (const row of input.detailRows) row.fields.sort((a,b) => compare(a.fieldId,b.fieldId));
  }
  input.fields?.sort((left, right) => compare(left.fieldId, right.fieldId));
  for (const { value, expected } of input.fields ?? []) {
    if (typeof value !== 'string' && 'optionIds' in value) value.optionIds.sort();
    if (expected && typeof expected !== 'string' && 'optionIds' in expected) expected.optionIds.sort();
  }
  return input;
}

/** Preserve the original local execution digest for previously configured workflows. */
function executionBinding(profile: Pick<OaProfile, 'connection'>, workflowId: string, includeDetails: boolean) {
  const target = profile.connection.workflowDrafts?.find(item => item.workflowId === workflowId);
  if (!target) return { workflowId };
  return { ...workflowDraftFieldBinding(target), ...(includeDetails && target.detailFields && { detailFields: target.detailFields }) };
}

/** Exclude audit timestamps and browser query timing; bind every untouched business value and identity. */
function snapshot(draft: NonNullable<ReturnType<typeof inspectOaDraftState>>, metadata: FormFieldsResult['fields']) {
  const { form } = draft;
  const rows = readOaDraftRows(form, draft.rows, new Map(metadata.map(f => [f.fieldId, f.subFormId])), invalidTarget);
  const { dataDetails: _rows, createTime: _created, updateTime: _updated, ...header } = form;
  // OA hydrates browser options with request timing, not a stored business value.
  const browsers = new Set(metadata.filter(field => ['Workflow', 'EinvoiceComponent'].includes(field.componentKey ?? '')).map(field => field.fieldId));
  const stableRows = rows.map(cell => {
    if (!browsers.has(cell.fieldId) || !Array.isArray(cell.row.dataOptions)) return cell;
    return { ...cell, row: { ...cell.row, dataOptions: cell.row.dataOptions.map((option: unknown) => {
      if (!option || typeof option !== 'object' || Array.isArray(option) ||
        !('optionObj' in option) || !option.optionObj || typeof option.optionObj !== 'object' || Array.isArray(option.optionObj)) return option;
      const { costTimeInfo: _elapsed, ...optionObj } = option.optionObj as Record<string, unknown>;
      return { ...option, optionObj };
    }) } };
  });
  return { header, rows: stableRows };
}

function missingRequiredFields(fields: FormFieldsResult['fields'], allowed: ReadonlyMap<string, string>, rows: ReturnType<typeof snapshot>['rows']): string[] | null {
  const missing: string[] = [];
  const mainRows = new Map(rows.filter(row => row.subFormId === '-1').map(row => [row.fieldId, row.row]));
  for (const field of fields) {
    if (field.deleted === null || (field.deleted === false && field.required === null)) return null;
    if (field.deleted || !field.required) continue;
    if (field.subFormId !== '-1' || !allowed.has(field.fieldId) || field.componentKey !== allowed.get(field.fieldId)) return null;
    const row = mainRows.get(field.fieldId);
    let value: WorkflowFieldValue | null;
    try { value = readWorkflowFieldValue(field.componentKey, row, invalidTarget); }
    catch (error) {
      if (error instanceof CliError && error.code === 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID') return null;
      throw error;
    }
    if (value === null || (typeof value === 'string' && !value.trim())) missing.push(field.fieldId);
  }
  return missing;
}

async function preflight(client: OaClient, input: FillInput, after = false) {
  const operator = await verifyOaOperator(client);
  const raw = await readRequest(client, operator, input.requestId);
  const draft = inspectOaDraftState(raw, { requestId: input.requestId, workflowId: input.workflowId, operatorId: operator.operatorId });
  if (draft?.continuation !== 'editable') invalidTarget();
  const { target, metadata, reference } = await resolveWorkflowDraftBinding(client, operator, input.workflowId, draft.formId);
  const originalBinding = executionBinding(client.profile, input.workflowId, Boolean(input.detailRows));
  const allowed = new Map(target.fields.map(field => [field.fieldId, field.componentKey]));
  const mainFields = input.fields ?? [];
  for (const field of mainFields) {
    const component = allowed.get(field.fieldId);
    if (!component) {
      if ('fields' in originalBinding && originalBinding.fields.some(item => item.fieldId === field.fieldId)) {
        throw new CliError('OA_WORKFLOW_FORM_FILL_METADATA_INVALID', 'A previously configured field is no longer a supported editable main-form control.', { exitCode: 6 });
      }
      throw new CliError('OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED', 'OA does not expose this field as a supported editable main-form control.', { exitCode: 6 });
    }
    const next = normalizedWorkflowFieldValue(component, field.value);
    const previous = field.expected === null ? null : normalizedWorkflowFieldValue(component, field.expected);
    if (next === null || field.expected !== null && previous === null || sameWorkflowFieldValue(previous, next)) invalidInput();
  }
  const fields = [...metadata.fields].sort((left, right) => compare(left.fieldId, right.fieldId));
  const money = mainFields.map(field => field.fieldId).filter(id => allowed.get(id) === 'Money');
  if ((await blockedWorkflowMoneyFields(client, operator, target, money, fields, reference)).size) invalidTarget();
  const { header, rows } = snapshot(draft, fields);
  let remainingCellSlots = 1000 - rows.length;
  const changes = new Map(mainFields.map(field => [field.fieldId, field]));
  const mainPatch = [];
  for (const field of mainFields) {
    const found = rows.filter(row => row.fieldId === field.fieldId);
    const existing = found[0]?.row;
    if (found.length > 1 || (found[0] && found[0].subFormId !== '-1')) invalidTarget();
    if (!existing && --remainingCellSlots < 0) invalidTarget();
    const component = allowed.get(field.fieldId)!;
    const expected = after ? field.value : field.expected;
    const current = readWorkflowFieldValue(component, existing, invalidTarget);
    if (!sameWorkflowFieldValue(current, expected === null ? null : normalizedWorkflowFieldValue(component, expected))) {
      throw new CliError('OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH', 'The selected field differs from the bound value.', { exitCode: 6 });
    }
    if (typeof field.value !== 'string' && 'fileIds' in field.value) {
      const previous = field.expected && typeof field.expected !== 'string' && 'fileIds' in field.expected ? field.expected.fileIds : [];
      const next = field.value.fileIds;
      if (previous.some(id => !next.includes(id))) {
        throw new CliError('OA_WORKFLOW_FORM_FILL_ATTACHMENT_REMOVAL', 'Keep every existing file ID when appending documents.', { exitCode: 2 });
      }
      if (!after) {
        const additions = next.filter(id => !previous.includes(id));
        await verifyWorkflowFieldChoices(client, operator, component, field.fieldId, { fileIds: additions });
        const currentIds = current && typeof current !== 'string' && 'fileIds' in current ? current.fileIds : [];
        mainPatch.push(workflowFieldWire(field.fieldId, component, { fileIds: [...currentIds, ...additions] }));
      }
    } else if (!after) {
      await verifyWorkflowFieldChoices(client, operator, component, field.fieldId, field.value);
      mainPatch.push(workflowFieldWire(field.fieldId, component, field.value));
    }
  }
  const detail = input.detailRows && planDetailChanges(input.detailRows, rows, verifiedDetailFields(target.detailFields ?? [], fields), after, remainingCellSlots);
  const fingerprint = hashWriteInput({ contract, requestId: input.requestId, target: { ...originalBinding, formId: target.formId }, operatorId: operator.operatorId, fields, header,
    untouched: (detail?.untouched ?? rows).filter(row => !changes.has(row.fieldId)) });
  const draftAssessment: OaDraftFieldAssessment | null = after ? {
    workflowId: target.workflowId, formId: target.formId, continuation: 'editable',
    verifiedMainFieldIds: mainFields.map(field => field.fieldId),
    missingRequiredFieldIds: missingRequiredFields(fields, allowed, rows),
  } : null;
  const detailReview = input.detailRows?.map(({ subFormId, dataIndex, fields: supplied }) => {
    const changed = new Set(supplied.map(field => field.fieldId));
    const otherFieldIds = fields.filter(f => f.subFormId === subFormId && f.deleted !== true && !changed.has(f.fieldId)).map(f => f.fieldId);
    return { subFormId, dataIndex, linkage: 'manual-review', otherFieldIds };
  });
  return { operator, fingerprint, draftAssessment, detailReview,
    patch: { formId: target.formId, module: 'workflow', dataDetails: [...mainPatch, ...(detail?.patch ?? [])] } };
}

function readRequest(client: OaClient, operator: VerifiedOaOperator, requestId: string) {
  return client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId }) },
    { preserveNumbers: true, signal: client.budget.signal });
}

function result(action: OaDraftAction, input: FillInput, execution: PublicExecutionSummary | null, readback: FillResult['readback'],
  profile?: Omit<OaProfile, 'env'>, dryRun = false, observed?: Awaited<ReturnType<typeof preflight>>): FillResult {
  const saved = readback !== 'not-run';
  const formUrl = saved && action !== 'prepare' ? oaFormUrl(profile?.connection, input.requestId) : null;
  const fieldIds = [...new Set([...(input.fields ?? []), ...(input.detailRows ?? []).flatMap(row => row.fields)].map(field => field.fieldId))];
  return { requestId: input.requestId, formUrl, fieldIds, saved,
    ...(input.detailRows && { detailReview: observed?.detailReview ??
      input.detailRows.map(({ subFormId, dataIndex }) => ({ subFormId, dataIndex, linkage: 'manual-review', otherFieldIds: null })) }),
    receipt: oaWorkflowWriteReceipt(input.requestId, saved ? 'draft-saved' : null, formUrl, execution),
    draftAssessment: observed?.draftAssessment ?? null, readback, execution, dryRun, oaContext: profile ? oaDraftContext(profile) : null };
}

/** Patch supported fields on the operator's editable draft through the tracked OA write path. */
export async function runWorkflowFormFill(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string): Promise<FillResult> {
  const input = inputOf(value);
  return runExistingDraftAction({ operation, contract, step: saveStep, notDispatched: 'OA_WORKFLOW_FORM_FILL_NOT_DISPATCHED', changed,
    validateWriteTarget: assertExpenseWorkflowInScope,
    binding: (profile, workflowId) => executionBinding(profile, workflowId, Boolean(input.detailRows)), preflight,
    dispatch: (client, input, plan) => saveOaWorkflowForm(client, plan.operator, input.requestId, plan.patch),
    result: (action, input, execution, readback, profile, dryRun, observed) =>
      result(action, input, execution, readback, profile, dryRun, observed),
  }, action, input, context, executionId);
}
