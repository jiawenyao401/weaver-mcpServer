import { createHash, randomUUID } from 'node:crypto';
import { Ajv } from 'ajv';
import { CliError } from '../runtime/errors.js';
import { createConfiguredCredentialStore } from '../runtime/credentials.js';
import { LocalState } from '../runtime/state.js';
import { envelopeSchema, failureEnvelope, successEnvelope, type Envelope } from '../runtime/envelope.js';
import { runOaAuth, runOaAuthAtom, type OaAuthStatus } from '../providers/oa/session.js';
import { runOaIdentity } from '../providers/oa/identity.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import type { Principal, ServiceConfig } from './config.js';

export const authActions = ['login', 'status', 'refresh', 'logout'] as const;
export type AuthAction = typeof authActions[number];
type AppCredential = { appKey: string; appSecret: string };
type AuthInput = { input: { connection: string; operatorId?: string } & Partial<AppCredential> };
const connectionName = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' };
const operatorId = { type: 'string', pattern: '^[1-9][0-9]{0,127}$' };
const secret = { type: 'string', minLength: 1, maxLength: 1024, not: { pattern: '[\\u0000-\\u001f\\u007f]' } };
const statusSchema = { type: 'object', additionalProperties: false,
  required: ['contractVersion', 'connection', 'operatorId', 'status', 'accessExpiresAt', 'cleanupPending'],
  properties: { contractVersion: { const: 1 }, connection: connectionName, operatorId,
    status: { enum: ['logged-out', 'active', 'refresh-required', 'expired', 'authenticating', 'uncertain'] },
    accessExpiresAt: { type: ['integer', 'null'], minimum: 0 }, cleanupPending: { type: 'boolean' }, renewed: { type: 'boolean' } } };
const descriptions = {
  login: 'Establish the deployed OA connection for its authorized operator.',
  status: 'Read the current local OA application session status.',
  refresh: 'Renew a previously established OA application session.',
  logout: 'Remove the selected profile binding and retire its application session when unused.',
};
function definition(action: AuthAction): Tool {
  const login = action === 'login';
  return {
    name: `oa_auth_${action}`, description: descriptions[action],
    inputSchema: { type: 'object', additionalProperties: false, required: ['input'], properties: {
      input: { type: 'object', additionalProperties: false,
        required: login ? ['connection', 'operatorId', 'appKey', 'appSecret'] : ['connection'],
        properties: { connection: connectionName, ...(login ? { operatorId, appKey: secret, appSecret: secret } : {}) } },
    } },
    outputSchema: envelopeSchema(`oa.auth.${action}`, statusSchema),
    annotations: { readOnlyHint: action === 'status', destructiveHint: action !== 'status', openWorldHint: action !== 'status' },
  };
}

const ajv = new Ajv({ strict: true, allowUnionTypes: true });
export const authTools = authActions.map(definition);
const validators = authTools.map(tool => ajv.compile<AuthInput>(tool.inputSchema));
export const authActionFor = (name: string) => authActions.find(action => `oa_auth_${action}` === name);

function credentialScope(config: ServiceConfig, principal: Principal): string {
  const connection = config.connections.get(principal.profile)!;
  return createHash('sha256').update(JSON.stringify(['oa-mcp-app:v1', config.coreConfig, principal.profile, connection.id])).digest('hex');
}

async function readApp(config: ServiceConfig, scope: string, reference: string | null | undefined): Promise<AppCredential | undefined> {
  if (!reference) return;
  const { store } = await createConfiguredCredentialStore({ stateHome: config.stateHome, env: config.runtime.env! });
  const text = await store.read(scope, reference);
  return text === undefined ? undefined : JSON.parse(text) as AppCredential;
}

function invocation(config: ServiceConfig, principal: Principal, signal: AbortSignal, credential?: AppCredential) {
  return { profile: principal.profile, timeoutMs: config.timeoutMs, signal, config: { ...config.runtime, env: {
    ...config.runtime.env,
    ...(credential ? { M8_OA_APP_KEY: credential.appKey, M8_OA_APP_SECRET: credential.appSecret } : {}),
  } } };
}

export async function businessInvocation(config: ServiceConfig, principal: Principal, signal: AbortSignal, requireApp: boolean) {
  const scope = credentialScope(config, principal);
  const state = new LocalState(config.stateHome);
  try {
    const credential = await readApp(config, scope, state.getAuth(scope)?.secretRef);
    if (requireApp && !credential) throw new CliError('OA_LOGIN_REQUIRED', 'Run oa-cli auth login for this connection.', { exitCode: 3 });
    return invocation(config, principal, signal, credential);
  }
  finally { state.close(); }
}

function toolResult(envelope: Envelope, code: number): CallToolResult {
  const text = JSON.stringify(envelope);
  return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text), isError: !envelope.ok,
    _meta: { 'huaqing/exitCode': code } };
}

export function publicServiceFailure(operation: string, error: unknown): CallToolResult {
  const { envelope, exitCode } = failureEnvelope(operation, error, randomUUID());
  return toolResult(envelope, exitCode);
}

export async function runAuthTool(
  config: ServiceConfig, principal: Principal, action: AuthAction, args: unknown, signal: AbortSignal,
): Promise<CallToolResult> {
  const operation = `oa.auth.${action}`;
  try {
    const validate = validators[authActions.indexOf(action)]!;
    if (!validate(args)) throw new CliError('INVALID_INPUT', 'Invalid OA authentication tool input.');
    const { connection, operatorId, appKey, appSecret } = args.input;
    const selected = config.connections.get(principal.profile)!;
    if (connection !== selected.id || (operatorId !== undefined && operatorId !== selected.operatorId))
      throw new CliError('OA_PERMISSION_DENIED', 'The OA connection or operator is outside the authorized scope.', { exitCode: 4 });
    const outcome = await session(config, principal, action, signal, appKey === undefined ? undefined : { appKey, appSecret: appSecret! });
    const { status, accessExpiresAt, cleanupPending } = outcome;
    const data = { contractVersion: 1, connection, operatorId: selected.operatorId, status, accessExpiresAt, cleanupPending,
      ...('renewed' in outcome ? { renewed: outcome.renewed } : {}) };
    return toolResult(successEnvelope(operation, data, randomUUID()), 0);
  } catch (error) {
    return publicServiceFailure(operation, error);
  }
}

async function session(
  config: ServiceConfig, principal: Principal, action: AuthAction, signal: AbortSignal, candidate?: AppCredential,
): Promise<OaAuthStatus> {
  const scope = credentialScope(config, principal);
  if (action === 'status') {
    const status = await runOaAuth(action, invocation(config, principal, signal));
    if (status.status === 'logged-out') {
      let state: LocalState;
      try { state = new LocalState(config.stateHome, { readOnly: true }); }
      catch { return status; }
      try {
        return { ...status, cleanupPending: status.cleanupPending || Boolean(state.getAuth(scope)?.secretRef) };
      } finally { state.close(); }
    }
    if (status.status !== 'active' && status.status !== 'refresh-required') return status;
    const state = new LocalState(config.stateHome, { readOnly: true });
    try {
      const enrollment = state.getAuth(scope);
      if (await readApp(config, scope, enrollment?.secretRef)) return status;
      return { ...status, status: (enrollment?.leaseUntil ?? 0) > Date.now() ? 'authenticating' : 'uncertain' };
    } finally { state.close(); }
  }
  const state = new LocalState(config.stateHome);
  try {
    const lease = state.claimAuth(scope, config.timeoutMs * 2 + 10000);
    if (!lease) throw new CliError('OA_AUTH_BUSY', 'Another OA authentication action is ongoing.', { exitCode: 5, retryable: true });
    try {
      const previousRef = lease.secretRef;
      const existing = action === 'logout' ? undefined : await readApp(config, scope, previousRef);
      if (action === 'refresh') {
        if (!existing) throw new CliError('OA_LOGIN_REQUIRED', 'Run oa-cli auth login for this connection.', { exitCode: 3 });
        return await runOaAuthAtom('refresh', invocation(config, principal, signal, existing)) as OaAuthStatus;
      }
      const { store } = await createConfiguredCredentialStore({ stateHome: config.stateHome, env: config.runtime.env! });
      if (action === 'logout') {
        const status = await runOaAuth(action, invocation(config, principal, signal));
        try {
          if (previousRef) await store.remove(scope, previousRef);
          if (!state.publishAuth(lease, null)) throw uncertain();
        } catch { throw uncertain(); }
        return status;
      }
      if (!candidate) throw new CliError('INVALID_INPUT', 'OA application credentials are required.');
      if (existing && (existing.appKey !== candidate.appKey || existing.appSecret !== candidate.appSecret)) {
        throw new CliError('AUTH_BINDING_CONFLICT', 'Log out this connection before replacing the OA application credentials.', { exitCode: 2 });
      }
      const context = invocation(config, principal, signal, candidate);
      const reference = existing ? previousRef! : await store.create(scope, JSON.stringify(candidate));
      let dispositionKnown = existing !== undefined;
      try {
        const status = await runOaAuth('login', context);
        await runOaIdentity('verify', context);
        // The service can use this binding only after the exact operator was confirmed.
        if (!existing) {
          dispositionKnown = true; // Preserve the encrypted slot if its publication result is uncertain.
          let committed: boolean;
          try { committed = state.publishAuth(lease, reference); }
          catch { throw uncertain(); }
          if (!committed) {
            dispositionKnown = false;
            throw uncertain();
          }
        }
        return status;
      } finally {
        if (!dispositionKnown) await store.remove(scope, reference).catch(() => {});
      }
    } finally {
      state.releaseAuth(lease);
    }
  } finally { state.close(); }
}

function uncertain() {
  return new CliError('AUTH_COMMIT_UNCERTAIN', 'Check the OA session status before retrying.', { exitCode: 11 });
}
