import type { AnySchema } from 'ajv';
import { CliError } from '../runtime/errors.js';
import { hashWriteInput } from '../runtime/write-execution.js';

export interface RawRoute {
  readonly provider: 'oa'; readonly method: 'GET' | 'POST'; readonly path: string; readonly operation: string;
}

/** Source-confirmed read entry points only. Paths identify existing operations, never a fetch destination. */
export const rawRoutes: readonly RawRoute[] = Object.freeze([
  { provider: 'oa', method: 'POST', path: '/api/hrm/restful/queryEmployee', operation: 'oa.person.resolve' },
  { provider: 'oa', method: 'POST', path: '/api/workflow/list/paService/v1/getToDoWorkflowRequestList', operation: 'oa.workflow.todo' },
  { provider: 'oa', method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest', operation: 'oa.workflow.detail' },
  { provider: 'oa', method: 'GET', path: '/workflow/v2/getFieldById', operation: 'oa.workflow.fields' },
  { provider: 'oa', method: 'POST', path: '/api/inc/biz/v1/sync', operation: 'oa.invoice.query' },
  { provider: 'oa', method: 'POST', path: '/api/inc/biz/v1/get', operation: 'oa.invoice.inspect' },
].map(route => Object.freeze(route as RawRoute)));

interface ExistingDefinition {
  readonly id: string; readonly effects: readonly string[]; readonly metered?: true;
  readonly inputSchema: AnySchema; readonly outputSchema: AnySchema;
}

/** Called with the existing registry to reuse its schemas without importing that registry or making a cycle. */
export function buildRawSchemas(definitions: readonly ExistingDefinition[]): { inputSchema: AnySchema; outputSchema: AnySchema } {
  const keys = rawRoutes.map(route => `${route.provider}\n${route.method}\n${route.path}`);
  if (new Set(keys).size !== keys.length) throw new Error('Ambiguous raw route identity');
  const targets = rawRoutes.map(route => {
    const matches = definitions.filter(definition => definition.id === route.operation);
    const definition = matches[0];
    if (matches.length !== 1 || !definition || definition.id === 'api.raw' || definition.metered ||
        definition.effects.length !== 1 || definition.effects[0] !== 'read') throw new Error('Raw routes must map to existing unmetered read operations');
    return { route, definition };
  });
  return {
    inputSchema: { oneOf: targets.map(({ route, definition }) => ({
      type: 'object', additionalProperties: false, required: ['provider', 'method', 'path', 'input'], properties: {
        provider: { const: route.provider }, method: { const: route.method }, path: { const: route.path }, input: definition.inputSchema,
      },
    })) },
    outputSchema: { anyOf: targets.map(({ definition }) => definition.outputSchema) },
  };
}

function invalid(): never { throw new CliError('INVALID_INPUT', 'Raw input must contain only provider, method, path and the operation business input.', { exitCode: 2 }); }
export function unsupportedRawEndpoint(): never {
  throw new CliError('UNSUPPORTED_ENDPOINT', 'This provider, method and path is not an approved raw endpoint.', {
    exitCode: 6, hint: 'Inspect schema api.raw for the finite supported endpoint and business input pairs.',
  });
}

/** Also run before the union schema check so an unknown well-formed route has the promised exit6. */
export function resolveRawRoute(value: unknown): RawRoute {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  try { hashWriteInput(value); } catch { return invalid(); }
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).length !== 4 || Object.keys(raw).some(key => !['provider', 'method', 'path', 'input'].includes(key)) ||
      typeof raw.provider !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(raw.provider) ||
      typeof raw.method !== 'string' || !/^[A-Z]{1,16}$/u.test(raw.method) ||
      typeof raw.path !== 'string' || !raw.path || raw.path.length > 1024 ||
      raw.input === null || typeof raw.input !== 'object' || Array.isArray(raw.input)) invalid();
  const route = rawRoutes.find(candidate => candidate.provider === raw.provider && candidate.method === raw.method && candidate.path === raw.path);
  if (!route) unsupportedRawEndpoint();
  return route;
}
