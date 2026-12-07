import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaInvocationContext } from './session.js';

const fieldId = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
const page = { type: 'integer', minimum: 1, maximum: 1000000 };
const pageSize = { type: 'integer', minimum: 1, maximum: 100 };
export const fieldOptionsInputSchema = { type: 'object', additionalProperties: false, required: ['fieldId'],
  properties: { fieldId, page, pageSize } };
const item = { type: 'object', additionalProperties: false, required: ['optionId', 'name'], properties: {
  optionId: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})(?![\\s\\S])' }, name: { type: 'string', minLength: 1, maxLength: 1024 },
} };
export const fieldOptionsOutputSchema = { type: 'object', additionalProperties: false,
  required: ['fieldId', 'page', 'pageSize', 'total', 'nextPage', 'items'],
  properties: { fieldId, page, pageSize, total: { type: 'integer', minimum: 0 },
    nextPage: { anyOf: [page, { type: 'null' }] }, items: { type: 'array', maxItems: 100, items: item } } };
function invalid(): never {
  throw new CliError('OA_FIELD_OPTIONS_RESPONSE_INVALID', 'OA returned inconsistent field options or pagination.', { exitCode: 6 });
}
function object(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}
type OptionsInput = { fieldId: string; page?: number; pageSize?: number };

export async function readWorkflowFieldOptions(client: OaClient, operator: VerifiedOaOperator, input: OptionsInput) {
  const { fieldId, page = 1, pageSize = 20 } = input;
  if (!/^[1-9][0-9]{0,18}(?![\s\S])/u.test(fieldId) || BigInt(fieldId) > 9223372036854775807n) {
    throw new CliError('INVALID_INPUT', 'Use a positive OA Long field ID.', { exitCode: 2 });
  }
  const wireId = (JSON as JSON & { rawJSON(value: string): object }).rawJSON(fieldId);
  const { data } = await client.request({ method: 'POST', path: '/api/workflow/core/paService/v1/getFieldOption',
    json: operator.json({ fieldId: wireId, pageNo: page, pageSize }) }, { preserveNumbers: ['id'], signal: client.budget.signal });
  operator.query();
  if (!object(data) || typeof data.total !== 'number' || !Number.isSafeInteger(data.total) || data.total < 0 ||
    !Number.isSafeInteger(data.maxPage) || (data.maxPage !== Math.ceil(data.total / pageSize) && !(data.total === 0 && data.maxPage === 1)) ||
    !Array.isArray(data.data) || data.data.length !== Math.min(pageSize, Math.max(0, data.total - (page - 1) * pageSize))) return invalid();
  const seen = new Set<string>();
  const items = data.data.map((entry: unknown) => {
    if (!object(entry) || typeof entry.id !== 'string' || !/^(0|[1-9][0-9]{0,18})(?![\s\S])/u.test(entry.id) ||
      BigInt(entry.id) > 9223372036854775807n || seen.has(entry.id) || typeof entry.name !== 'string' ||
      !entry.name.trim() || entry.name.length > 1024) return invalid();
    seen.add(entry.id);
    return { optionId: entry.id, name: entry.name };
  });
  const nextPage = page * pageSize < data.total ? page + 1 : null;
  if (nextPage !== null && nextPage > 1000000) return invalid();
  return { fieldId, page, pageSize, total: data.total, nextPage, items };
}

export async function runWorkflowFieldOptions(input: OptionsInput, context: OaInvocationContext) {
  return withOaClient(context, async client => readWorkflowFieldOptions(client, await verifyOaOperator(client), input), { requireOperator: true });
}
