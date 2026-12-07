import { CliError } from '../../runtime/errors.js';
import type { VerifiedOaOperator } from './identity.js';
import { isOaOrganizationId } from './person.js';
import type { OaClient } from './session.js';

const api = '/api/workflow/core/paService/v1/';
const id = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
export const requestRouteTargetSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'requestId'],
  properties: { workflowId: id, requestId: id }
};
export interface RouteTarget { workflowId: string; requestId: string }
export interface RouteSelection { kind: 'node' | 'free-choice'; nodeId: string; operatorId: string; groupId?: string; groupDetailId?: string }
export const routeSelectionSchema = {
  oneOf: [
    {
      type: 'object', additionalProperties: false, required: ['kind', 'nodeId', 'operatorId'],
      properties: { kind: { const: 'node' }, nodeId: id, operatorId: id }
    },
    {
      type: 'object', additionalProperties: false, required: ['kind', 'nodeId', 'operatorId', 'groupId', 'groupDetailId'],
      properties: { kind: { const: 'free-choice' }, nodeId: id, operatorId: id, groupId: id, groupDetailId: id }
    },
  ]
};
interface RouteOption { selection: RouteSelection; nodeName: string; operatorName: string | null }
export const draftRoutesOutputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'nodeId', 'mode', 'options'],
  properties: {
    requestId: id, nodeId: id, mode: { enum: ['default', 'node', 'free-choice'] },
    options: {
      type: 'array', maxItems: 200, items: {
        type: 'object', additionalProperties: false, required: ['selection', 'nodeName', 'operatorName'],
        properties: { selection: routeSelectionSchema, nodeName: { type: 'string', maxLength: 256 }, operatorName: { type: ['string', 'null'], maxLength: 256 } }
      }
    }
  }
};

function unsupported(): never {
  throw new CliError('OA_WORKFLOW_DRAFT_SUBMIT_ROUTING_REQUIRED',
    'OA requires a route that could not be verified. Inspect the current routing options for this request.', { exitCode: 6 });
}
export function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
const validId = isOaOrganizationId;
function label(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value); }
function empty(value: unknown): boolean { return Array.isArray(value) && value.length === 0; }
function uniqueOptions(options: RouteOption[]): RouteOption[] {
  const keys = options.map(({ selection }) => selection.nodeId + '/' + selection.operatorId);
  if (!options.length || options.length > 200 || new Set(keys).size !== keys.length) return unsupported();
  return options;
}

export async function readSubmitRoutes(client: OaClient, operator: VerifiedOaOperator, input: RouteTarget, nodeId: string, enumerate: boolean) {
  const read = (path: string, fields: Record<string, unknown>) => client.request({ method: 'POST', path: api + path, json: operator.json(fields) },
    { preserveNumbers: true, signal: client.budget.signal });
  const { requestId, workflowId } = input;
  const gate = (await read('canFlowNextNode', { requestId, userCurrentNodeId: nodeId, needVerifySelectFlow: 1 })).data;
  if (!record(gate) || gate.status !== true || gate.canFlowNextNode !== true || typeof gate.canSelectFlow !== 'boolean') return unsupported();
  if (gate.canSelectFlow && !enumerate) return unsupported();
  const dialog = (await read('getSubmitShowNodes', { requestId, workflowId })).data;
  if (!record(dialog) || !Array.isArray(dialog.operateNodeInfo) || dialog.operateNodeInfo.length > 100 ||
    !dialog.operateNodeInfo.every(record) || typeof dialog.submitConfirm !== 'boolean') return unsupported();
  const nodes = dialog.operateNodeInfo;
  const fixed = nodes.every(n => n.isFreeChoice === false && n.isAdd === false && n.allowModify === false);
  if (!gate.canSelectFlow && !dialog.submitConfirm && fixed) return { requestId, nodeId, mode: 'default' as const, options: [] as RouteOption[] };
  if (!gate.canSelectFlow && dialog.submitConfirm && nodes.length === 1) {
    const n = nodes[0]!;
    if (n.isFreeChoice !== true || n.isAdd !== false || n.allowModify !== false || n.isAddedFreeNode !== false ||
      n.nodeType !== '1' || n.nodeAttr !== '0' || n.signType !== '0' || n.ccSignType !== '4' || !empty(n.groupCcOperators) ||
      !empty(n.ccOperatorInfos) || !empty(n.nodeAddOperators) || !validId(n.nodeId) || !label(n.nodeName) ||
      !validId(n.freeChoiceOptGroupId) || !validId(n.freeChoiceOptGroupDtId) || !Array.isArray(n.freeChoiceUserRangeIds) ||
      n.freeChoiceUserRangeIds.length > 200 || !n.freeChoiceUserRangeIds.every(validId)) return unsupported();
    const { nodeId: next, nodeName, freeChoiceOptGroupId: groupId, freeChoiceOptGroupDtId: groupDetailId } = n;
    // The confirmation dialog may also contain recipients for later nodes. Only the immediate destination is observable after first submit.
    const current = await readCurrentNode(client, operator, requestId, nodeId);
    if (!current || current.nodeType !== 'START' || !current.operatorIds.includes(operator.operatorId) ||
      !Array.isArray(current.nextIds) || current.nextIds.length !== 1 || current.nextIds[0] !== next) return unsupported();
    return {
      requestId, nodeId, mode: 'free-choice' as const, options: uniqueOptions(n.freeChoiceUserRangeIds.map(operatorId => ({
        selection: { kind: 'free-choice', nodeId: next, operatorId, groupId, groupDetailId }, nodeName, operatorName: null,
      })))
    };
  }
  if (!gate.canSelectFlow || !fixed || dialog.submitConfirm) return unsupported();
  const data = (await read('getSelectFlowNodeInfos', { requestId, userCurrentNodeId: nodeId, needNodeOperator: 1, needCalOperatorRange: 1, needCanSelectUser: 1 })).data;
  if (!record(data) || !Array.isArray(data.nodeInfos) || data.nodeInfos.length > 100 || !record(data.canSelelctOperatorMap)) return unsupported();
  const options: RouteOption[] = [];
  for (const n of data.nodeInfos) {
    if (!record(n) || !validId(n.id) || !label(n.name) || n.nodeType !== '1' || n.nodeAttrCode !== '0' ||
      !Array.isArray(n.operatorInfo) || !n.operatorInfo.every(p => record(p) && p.signOrder === '0' && (p.signGroup == null || p.signGroup === '0'))) continue;
    const people = data.canSelelctOperatorMap[n.id];
    if (!Array.isArray(people) || people.length > 200) continue;
    if (data.canSelelctCcOperatorMap != null && (!record(data.canSelelctCcOperatorMap) ||
      (data.canSelelctCcOperatorMap[n.id] != null && !empty(data.canSelelctCcOperatorMap[n.id])))) continue;
    for (const p of people) {
      if (!record(p) || !validId(p.id) || !label(p.name)) return unsupported();
      options.push({ selection: { kind: 'node', nodeId: n.id, operatorId: p.id }, nodeName: n.name, operatorName: p.name });
      if (options.length > 200) return unsupported();
    }
  }
  return { requestId, nodeId, mode: 'node' as const, options: uniqueOptions(options) };
}

export function requireRoute(routes: Awaited<ReturnType<typeof readSubmitRoutes>>, choice?: RouteSelection): void {
  if (!choice) { if (routes.mode !== 'default') unsupported(); return; }
  if (!routes.options.some(({ selection: s }) => s.kind === choice.kind && s.nodeId === choice.nodeId && s.operatorId === choice.operatorId &&
    s.groupId === choice.groupId && s.groupDetailId === choice.groupDetailId)) return unsupported();
}

export function selectedRouteParameters(choice?: RouteSelection): Record<string, unknown> {
  if (!choice) return {};
  if (choice.kind === 'free-choice') return {
    nodeAddOperators: [{
      nodeId: choice.nodeId, freeChoiceOptGroupId: choice.groupId,
      freeChoiceOptGroupDtId: choice.groupDetailId, operators: [{ id: choice.operatorId }], isFreeChoice: true
    }]
  };
  const raw = (value: string) => (JSON as JSON & { rawJSON(text: string): object }).rawJSON(value);
  return { selectFlowParam: { selectNextFlowData: [{ nodeId: raw(choice.nodeId), nodeOperators: [{ userId: raw(choice.operatorId) }] }] } };
}

export async function readCurrentNode(client: OaClient, operator: VerifiedOaOperator, requestId: string, nodeId: string) {
  const { data } = await client.request({
    method: 'POST', path: api + 'getNodeContextInfo',
    json: operator.json({ requestId, userCurrentNodeId: nodeId, onlyOperator: true })
  }, { preserveNumbers: true, signal: client.budget.signal });
  const node = record(data) && record(data.currentNode) ? data.currentNode : null;
  if (!node || node.nodeId !== nodeId || node.isCurrentNode !== true || !Array.isArray(node.operatorUsers) ||
    node.operatorUsers.length > 1000 || !node.operatorUsers.every(p => record(p) && validId(p.userId))) return null;
  return {
    nodeType: node.nodeType, nodeAttr: node.nodeAttr, nextNodes: record(data) && Array.isArray(data.nextNode) ? data.nextNode : [],
    nextIds: node.nextNodeIds, operatorIds: node.operatorUsers.map(p => p.userId as string)
  };
}
