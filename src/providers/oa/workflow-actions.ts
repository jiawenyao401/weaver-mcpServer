import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaInvocationContext } from './session.js';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
const menuKey = { type: 'string', pattern: '^[0-9]{1,19}(?![\\s\\S])' };
const label = { type: 'string', minLength: 1, maxLength: 1024 };
const optionalId = { anyOf: [id, { type: 'null' }] };
const optionalLabel = { anyOf: [label, { type: 'null' }] };
export const requestActionsInputSchema = { type: 'object', additionalProperties: false, required: ['requestId'],
  properties: { requestId: id, nodeId: id } };
const action = { nodeId: id, menuId: id, menuKey, menuType: label, label, customActionId: optionalId, actionType: optionalLabel };
export const requestActionsOutputSchema = { type: 'object', additionalProperties: false, required: ['requestId', 'items'],
  properties: { requestId: id, items: { type: 'array', items: { type: 'object', additionalProperties: false,
    required: Object.keys(action), properties: action } } } };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function invalid(): never {
  throw new CliError('OA_WORKFLOW_ACTIONS_RESPONSE_INVALID', 'OA returned an incomplete or inconsistent node menu.', { exitCode: 6 });
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}(?![\s\S])/u.test(value) || BigInt(value) > 9223372036854775807n) return invalid();
  return value;
}
function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) return invalid();
  return value;
}

export async function runWorkflowActions(input: { requestId: string; nodeId?: string }, context: OaInvocationContext) {
  if ([input.requestId, input.nodeId].some(value => value !== undefined && BigInt(value) > 9223372036854775807n)) {
    throw new CliError('INVALID_INPUT', 'Use positive OA Long IDs for the request and node.', { exitCode: 2 });
  }
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    return readWorkflowActions(client, operator, input);
  }, { requireOperator: true });
}

export async function readWorkflowActions(client: OaClient, operator: VerifiedOaOperator, input: { requestId: string; nodeId?: string }) {
  const reply = await client.request({ method: 'GET', path: '/api/workflow/core/paService/v1/rightMenu',
    query: operator.query({ requestId: input.requestId, ...(input.nodeId ? { userCurrentNodeId: input.nodeId } : {}) }) },
  { preserveNumbers: ['nodeId', 'menuId', 'menuKey', 'customActionId'] });
  operator.query();
  const data = reply.data;
  if (!record(data) || !Array.isArray(data.nodeMenus) ||
    data.failMenuKey != null && (!record(data.failMenuKey) || Object.keys(data.failMenuKey).length > 0)) return invalid();
  const seen = new Set<string>();
  const items = data.nodeMenus.map((menu: unknown) => {
    if (!record(menu)) return invalid();
    const nodeId = identifier(menu.nodeId), menuId = identifier(menu.menuId);
    const key = nodeId + '/' + menuId;
    if ((input.nodeId && nodeId !== input.nodeId) || seen.has(key) ||
      typeof menu.menuKey !== 'string' || !/^[0-9]{1,19}(?![\s\S])/u.test(menu.menuKey)) return invalid();
    seen.add(key);
    return { nodeId, menuId, menuKey: menu.menuKey, menuType: name(menu.menuType), label: name(menu.menuName),
      customActionId: menu.customActionId == null ? null : identifier(menu.customActionId),
      actionType: menu.actionType == null ? null : name(menu.actionType) };
  });
  return { requestId: input.requestId, items };
}
