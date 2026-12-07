import { Ajv } from 'ajv';
import type { OaConnectionConfig, OaWorkflowDraftPolicy } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput } from '../../runtime/write-execution.js';
import { oaDraftContextSchema, runOaDraft, type OaDraftAction, type OaDraftDefinition } from './draft-execution.js';
import { blockedWorkflowMoneyFields, verifyGenericDraftBinding } from './workflow-resolve-form.js';
import { resolveWorkflowDraftBinding } from './workflow-draft-binding.js';
import { workflowInitiatorDefaults } from './workflow-initiator-defaults.js';
import { readWorkflowFormInfoSections } from './workflow-form-info.js';
import type { OaClient } from './session.js';
import { assertExpenseWorkflowInScope } from './specialized-templates.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema } from './form-url.js';
import { OaFormReader, type FormFieldsResult } from './form.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { inspectOaDraftState, readOaDraftRows, oaDraftFieldAssessmentSchema, type OaDraftFieldAssessment } from './workflow-draft-state.js';
import { hasInvalidWorkflowFileIds, normalizedWorkflowFieldValue, readWorkflowAttachmentValue, readWorkflowFieldValue, sameWorkflowFieldValue, workflowFieldInputSchema,
  workflowFieldWire, verifyWorkflowFieldChoices, type WorkflowFieldValue } from './workflow-field-value.js';

export { isWorkflowDraftDate, workflowScalarValue } from './workflow-draft-state.js';

const operation = 'oa.workflow.draft.create';
const contract = 'oa-workflow-draft-v4';
const liveBindingContract = 'oa-workflow-draft-v3';
const legacyContract = ['oa-workflow-draft-v1', 'oa-workflow-draft-v2', liveBindingContract];
const idSchema = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
type InputField = { fieldId: string; value: WorkflowFieldValue };
interface WorkflowDraftInput { workflowId: string; fields: InputField[]; allowIncomplete?: true }
type LifecycleInput = WorkflowDraftInput & { materials: [] };

export const workflowDraftCreateInputSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'fields'],
  properties: {
    workflowId: idSchema,
    allowIncomplete: { const: true },
    fields: { type: 'array', maxItems: 32, items: {
      type: 'object', additionalProperties: false, required: ['fieldId', 'value'],
      properties: { fieldId: idSchema, value: workflowFieldInputSchema },
    } },
  },
  anyOf: [{ type: 'object', required: ['allowIncomplete'], properties: { allowIncomplete: { const: true } } },
    { type: 'object', properties: { fields: { type: 'array', minItems: 1 } } }],
};

export const workflowDraftCreateOutputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'formUrl', 'draftSaved', 'readback', 'execution', 'dryRun', 'oaContext'],
  properties: {
    requestId: { anyOf: [idSchema, { type: 'null' }] }, draftSaved: { type: 'boolean' },
    readback: { enum: ['not-run', 'live', 'cached'] }, execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    dryRun: { type: 'boolean' }, formUrl: oaFormUrlSchema, oaContext: { anyOf: [oaDraftContextSchema, { type: 'null' }] },
    receipt: oaWorkflowWriteReceiptSchema, draftAssessment: { anyOf: [oaDraftFieldAssessmentSchema, { type: 'null' }] },
  },
};

const validate = new Ajv({ strict: true }).compile<WorkflowDraftInput>(workflowDraftCreateInputSchema);
function invalid(): never {
  throw new CliError('OA_WORKFLOW_DRAFT_INPUT_INVALID', 'Provide an explicit workflow and distinct field IDs with supported values.', { exitCode: 2 });
}
function metadataInvalid(): never {
  throw new CliError('OA_WORKFLOW_DRAFT_METADATA_INVALID', 'The live form does not establish a supported main-form field.', { exitCode: 6 });
}
function mismatch(): never {
  throw new CliError('OA_WORKFLOW_DRAFT_READBACK_MISMATCH', 'OA did not return the same owned draft with all expected field values.', { exitCode: 6 });
}
// Enabling first submission alone must not invalidate an existing create or fill execution.
export function workflowDraftFieldBinding({ firstSubmitNodeId: _node, detailFields: _detailFields, ...binding }: OaWorkflowDraftPolicy) {
  return binding;
}
function historicalBinding(connection: OaConnectionConfig, workflowId: string) {
  const target = connection.workflowDrafts?.find(candidate => candidate.workflowId === workflowId);
  return target && workflowDraftFieldBinding(target);
}
function byFieldId(left: { fieldId: string }, right: { fieldId: string }): number {
  return left.fieldId < right.fieldId ? -1 : left.fieldId > right.fieldId ? 1 : 0;
}

function checkFields(metadata: FormFieldsResult, configured: readonly { fieldId: string; componentKey: string }[], input: WorkflowDraftInput) {
  const live = new Map(metadata.fields.map(field => [field.fieldId, field]));
  const allowed = new Map(configured.map(field => [field.fieldId, field.componentKey]));
  const selected = new Set(input.fields.map(field => field.fieldId));
  for (const { fieldId, value } of input.fields) {
    const component = allowed.get(fieldId);
    if (!component) throw new CliError('OA_WORKFLOW_DRAFT_FIELD_NOT_ALLOWED', 'OA metadata does not expose a writable main-form field with a supported control for this ID.', { exitCode: 6 });
    if (normalizedWorkflowFieldValue(component, value) === null) invalid();
  }
  for (const [fieldId, component] of allowed) {
    const actual = live.get(fieldId);
    if (!actual || actual.deleted !== false || actual.subFormId !== '-1' || actual.componentKey !== component) metadataInvalid();
  }
  const missingRequiredFieldIds: string[] = [];
  for (const field of metadata.fields) {
    if (!input.allowIncomplete && (field.deleted === null || (field.deleted === false && field.required === null))) metadataInvalid();
    if (field.deleted !== false || field.required !== true || selected.has(field.fieldId)) continue;
    if (!allowed.has(field.fieldId) && !input.allowIncomplete) {
      throw new CliError('OA_WORKFLOW_DRAFT_REQUIRED_FIELD_UNSUPPORTED', 'The live form requires a field outside the supported draft controls.',
        { exitCode: 6, hint: `Unsupported required field ID: ${field.fieldId}.` });
    }
    missingRequiredFieldIds.push(field.fieldId);
  }
  missingRequiredFieldIds.sort();
  if (missingRequiredFieldIds.length && !input.allowIncomplete) {
    throw new CliError('OA_WORKFLOW_DRAFT_REQUIRED_FIELDS_MISSING', 'Provide the required values or explicitly allow an incomplete draft save.',
      { exitCode: 2, hint: `Missing required field IDs: ${missingRequiredFieldIds.join(', ')}.` });
  }
  return { live, allowed, missingRequiredFieldIds };
}

async function verifyDraft(client: OaClient, operator: VerifiedOaOperator, raw: unknown,
  target: { requestId: string; workflowId: string; formId: string; operatorId: string },
  expected: readonly InputField[], { live, allowed, missingRequiredFieldIds }: ReturnType<typeof checkFields>): Promise<OaDraftFieldAssessment> {
  const draft = inspectOaDraftState(raw, target);
  if (!draft) mismatch();

  const pending = new Map(expected.map(field => [field.fieldId, field.value]));
  const missing = new Set(missingRequiredFieldIds);
  let fullyAssessed = ![...live.values()].some(field => field.deleted === null || (field.deleted === false && field.required === null));
  const subforms = new Map(Array.from(live, ([id, definition]) => [id, definition.subFormId]));
  const rows = readOaDraftRows(draft.form, draft.rows, subforms, mismatch);
  const extra = rows.filter(cell => !live.has(cell.fieldId));
  if (extra.length) {
    // OA may materialize a generated number or display-only cell missing from getFieldById.
    // Verify its actual form and section without treating the generated value as an input.
    const detail = extra.some(cell => cell.subFormId !== '-1');
    const { mainForms, mainFields, detailFields } = await readWorkflowFormInfoSections(client, operator, { workflowId: target.workflowId,
      needMainFormInfo: true, needMainFieldInfo: true, needDetailFormInfo: detail, needDetailFieldInfo: detail });
    const enabled = mainForms?.filter(form => form.module === 'workflow' && form.state === '启用');
    if (enabled?.length !== 1 || enabled[0]?.formId !== target.formId) mismatch();
    const definitions = new Map([...(mainFields ?? []), ...(detailFields ?? [])].map(field => [field.fieldId, field]));
    for (const cell of extra) {
      const field = definitions.get(cell.fieldId);
      if (!field || field.formId !== target.formId || (field.subFormId ?? '-1') !== cell.subFormId || field.deleted === null) mismatch();
      if (field.deleted === false && field.required !== false) fullyAssessed = false;
    }
  }
  for (const { fieldId, subFormId, row } of rows) {
    const definition = live.get(fieldId);
    const wanted = pending.get(fieldId);
    if (wanted === undefined && !missing.has(fieldId)) continue;
    // OA may populate native controls or detail rows itself. Their presence alone cannot prove completeness.
    if (!allowed.has(fieldId) && wanted === undefined) {
      fullyAssessed = false;
      continue;
    }
    if (!definition || subFormId !== '-1') mismatch();
    const value = definition.componentKey === 'FileComponent' && wanted === undefined ? readWorkflowAttachmentValue(row)
      : readWorkflowFieldValue(definition.componentKey, row, mismatch);
    if (value === undefined) {
      fullyAssessed = false;
      continue;
    }
    if (wanted === undefined && (value === null || typeof value === 'string' && !value.trim())) continue;
    if (value === null || wanted !== undefined && !sameWorkflowFieldValue(value, normalizedWorkflowFieldValue(definition.componentKey, wanted))) mismatch();
    missing.delete(fieldId);
    pending.delete(fieldId);
  }
  if (pending.size > 0) mismatch();
  return { workflowId: draft.workflowId, formId: draft.formId, continuation: draft.continuation,
    verifiedMainFieldIds: expected.map(field => field.fieldId),
    missingRequiredFieldIds: fullyAssessed ? [...missing] : null };
}

/** Create a draft against the operator's live OA template and verify its persisted values. */
export async function runWorkflowDraftCreate(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string) {
  if (!validate(value) || new Set(value.fields.map(field => field.fieldId)).size !== value.fields.length ||
    value.fields.some(({ value }) => hasInvalidWorkflowFileIds(value) || typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value))) invalid();
  if (context.execution?.dryRun) assertExpenseWorkflowInScope(value.workflowId);
  const input: LifecycleInput = { ...structuredClone(value), materials: [] };
  input.fields.sort(byFieldId);
  for (const field of input.fields) if (typeof field.value !== 'string' && 'optionIds' in field.value) field.value.optionIds.sort();
  const definition: OaDraftDefinition<LifecycleInput, OaDraftFieldAssessment> = {
    operation, contract, legacyContract,
    previousWriteContract: liveBindingContract,
    binding: () => ({ workflowId: input.workflowId }),
    legacyBinding: (profile, version) => version === liveBindingContract ? { workflowId: input.workflowId }
      : historicalBinding(profile.connection, input.workflowId),
    async prepare(client, values, contractVersion) {
      const operator = await verifyOaOperator(client, { includeDepartment: contractVersion === contract ? 'if-known' : false });
      const bound = contractVersion === contract || contractVersion === liveBindingContract
        ? await resolveWorkflowDraftBinding(client, operator, values.workflowId)
        : await historicalPlan(client, operator, values.workflowId);
      const { target: resolved, metadata, reference, descriptions } = bound;
      const target = contractVersion === liveBindingContract
        ? { ...resolved, fields: resolved.fields.filter(field => field.componentKey !== 'Subcompany' && field.componentKey !== 'FileComponent') }
        : resolved;
      const defaults = contractVersion === contract
        ? await workflowInitiatorDefaults(client, operator, descriptions, new Set(target.fields.map(f => f.fieldId)),
          new Set(values.fields.map(f => f.fieldId))) : undefined;
      const fieldsAt = (at: number) => [...values.fields, ...(defaults?.fieldsAt(at) ?? [])].sort(byFieldId);
      const checked = checkFields(metadata, target.fields, { ...values, fields: fieldsAt(operator.verifiedAt) });
      const money = values.fields.map(field => field.fieldId).filter(id => checked.live.get(id)?.componentKey === 'Money');
      if ((await blockedWorkflowMoneyFields(client, operator, target, money, metadata.fields, reference)).size) metadataInvalid();
      for (const field of values.fields) {
        if (action === 'reconcile' && typeof field.value !== 'string' && 'fileIds' in field.value) continue;
        await verifyWorkflowFieldChoices(client, operator, checked.live.get(field.fieldId)!.componentKey!, field.fieldId, field.value);
      }
      const fields = [...checked.live.values()].sort(byFieldId);
      // File controls already enter the fingerprint as live metadata. Keep historical scalar plans valid.
      const binding = workflowDraftFieldBinding({ ...target, fields: target.fields.filter(field => field.componentKey !== 'FileComponent') });
      return { target, operator, fingerprint: hashWriteInput({ contract: contractVersion, target: binding, fields, operatorId: operator.operatorId,
        ...(defaults && { initiatorDefaults: defaults.choices, initiatorDateFieldId: defaults.dateField ?? null }) }),
        materialize(_files, preparedAt) {
          const effectiveFields = fieldsAt(preparedAt ?? operator.verifiedAt);
          return { verifyCreatePermission: true,
            form: { formId: target.formId, module: 'workflow', dataDetails: effectiveFields.map(field =>
              workflowFieldWire(field.fieldId, checked.live.get(field.fieldId)!.componentKey!, field.value)) },
            verifySaved(raw, requestId) {
              return verifyDraft(client, operator, raw, { requestId, workflowId: target.workflowId, formId: target.formId,
                operatorId: operator.operatorId }, effectiveFields, checked);
            } };
        } };
    },
  };
  const { observation, ...result } = await runOaDraft(definition, action, input, context, executionId);
  return { ...result, draftAssessment: observation };
}

async function historicalPlan(client: OaClient, operator: VerifiedOaOperator, workflowId: string) {
  const target = historicalBinding(client.profile.connection, workflowId);
  if (!target) throw new CliError('OA_WORKFLOW_DRAFT_BINDING_MISMATCH', 'The original draft configuration is unavailable for historical readback.', { exitCode: 6 });
  const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
  const reference = await verifyGenericDraftBinding(client, operator, target);
  return { target, metadata, reference, descriptions: [] };
}
