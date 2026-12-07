import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput } from '../../runtime/write-execution.js';
import { assertDraftReference, type OaDraftAction } from './draft-execution.js';
import { runExistingDraftAction } from './existing-draft-action.js';
import { oaFormUrl, oaFormUrlSchema } from './form-url.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaProfile } from './session.js';
import { readWorkflowActions } from './workflow-actions.js';
import { readCurrentNode, record } from './workflow-routing.js';
import { assertOaWorkflowWriteTarget } from './workflow.js';

type Decision = 'approve' | 'reject';
interface Target { workflowId: string; requestId: string; nodeId: string }
interface DecisionInput extends Target { opinion: string; targetNodeId: string }
const api = '/api/workflow/core/paService/v1/';
const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
const idPattern = new RegExp(id.pattern, 'u');
const opinion = { type: 'string', minLength: 1, maxLength: 1000, pattern: '^[^<>\\u0000-\\u001f\\u007f]+(?![\\s\\S])' };
const fixed = { workflowId: id, requestId: id, nodeId: id };
export const decisionOptionsInputSchema = { type: 'object', additionalProperties: false, required: Object.keys(fixed), properties: fixed };
const targetNode = {
  type: 'object', additionalProperties: false, required: ['targetNodeId', 'nodeName'], properties: {
    targetNodeId: id, nodeName: { type: 'string', minLength: 1, maxLength: 256 }
  }
};
const targets = { type: 'array', maxItems: 100, items: targetNode };
export const decisionOptionsOutputSchema = {
  type: 'object', additionalProperties: false, required: [...Object.keys(fixed), 'approve', 'reject'],
  properties: { ...fixed, approve: targets, reject: targets }
};
export const decisionInputSchema = {
  type: 'object', additionalProperties: false, required: [...Object.keys(fixed), 'targetNodeId', 'opinion'],
  properties: { ...fixed, targetNodeId: id, opinion }
};
export const decisionOutputSchema = {
  type: 'object', additionalProperties: false,
  required: [...decisionInputSchema.required, 'action', 'observed', 'execution', 'formUrl', 'readback', 'dryRun'],
  properties: {
    ...decisionInputSchema.properties, action: { enum: ['approve', 'reject'] }, observed: { type: 'boolean' },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, formUrl: oaFormUrlSchema,
    readback: { enum: ['not-run', 'live', 'cached'] }, dryRun: { type: 'boolean' }
  }
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<DecisionInput>(decisionInputSchema);
function denied(): never { throw new CliError('OA_WORKFLOW_DECISION_NOT_ALLOWED', 'OA did not verify this approval action, operator, active node and destination.', { exitCode: 6 }); }
function notObserved(): never { throw new CliError('OA_WORKFLOW_DECISION_NOT_OBSERVED', 'The expected decision, opinion and destination were not observed on the same request.', { exitCode: 6 }); }
function identifier(v: unknown): v is string {
  return typeof v === 'string' && idPattern.test(v) && BigInt(v) <= 9223372036854775807n;
}
function binding(profile: Pick<OaProfile, 'connection'>, workflowId: string) {
  return profile.connection.workflowApprovals?.find(row => row.workflowId === workflowId) ?? denied();
}
function idsValid(input: Target): boolean { return [input.workflowId, input.nodeId, input.requestId].every(identifier); }
async function readRequest(client: OaClient, operator: VerifiedOaOperator, input: Target, after = false) {
  const policy = binding(client.profile, input.workflowId);
  const read = (requestId: string, pageSize: number) => client.request({
    method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
    query: operator.query({ requestId, pageSize: String(pageSize) })
  }, { preserveNumbers: true, signal: client.budget.signal });
  assertDraftReference(await read(policy.bindingRequestId, 100), policy);
  // Request a sentinel entry so a full page is never mistaken for complete history.
  const pageSize = after ? 101 : 100;
  const raw = await read(input.requestId, pageSize);
  assertDraftReference(raw, { ...policy, bindingRequestId: input.requestId }, 'OA_WORKFLOW_DECISION_NOT_ALLOWED');
  if (!record(raw.data) || !record(raw.data.formData) || !record(raw.data.workflowBaseInfo) ||
    !record(raw.data.workflowBaseInfo.flowStatus) || !Array.isArray(raw.data.formData.dataDetails) ||
    raw.data.formData.dataDetails.length > 1000 || !Array.isArray(raw.data.workflowRequestLogs) || raw.data.workflowRequestLogs.length >= pageSize) return denied();
  const logs = raw.data.workflowRequestLogs;
  if (!logs.every(l => record(l) && identifier(l.id) && l.requestId === input.requestId && l.workflowId === input.workflowId) ||
    new Set(logs.map(l => l.id)).size !== logs.length) return denied();
  return { policy, logs, form: raw.data.formData, state: raw.data.workflowBaseInfo.flowStatus };
}
function destination(n: unknown, current: string, key: 'id' | 'nodeId') {
  if (!record(n) || n.nodeAttr !== 'COMMON' || !['START', 'APPROVE'].includes(String(n.nodeType)) ||
    !identifier(n[key]) || n[key] === current || typeof n.nodeName !== 'string' || !n.nodeName.trim() || n.nodeName.length > 256) return null;
  return { targetNodeId: n[key] as string, nodeName: n.nodeName };
}

async function available(client: OaClient, operator: VerifiedOaOperator, input: Target, state: Record<string, unknown>, wanted?: Decision) {
  const policy = binding(client.profile, input.workflowId).nodes.find(n => n.nodeId === input.nodeId);
  if (!policy || state.code !== '1' || state.desc !== '审批中') return denied();
  const current = await readCurrentNode(client, operator, input.requestId, input.nodeId);
  if (!current || current.nodeAttr !== 'COMMON' || current.nodeType !== 'APPROVE' || current.operatorIds.length !== 1 || current.operatorIds[0] !== operator.operatorId) return denied();
  const { items } = await readWorkflowActions(client, operator, input);
  const menu = (action: Decision) => items.filter(m => !m.customActionId && !m.actionType && m.nodeId === input.nodeId &&
    (action === 'approve' ? m.menuId === policy.approveMenuId && m.menuType.toLowerCase() === 'submit' && m.menuKey === '2' :
      m.menuId === policy.rejectMenuId && m.menuType.toLowerCase() === 'reject' && m.label === '退回')).length === 1;
  const approve = [], reject = [];
  if (wanted !== 'reject' && menu('approve') && current.nextNodes.length === 1) {
    const next = destination(current.nextNodes[0], input.nodeId, 'nodeId');
    if (next && Array.isArray(current.nextIds) && current.nextIds.length === 1 && current.nextIds[0] === next.targetNodeId) {
      const gate = await client.request({
        method: 'POST', path: api + 'canFlowNextNode',
        json: operator.json({ requestId: input.requestId, userCurrentNodeId: input.nodeId, needVerifySelectFlow: 1 })
      }, { signal: client.budget.signal });
      if (record(gate.data) && gate.data.status === true && gate.data.canFlowNextNode === true && gate.data.canSelectFlow === false) approve.push(next);
    }
  }
  if (wanted !== 'approve' && menu('reject')) {
    const { data } = await client.request({
      method: 'GET', path: api + 'getRejectNodes', query: operator.query({
        requestId: input.requestId, userCurrentNodeId: input.nodeId
      })
    }, { preserveNumbers: true, signal: client.budget.signal });
    if (record(data) && data.rejectType === 'FREE' && Array.isArray(data.rejectNodes) && data.rejectNodes.length <= 100) {
      for (const n of data.rejectNodes) { const candidate = destination(n, input.nodeId, 'id'); if (candidate) reject.push(candidate); }
      if (new Set(reject.map(n => n.targetNodeId)).size !== reject.length) return denied();
    }
  }
  return { workflowId: input.workflowId, requestId: input.requestId, nodeId: input.nodeId, approve, reject };
}

export function runDecisionOptions(input: Target, context: ExecutionContext) {
  if (!idsValid(input)) return denied();
  return withOaClient(context, async client => {
    assertOaWorkflowWriteTarget(client.profile.connection, input.requestId);
    const operator = await verifyOaOperator(client), { state } = await readRequest(client, operator, input);
    return available(client, operator, input, state);
  }, { requireOperator: true });
}

export function runWorkflowDecision(decision: Decision, action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string) {
  if (!validate(value) || !idsValid(value) || !identifier(value.targetNodeId) || value.targetNodeId === value.nodeId || !value.opinion.trim()) {
    throw new CliError('INVALID_INPUT', 'Provide one exact request, current approval node, destination and a plain-text opinion.', { exitCode: 2 });
  }
  const operation = 'oa.workflow.request.' + decision;
  return runExistingDraftAction({
    operation, contract: operation + '-v1', binding, step: decision + '-request', notDispatched: 'OA_WORKFLOW_DECISION_NOT_DISPATCHED',
    changed: () => { throw new CliError('OA_WORKFLOW_DECISION_PLAN_CHANGED', 'The form, history or plan has changed. Review the request again.', { exitCode: 6 }); },
    preflight: async (client, input: DecisionInput, after = false) => {
      const operator = await verifyOaOperator(client), { state, form, logs } = await readRequest(client, operator, input, after);
      // A new signed log must be isolatable from the exact history the approver reviewed.
      const matches = logs.filter(l => l.nodeId === input.nodeId && l.userId === operator.operatorId && l.remark === input.opinion &&
        l.isAgent === '0' && l.beAgentUserId === '0');
      const matchedLog = matches[0];
      if (!after) {
        if (matches.length || !(await available(client, operator, input, state, decision))[decision].some(n => n.targetNodeId === input.targetNodeId)) return denied();
      } else {
        const actionType = decision === 'approve' ? 'submit' : 'reject';
        if (matches.length !== 1 || !matchedLog || !identifier(matchedLog.commentId) || matchedLog.logType !== actionType.toUpperCase() ||
          logs.some(log => log !== matchedLog && log.commentId === matchedLog.commentId)) return notObserved();
        const current = await readCurrentNode(client, operator, input.requestId, input.targetNodeId);
        const endedAtDraft = decision === 'reject' && current?.nodeType === 'START' &&
          ((state.code === '0' && ['待提交', '草稿'].includes(String(state.desc))) || (state.code === '6' && state.desc === '待提交'));
        if ((!endedAtDraft && !(state.code === '1' && state.desc === '审批中')) || !current || current.nodeAttr !== 'COMMON' || !current.operatorIds.length) return notObserved();
        const signed = await client.request({
          method: 'GET', path: api + 'getRequestLog', query: operator.query({
            requestId: input.requestId,
            otherParams: JSON.stringify({ pageSize: 100, pageNumber: 1 })
          })
        }, { preserveNumbers: true, signal: client.budget.signal });
        const notes = Array.isArray(signed.data) ? signed.data.filter(n => record(n) && n.id === matchedLog.commentId) : [];
        const note = notes[0];
        if (notes.length !== 1 || !record(note) || note.targetId !== input.requestId || note.nodeId !== input.nodeId ||
          note.flowLog !== true || note.agent !== false || note.deleteType !== '0' || !record(note.commentor) ||
          note.commentor.id !== operator.operatorId || note.originContent !== input.opinion || note.commentType !== actionType ||
          !(decision === 'approve' ? ['同意', '提交', '批准'].includes(String(note.commentName)) : note.commentName === '退回')) return notObserved();
      }
      const history = logs.filter(log => log !== matchedLog).map(log => ({
        id: log.id, nodeId: log.nodeId ?? null, actor: log.userId ?? null, action: log.logType ?? null,
        commentId: log.commentId ?? null, opinion: log.remark ?? null,
      })).sort((left, right) => left.id.localeCompare(right.id, 'en'));
      return { operator, fingerprint: hashWriteInput({ operator: operator.operatorId, history, formDataId: form.id ?? null, cells: form.dataDetails }) };
    },
    dispatch: async (client, input, plan) => {
      const raw = (v: string) => (JSON as JSON & { rawJSON(text: string): object }).rawJSON(v);
      const fields = decision === 'approve' ? { isVerifyFormRequired: true, formSaveFailInterdictFlow: true } :
        { RejectToType: 0, RejectToNodeid: raw(input.targetNodeId) };
      const ack = await client.request({
        method: 'POST', path: api + (decision === 'approve' ? 'submitRequest' : 'rejectRequest'),
        json: plan.operator.json({
          requestId: raw(input.requestId), userCurrentNodeId: raw(input.nodeId), remark: input.opinion,
          useMaxWeightUser: false, skipFlowPointVerify: 0, ...fields
        })
      }, { preserveNumbers: true, signal: client.budget.signal });
      if (!record(ack.message) || ack.message.requestId !== input.requestId || ack.requestId != null && ack.requestId !== input.requestId) return notObserved();
    },
    result: (_action, input, execution, readback, profile, dryRun = false) => ({
      ...input, action: decision, observed: readback !== 'not-run',
      readback, execution, dryRun, formUrl: oaFormUrl(profile?.connection, input.requestId)
    }),
  }, action, structuredClone(value), context, executionId);
}
