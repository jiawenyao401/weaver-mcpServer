import { CliError } from '../../runtime/errors.js';
import { OaFormReader } from './form.js';
import { verifyOaOperator } from './identity.js';
import { withOaClient, type OaInvocationContext } from './session.js';
import { inspectOaDraftState, isWorkflowTextarea, plainWorkflowMoney, readOaDraftRows, workflowTextareaContent } from './workflow-draft-state.js';
import { readWorkflowAttachmentValue, readWorkflowFieldValue, workflowAttachmentValueSchema, workflowFieldChoiceSchema } from './workflow-field-value.js';
import { enabledOaWorkflowFormId } from './workflow-form-info.js';
import { blockedWorkflowMoneyFields, configuredWorkflowForm, findOaWorkflowCandidates, readGenericDraftReference, selectOaCreatableWorkflow,
  workflowCandidatePageProperties, workflowSearchLimitSchema, workflowSearchTextSchema, type WorkflowTextSelector } from './workflow-resolve-form.js';
import { detailRowsContextSchema, verifiedDetailFields, visibleDetailRows } from './workflow-detail-rows.js';
import { assertOaWorkflowWriteTarget } from './workflow.js';
import { assertExpenseWorkflowInScope } from './specialized-templates.js';
import { workflowDraftAccess, workflowDraftFields } from './workflow-draft-binding.js';
import { workflowInitiatorDefaults } from './workflow-initiator-defaults.js';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
const optionalId = { anyOf: [id, { type: 'null' }] };
const label = { type: ['string', 'null'], maxLength: 512 };
const fieldProperties = {
  fieldId: id, name: label, sectionName: label, subFormId: { anyOf: [id, { const: '-1' }, { type: 'null' }] },
  componentKey: label, required: { type: ['boolean', 'null'] },
  cliInput: { enum: ['supported', 'after-save', 'outside-policy', 'unsupported', 'blocked', 'unknown'] },
  valueSource: { enum: ['account-default', 'current-draft', 'detail-rows', 'unknown', 'withheld'] },
  value: { anyOf: [{ type: ['string', 'null'], maxLength: 4096 }, workflowFieldChoiceSchema, workflowAttachmentValueSchema] },
  needsInput: { type: ['boolean', 'null'] },
};
export const workflowFormContextInputSchema = { type: 'object', additionalProperties: false,
  properties: { workflowId: id, requestId: id, workflowName: { ...workflowSearchTextSchema, maxLength: 512 },
    keyword: workflowSearchTextSchema, limit: workflowSearchLimitSchema },
  oneOf: [
    { additionalProperties: false, required: ['workflowId'], properties: { workflowId: true, requestId: true } },
    { additionalProperties: false, required: ['workflowName'], properties: { workflowName: true, limit: true } },
    { additionalProperties: false, required: ['keyword'], properties: { keyword: true, limit: true } },
  ] };
const resolvedContextSchema = { type: 'object', additionalProperties: false,
  required: ['workflowId', 'formId', 'requestId', 'mode', 'draftContinuation', 'nodeFieldAccess', 'fields'],
  properties: { workflowId: id, workflowName: { type: 'string' }, formId: id, requestId: optionalId, mode: { enum: ['create', 'continue'] },
    draftContinuation: { enum: [null, 'editable', 'blocked', 'unverified'] }, nodeFieldAccess: { const: 'unknown' },
    detailRows: detailRowsContextSchema, fields: { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false,
      required: Object.keys(fieldProperties), properties: fieldProperties } } } };
export const workflowFormContextOutputSchema = { type: 'object', oneOf: [resolvedContextSchema, {
  type: 'object', additionalProperties: false, required: ['mode', 'items', 'matchCount', 'truncated'],
  properties: { mode: { const: 'select' }, ...workflowCandidatePageProperties },
}] };

function invalid(): never {
  throw new CliError('OA_WORKFLOW_FORM_CONTEXT_CONFLICT', 'The OA draft, form or configured fields could not be verified for this operation.', { exitCode: 6 });
}

type ContextInput = { workflowId: string; requestId?: string } | (WorkflowTextSelector & { limit?: number });
export async function readOaWorkflowFormContext(input: ContextInput, context: OaInvocationContext) {
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client, { includeDepartment: !('requestId' in input && input.requestId) ? 'if-known' : false });
    const candidates = 'workflowId' in input ? null : await findOaWorkflowCandidates(client, operator, input, input.limit);
    if (candidates && candidates.matchCount !== 1) return { mode: 'select', ...candidates };
    const discovered = candidates?.items[0];
    const workflowId = 'workflowId' in input ? input.workflowId : discovered?.workflowId ?? invalid();
    const requestId = 'requestId' in input ? input.requestId : undefined;
    const policy = client.profile.connection.workflowDrafts?.find(item => item.workflowId === workflowId);
    const expectedForm = configuredWorkflowForm(client.profile.connection, workflowId);
    let draft: ReturnType<typeof inspectOaDraftState> = null;
    let formId: string;
    if (requestId) {
      assertOaWorkflowWriteTarget(client.profile.connection, requestId);
      const raw = await client.request({ method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
        query: operator.query({ requestId }) }, { signal: client.budget.signal, preserveNumbers: true });
      draft = inspectOaDraftState(raw, { requestId, workflowId, operatorId: operator.operatorId, ...(expectedForm && { formId: expectedForm }) });
      if (!draft) return invalid();
      formId = draft.formId;
    } else {
      const selected = discovered ?? await selectOaCreatableWorkflow(client, operator, { workflowId });
      assertExpenseWorkflowInScope(selected.workflowId);
      formId = expectedForm === null || selected.formId === null || policy?.bindingVerification === 'creatable-workflow'
        ? await enabledOaWorkflowFormId(client, operator, workflowId) ?? invalid() : selected.formId;
      if ((selected.formId !== null && formId !== selected.formId) || (expectedForm !== null && expectedForm !== formId)) return invalid();
    }
    const reader = new OaFormReader({ operator, budget: client.budget, request: client.request });
    const metadata = (await reader.fieldDescriptions({ formId })).fields;
    const access = workflowDraftAccess(client.profile.connection, workflowId, formId, requestId !== undefined);
    const { dedicated } = access;
    const available = workflowDraftFields(metadata, access);
    const allowed = new Map(available.fields.map(field => [field.fieldId, field.componentKey]));
    const detailFields = verifiedDetailFields(available.detailFields, metadata);
    const money = available.fields.filter(field => field.componentKey === 'Money').map(field => field.fieldId);
    const reference = money.length && policy ? await readGenericDraftReference(client, operator, policy) : null;
    const blockedMoney = await blockedWorkflowMoneyFields(client, operator, { workflowId, formId }, money, metadata, reference);
    const defaults = requestId || dedicated ? [] : (await workflowInitiatorDefaults(client, operator, metadata,
      new Set(allowed.keys()))).fieldsAt(operator.verifiedAt);
    const initial = new Map(defaults.map(field => [field.fieldId, field.value]));
    const rows = draft?.continuation === 'editable' ? readOaDraftRows(draft.form, draft.rows,
      new Map(metadata.map(f => [f.fieldId, f.subFormId])), invalid) : [];
    const main = new Map(rows.filter(row => row.subFormId === '-1').map(cell => [cell.fieldId, cell.row]));
    const fields = metadata.filter(field => field.deleted !== true).map(field => {
      const { fieldId, name, sectionName, subFormId, componentKey, required } = field;
      const base = { fieldId, name, sectionName, subFormId, componentKey, required };
      const detail = detailFields.has(fieldId);
      if (!allowed.has(fieldId) && !detail) {
        const cliInput = dedicated ? 'outside-policy' : field.writeRestricted ? 'blocked' : 'unsupported';
        return { ...base, cliInput, value: null, valueSource: 'withheld', needsInput: null };
      }
      if (blockedMoney.has(fieldId)) return { ...base, cliInput: 'blocked', value: null, valueSource: 'withheld', needsInput: null };
      const continuation = draft?.continuation;
      const cliInput = continuation === 'blocked' ? 'blocked' : continuation === 'unverified' ? 'unknown' : 'supported';
      if (!draft) {
        const value = initial.get(fieldId) ?? null;
        return { ...base, cliInput: detail ? 'after-save' : cliInput, value,
          valueSource: value === null ? 'unknown' : 'account-default', needsInput: value === null ? null : false };
      }
      if (continuation !== 'editable') return { ...base, cliInput, value: null, valueSource: 'withheld', needsInput: null };
      if (detail) return { ...base, cliInput, value: null, valueSource: 'detail-rows', needsInput: null };
      if (componentKey === 'Money' && !plainWorkflowMoney(main.get(fieldId)) ||
        isWorkflowTextarea(componentKey) && workflowTextareaContent(main.get(fieldId)) === undefined) {
        return { ...base, cliInput: 'blocked', value: null, valueSource: 'withheld', needsInput: null };
      }
      const value = componentKey === 'FileComponent' ? readWorkflowAttachmentValue(main.get(fieldId))
        : readWorkflowFieldValue(componentKey, main.get(fieldId), invalid);
      if (value === undefined) return { ...base, cliInput: 'blocked', value: null, valueSource: 'withheld', needsInput: null };
      const empty = value === null || typeof value === 'string' && !value.trim();
      return { ...base, cliInput, value, valueSource: 'current-draft', needsInput: empty ? required : false };
    });
    return { workflowId, ...(discovered && { workflowName: discovered.workflowName }), formId, requestId: requestId ?? null, mode: requestId ? 'continue' : 'create',
      draftContinuation: draft?.continuation ?? null, nodeFieldAccess: 'unknown', fields,
      ...(draft?.continuation === 'editable' && detailFields.size > 0 && { detailRows: visibleDetailRows(rows, detailFields) }) };
  }, { requireOperator: true });
}
