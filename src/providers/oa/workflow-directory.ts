import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator } from './identity.js';
import { findOaDepartments } from './organization.js';
import { OaPersonResolver } from './person.js';
import { withOaClient, type OaInvocationContext } from './session.js';

interface Input { kind: 'person' | 'department'; name: string }
const kind = { enum: ['person', 'department'] };
const name = { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+(?![\\s\\S])' };
const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
const nullableId = { anyOf: [id, { type: 'null' }] };
export const directoryCandidatesInputSchema = {
  type: 'object', additionalProperties: false, required: ['kind', 'name'],
  properties: { kind, name }
};
const candidate = {
  id, name, departmentId: nullableId, departmentName: { anyOf: [name, { type: 'null' }] },
  subcompanyId: nullableId, parentId: nullableId
};
export const directoryCandidatesOutputSchema = {
  type: 'object', additionalProperties: false, required: ['kind', 'name', 'match', 'candidates'],
  properties: {
    kind, name, match: { enum: ['none', 'unique', 'multiple'] }, candidates: {
      type: 'array', maxItems: 100,
      items: { type: 'object', additionalProperties: false, required: Object.keys(candidate), properties: candidate }
    }
  }
};

export function runDirectoryCandidates(input: Input, context: OaInvocationContext) {
  const exact = input.name.trim().normalize('NFC');
  if (!exact) throw new CliError('INVALID_INPUT', 'Provide a formal person or department name.', { exitCode: 2 });
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const candidates = input.kind === 'person'
      ? await new OaPersonResolver({ request: (request, options) => client.request(request, { ...options, rejectUnsafeIntegers: true }) })
        .candidates(exact, { signal: client.budget.signal })
      : await findOaDepartments(client, exact);
    operator.query();
    return { kind: input.kind, name: exact, match: candidates.length === 0 ? 'none' : candidates.length === 1 ? 'unique' : 'multiple', candidates };
  }, { requireOperator: true });
}
