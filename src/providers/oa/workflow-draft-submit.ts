import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput } from '../../runtime/write-execution.js';
import { assertDraftReference, type OaDraftAction } from './draft-execution.js';
import { verifyGenericDraftBinding } from './workflow-resolve-form.js';
import { runExistingDraftAction } from './existing-draft-action.js';
import { OaFormReader } from './form.js';
import { oaFormUrl, oaFormUrlSchema, oaWorkflowWriteReceipt, oaWorkflowWriteReceiptSchema } from './form-url.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaProfile } from './session.js';
import { assertExpenseWorkflowInScope, isSpecializedOaTemplate, receptionExpenseFormId, receptionExpenseWorkflowId } from './specialized-templates.js';
import { inspectOaDraftState, readOaDraftRows } from './workflow-draft-state.js';

import { draftRoutesOutputSchema, readCurrentNode, readSubmitRoutes, requestRouteTargetSchema, requireRoute, routeSelectionSchema,
  selectedRouteParameters, type RouteSelection, type RouteTarget } from './workflow-routing.js';

export { draftRoutesOutputSchema, requestRouteTargetSchema };
const operation = 'oa.workflow.draft.submit';
const contract = 'configured-start-node-first-submit-v1';
const api = '/api/workflow/core/paService/v1/';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const id = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
interface SubmitInput extends RouteTarget { selection?: RouteSelection }

export const workflowDraftSubmitInputSchema = { type: 'object', additionalProperties: false,
  required: ['workflowId', 'requestId'], properties: { workflowId: id, requestId: id, selection: routeSelectionSchema } };
export const workflowDraftSubmitOutputSchema = { type: 'object', additionalProperties: false,
  required: ['requestId', 'formUrl', 'receipt', 'readback', 'submissionObserved', 'execution', 'dryRun'],
  properties: { requestId: id, formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    readback: { enum: ['not-run', 'live', 'cached'] }, submissionObserved: { type: 'boolean' },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, dryRun: { type: 'boolean' } } };
const validate = new Ajv({ strict: true, ownProperties: true }).compile<SubmitInput>(workflowDraftSubmitInputSchema);
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function blocked(code: string, message: string): never {
  throw new CliError('OA_WORKFLOW_DRAFT_SUBMIT_' + code, message, { exitCode: 6 });
}
function targetInvalid(): never {
  return blocked('TARGET_INVALID', 'OA did not establish the owned draft and its original start node.');
}
function binding(profile: Pick<OaProfile, 'connection'>, workflowId: string, observing = false) {
  const { workflowDrafts, travelExpense, homeTravelExpense, travelApplication } = profile.connection;
  const target = workflowDrafts?.find(entry => entry.workflowId === workflowId);
  if (!target?.firstSubmitNodeId || !target.bindingRequestId || !observing && (
    isSpecializedOaTemplate(target) || workflowId === receptionExpenseWorkflowId || target.formId === receptionExpenseFormId ||
    [travelExpense, homeTravelExpense, travelApplication].some(entry => entry && (entry.workflowId === workflowId || entry.formId === target.formId)))) {
    return blocked('NOT_ALLOWED', 'First submission is not enabled for this generic template.');
  }
  return { ...target, firstSubmitNodeId: target.firstSubmitNodeId, bindingRequestId: target.bindingRequestId };
}

async function nodeReadiness(client: OaClient, operator: VerifiedOaOperator, input: SubmitInput, nodeId: string, enumerate = !!input.selection) {
  const { requestId, workflowId } = input;
  const userId = operator.query().userid!;
  const required = await client.request({ method: 'POST', path: api + 'batchVerifyMustField', json: { userId, requestIds: [requestId] } },
    { preserveNumbers: ['requestId', 'userId', 'nodeId'], signal: client.budget.signal });
  const key = requestId + '_' + userId;
  const check = object(required.data) && Object.keys(required.data).length === 1 ? required.data[key] : null;
  if (!object(check) || check.requestId !== requestId || check.userId !== userId || check.status !== true || check.nodeId !== nodeId) {
    return blocked('NODE_PERMISSION', 'OA did not verify submission permission for this operator, request and start node.');
  }
  if (check.mustFieldIsEmpty !== false) return blocked('REQUIRED_FIELDS', 'OA has not verified all required fields on the current start node.');
  return readSubmitRoutes(client, operator, input, nodeId, enumerate);
}

async function inspectTarget(client: OaClient, input: SubmitInput, after = false) {
  const target = binding(client.profile, input.workflowId, after);
  const operator = await verifyOaOperator(client);
  const read = (requestId: string) => client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId }) },
    { preserveNumbers: true, signal: client.budget.signal });
  await verifyGenericDraftBinding(client, operator, target);
  const raw = await read(input.requestId);
  const data = raw.data;
  if (!object(data) || !object(data.workflowBaseInfo) || !object(data.formData)) return targetInvalid();
  const base = data.workflowBaseInfo, form = data.formData, logs = data.workflowRequestLogs;
  assertDraftReference(raw, { ...target, bindingRequestId: input.requestId }, 'OA_WORKFLOW_DRAFT_SUBMIT_TARGET_INVALID');
  if (base.userId !== operator.operatorId || data.workflowId != null && data.workflowId !== target.workflowId ||
    form.module != null && form.module !== 'workflow' || !Array.isArray(form.dataDetails) || form.dataDetails.length > 1000 ||
    !Array.isArray(logs) || logs.length > 1000 || !logs.every(object) ||
    logs.some(log => log.requestId !== input.requestId || (log.workflowId != null && log.workflowId !== target.workflowId))) return targetInvalid();
  if (after) {
    const state = base.flowStatus;
    const submittedAtStart = logs.filter(log => log.logType === 'SUBMIT' && log.nodeId === target.firstSubmitNodeId);
    const log = submittedAtStart[0];
    if (!object(state) || !(state.code === '1' && state.desc === '审批中' || state.code === '3' && ['已归档', '归档', '正常归档'].includes(String(state.desc))) ||
      submittedAtStart.length !== 1 || log?.userId !== operator.operatorId || log.beAgentUserId != null && log.beAgentUserId !== '0' || log.isAgent != null && log.isAgent !== '0' ||
      logs.some(log => log.logType === 'WITHDRAW')) {
      return blocked('NOT_OBSERVED', 'OA did not confirm transition and a first submission by this operator at the configured start node.');
    }
    if (input.selection) {
      const current = await readCurrentNode(client, operator, input.requestId, input.selection.nodeId);
      if (!current?.operatorIds.includes(input.selection.operatorId)) return blocked('NOT_OBSERVED',
        'OA did not show the selected operator at the selected current node of this request.');
    }
  } else {
    const draft = inspectOaDraftState(raw, { ...input, formId: target.formId, operatorId: operator.operatorId });
    // An initial draft may have no previous node. The permission check below identifies the current node.
    if (draft?.continuation !== 'editable' || base.startNodeId != null && base.startNodeId !== '0' && base.startNodeId !== target.firstSubmitNodeId ||
      base.lastNodeType != null && base.lastNodeType !== 'START' ||
      base.lastNodeId != null && base.lastNodeId !== '0' && base.lastNodeId !== target.firstSubmitNodeId ||
      (base.mustInputRemark != null && base.mustInputRemark !== false && base.mustInputRemark !== '0') ||
      !logs.every(log => log.logType === 'SAVE' && log.nodeId === target.firstSubmitNodeId && log.userId === operator.operatorId &&
        (log.beAgentUserId == null || log.beAgentUserId === '0') && (log.isAgent == null || log.isAgent === '0'))) return targetInvalid();
  }
  return { target, operator, form, base };
}

export function runWorkflowDraftRoutes(input: RouteTarget, context: ExecutionContext) {
  return withOaClient(context, async client => {
    const { target, operator, base } = await inspectTarget(client, input);
    const routes = await nodeReadiness(client, operator, input, target.firstSubmitNodeId, true);
    if (routes.mode === 'default' && base.submitConfirm != null && base.submitConfirm !== false && base.submitConfirm !== '0') {
      return blocked('ROUTING_REQUIRED', 'OA requires additional submit confirmation.');
    }
    return routes;
  }, { requireOperator: true });
}

async function preflight(client: OaClient, input: SubmitInput, after = false) {
  const { target, operator, form, base } = await inspectTarget(client, input, after);
  if (!after) {
    const routes = await nodeReadiness(client, operator, input, target.firstSubmitNodeId);
    if (routes.mode === 'default' && base.submitConfirm != null && base.submitConfirm !== false && base.submitConfirm !== '0') {
      return blocked('ROUTING_REQUIRED', 'OA requires additional submit confirmation.');
    }
    requireRoute(routes, input.selection);
  }
  const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
  const fields = [...metadata.fields].sort((left, right) => left.fieldId.localeCompare(right.fieldId, 'en'));
  const subforms = new Map(fields.map(field => [field.fieldId, field.subFormId]));
  const rows = readOaDraftRows(form, form.dataDetails as unknown[], subforms, targetInvalid);
  if (rows.some(row => !subforms.has(row.fieldId))) return targetInvalid();
  // OA may refresh its layout, operator and dataStatus after the transition. Preserve the business cells and their physical IDs.
  const cells = rows.map(({ fieldId, subFormId, row }) => {
    const { formField: _definition, formData: _parent, subForm: _subform, ...cell } = row;
    return { fieldId, subFormId, cell };
  });
  const fingerprint = hashWriteInput({ contract, target, input, operatorId: operator.operatorId, formDataId: form.id ?? null, fields, cells });
  return { fingerprint, operator, nodeId: target.firstSubmitNodeId };
}

export async function runWorkflowDraftSubmit(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string) {
  if (!validate(value)) throw new CliError('INVALID_INPUT', 'Provide the exact workflow and draft request IDs.', { exitCode: 2 });
  return runExistingDraftAction({ operation, contract, binding, validateWriteTarget: assertExpenseWorkflowInScope,
    step: 'submit-request', notDispatched: 'OA_WORKFLOW_DRAFT_SUBMIT_NOT_DISPATCHED',
    changed: () => blocked('PLAN_CHANGED', 'The approved form revision changed. Inspect the draft before preparing again.'),
    preflight, dispatch: async (client, input, plan) => {
      const rawId = (id: string) => (JSON as JSON & { rawJSON(text: string): object }).rawJSON(id);
      const ack = await client.request({ method: 'POST', path: api + 'submitRequest', json: plan.operator.json({
        requestId: rawId(input.requestId), userCurrentNodeId: rawId(plan.nodeId), ...selectedRouteParameters(input.selection),
        isVerifyFormRequired: true, skipFlowPointVerify: 0, formSaveFailInterdictFlow: true,
      }) }, { preserveNumbers: true, signal: client.budget.signal });
      if (!object(ack.message) || ack.message.requestId !== input.requestId || (ack.requestId != null && ack.requestId !== input.requestId)) {
        return blocked('ACK_MISMATCH', 'OA did not acknowledge submission of the expected request.');
      }
    }, result: (action, input, execution, readback, profile, dryRun = false) => {
      const submissionObserved = readback !== 'not-run';
      const formUrl = submissionObserved && action !== 'prepare' ? oaFormUrl(profile?.connection, input.requestId) : null;
      return { requestId: input.requestId, formUrl, receipt: oaWorkflowWriteReceipt(input.requestId, submissionObserved ? 'submitted' : null, formUrl, execution),
        submissionObserved, execution, readback, dryRun };
    },
  }, action, structuredClone(value), context, executionId);
}
