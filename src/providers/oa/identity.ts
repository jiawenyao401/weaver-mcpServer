import { CliError } from '../../runtime/errors.js';
import type { LocalState, OperatorVerification } from '../../runtime/state.js';
import { OaPersonResolver, requireOaOperatorId } from './person.js';
import { OaBudget, loadOaProfile, hasOaState, openOaState, withOaClient,
  type OaClient, type OaInvocationContext, type OaProfile } from './session.js';

const verificationTtlMs = 15 * 60_000;
const source = 'oa.queryEmployee.id' as const;
type Profile = Omit<OaProfile, 'env'>;

export interface OaIdentityStatus {
  provider: 'oa'; profile: string; connection: string; operatorId: string | null;
  verificationStatus: 'not-configured' | 'unverified' | 'verified' | 'expired' | 'stale';
  verifiedAt: number | null; expiresAt: number | null; source: typeof source | null;
  permissionsVerified: false;
}

function view(profile: Profile, record?: OperatorVerification, currentScope?: string, now = Date.now()): OaIdentityStatus {
  const operatorId = profile.connection.operatorId ?? null;
  const base = { provider: 'oa' as const, profile: profile.profile, connection: profile.connectionId, operatorId,
    verifiedAt: record?.verifiedAt ?? null, expiresAt: record?.expiresAt ?? null,
    source: record?.source ?? null, permissionsVerified: false as const };
  if (!operatorId) return { ...base, verificationStatus: 'not-configured' };
  if (!record) return { ...base, verificationStatus: 'unverified' };
  if (record.contextHash !== profile.contextHash || record.operatorId !== operatorId || record.scope !== currentScope) {
    return { ...base, verificationStatus: 'stale' };
  }
  return { ...base, verificationStatus: now < record.verifiedAt || now >= record.expiresAt ? 'expired' : 'verified' };
}

function noOperatorOverride(fields: object): void {
  if (fields === null || Array.isArray(fields) || typeof fields !== 'object' ||
      Object.keys(fields).some(key => /^(?:userid|operatorid)$/.test(key.replaceAll('_', '').toLowerCase()))) {
    throw new CliError('OA_OPERATOR_OVERRIDE', 'Business parameters cannot override the configured OA operator.', { exitCode: 2 });
  }
}

export interface VerifiedOaOperator {
  readonly operatorId: string;
  /** Populated only for callers that require the applicant's organization. */
  readonly departmentId?: string | null;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  /** For endpoints requiring string query values. */
  query(fields?: Record<string, string>): Record<string, string>;
  /** For endpoints requiring an exact JSON integer; never converts the ID to Number. */
  json(fields?: Record<string, unknown>): Record<string, unknown>;
}

/** Always verifies the configured actor; personnel search itself never changes that configuration. */
export async function verifyOaOperator(client: OaClient, options: { now?: () => number; includeDepartment?: boolean | 'if-known' } = {}): Promise<VerifiedOaOperator> {
  const { profile, budget, state, scope } = client;
  const operatorId = requireOaOperatorId(profile.connection.operatorId);
  const now = options.now ?? Date.now;
  const verifiedAt = now();
  const expiresAt = verifiedAt + verificationTtlMs;
  if (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0 || !Number.isSafeInteger(expiresAt)) {
    throw new CliError('OA_IDENTITY_CLOCK_INVALID', 'The local verification clock is invalid.', { exitCode: 6 });
  }
  budget.check();
  let begun: boolean;
  try { begun = state.beginOperatorVerification(profile.binding, scope, verifiedAt); }
  catch { throw new CliError('IDENTITY_COMMIT_UNCERTAIN', 'The local OA verification attempt could not be recorded.', {
    exitCode: 11, hint: 'Read oa identity show before repeating verification.',
  }); }
  if (!begun) throw new CliError('OA_IDENTITY_CHANGED', 'The OA session, verification clock or a newer check prevents verification.', {
    exitCode: 6, hint: 'Check the selected profile and repeat verification after the current check.',
  });
  const resolver = new OaPersonResolver({ request: (request, options) => client.request(request, { ...options, rejectUnsafeIntegers: true }) });
  const person: { operatorId: string; departmentId?: string | null } = options.includeDepartment
    ? await resolver.resolveApplicant(operatorId, { signal: budget.signal }, options.includeDepartment === 'if-known' ? 'if-known' : undefined)
    : await resolver.resolve({ id: operatorId }, { signal: budget.signal });
  budget.check();
  if (person.operatorId !== operatorId) throw new CliError('OA_OPERATOR_ID_INVALID', 'OA returned a different personnel ID.', { exitCode: 6 });
  if (now() < verifiedAt || now() >= expiresAt) {
    throw new CliError('OA_IDENTITY_CLOCK_INVALID', 'The verification time window was exceeded or the clock changed.', { exitCode: 6 });
  }
  const record: OperatorVerification = { scope, contextHash: profile.contextHash, operatorId, verifiedAt, expiresAt, source };
  let saved: boolean;
  try { saved = state.saveOperatorVerification(profile.binding, record); }
  catch { throw new CliError('IDENTITY_COMMIT_UNCERTAIN', 'The local OA verification record could not be confirmed.', {
    exitCode: 11, hint: 'Read oa identity show before repeating verification.',
  }); }
  if (!saved) throw new CliError('OA_IDENTITY_CHANGED', 'The OA session or verification record changed while the check was running.', {
    exitCode: 6, hint: 'Check the selected profile and repeat verification.',
  });
  function check(): void {
    budget.check();
    const current = state.getOperatorVerification(profile.binding);
    if (now() < verifiedAt || now() >= expiresAt || profile.connection.operatorId !== operatorId ||
        state.getAuthBinding(profile.binding) !== scope || !current || current.scope !== scope ||
        current.contextHash !== record.contextHash || current.operatorId !== operatorId ||
        current.verifiedAt !== verifiedAt || current.expiresAt !== expiresAt || current.source !== source) {
      throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'The OA operator verification is no longer usable for this invocation.', { exitCode: 6 });
    }
  }
  return Object.freeze({ operatorId, verifiedAt, expiresAt, ...(person.departmentId === undefined ? {} : { departmentId: person.departmentId }),
    query: (fields: Record<string, string> = {}) => { check(); noOperatorOverride(fields); return { ...fields, userid: operatorId }; },
    json: (fields: Record<string, unknown> = {}) => {
      check(); noOperatorOverride(fields);
      const raw = (JSON as JSON & { rawJSON(text: string): object }).rawJSON(operatorId);
      return { ...fields, userid: raw };
    },
  });
}

export async function runOaPersonResolve(input: { id?: string; name?: string }, context: OaInvocationContext): Promise<{ operatorId: string; name: string }> {
  return withOaClient(context, client => new OaPersonResolver({ request: client.request }).resolve(input, { signal: client.budget.signal }),
    { rejectUnsafeIntegers: true });
}

export async function runOaIdentity(action: 'show' | 'verify', context: OaInvocationContext): Promise<OaIdentityStatus> {
  if (action === 'verify') return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    client.markCommitted();
    return view(client.profile, { scope: client.scope, contextHash: client.profile.contextHash, operatorId: operator.operatorId,
      verifiedAt: operator.verifiedAt, expiresAt: operator.expiresAt, source }, client.scope);
  }, { rejectUnsafeIntegers: true, requireOperator: true });

  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  let state: LocalState | undefined;
  try {
    const profile = await loadOaProfile(context, budget);
    if (!profile.connection.operatorId || !await hasOaState(profile, budget)) return view(profile);
    state = openOaState(profile, budget, true);
    const result = view(profile, state.getOperatorVerification(profile.binding), state.getAuthBinding(profile.binding));
    budget.check();
    return result;
  } finally { state?.close(); budget.dispose(); }
}
