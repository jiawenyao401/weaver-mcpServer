import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, getProfile, selectProfile, resolveConfigPaths, type ConfigOptions, type OaConnectionConfig } from '../../runtime/config.js';
import { createConfiguredCredentialStore, resolveCredentialReference, type CredentialStore } from '../../runtime/credentials.js';
import { LocalState, type AuthLease, type AuthState, type LocalStateOptions } from '../../runtime/state.js';
import { CliError } from '../../runtime/errors.js';
import { deriveWriteScope } from '../../runtime/write-execution.js';
import { OaAuth, type OaAuthSession } from './auth.js';
import { requireOaOperatorId } from './person.js';
import { OaTransport, isOaCredential, type OaCallOptions, type OaRequest } from './transport.js';

type SessionStatus = 'logged-out' | 'active' | 'refresh-required' | 'expired' | 'authenticating' | 'uncertain';
type CacheStatus = { status: SessionStatus; accessExpiresAt: number | null; cleanupPending: boolean };
type Store = { store: CredentialStore; id: string };
type Auth = Pick<OaAuth, 'login' | 'refresh'> & Partial<Pick<OaAuth, 'getCode' | 'exchangeCode'>>;
const earlyExpiryMs = 60_000;
const authorizationCodeTtlMs = 600_000;
const timeout = Symbol('auth deadline');

export interface OaAuthStatus extends CacheStatus {
  provider: 'oa';
  profile: string;
  connection: string;
  operatorId: string | null;
  remoteVerified: false;
}

export interface OaAuthRenewal extends OaAuthStatus { renewed: boolean }
export interface OaAuthorizationStatus { codeIssued: true; expiresAt: number }

function error(code: string, message: string, exitCode: number, hint?: string): CliError {
  return new CliError(code, message, { exitCode, ...(hint === undefined ? {} : { hint }) });
}

function codeUnavailable(): CliError {
  return error('OA_AUTH_CODE_UNAVAILABLE', 'Issue a fresh OA authorization code in the selected profile before exchanging it.', 3);
}
function loginRequired(): CliError {
  return error('OA_LOGIN_REQUIRED', 'The selected profile requires OA login.', 3, 'Run huaqing auth login --provider oa for this profile.');
}
function uncertain(): CliError {
  return error('AUTH_SESSION_UNCERTAIN', 'The OA authentication result is uncertain; the old refresh token will not be replayed.', 11,
    'Pause OA calls and check the same profile with huaqing_auth_status (MCP) or huaqing auth status --provider oa. If still uncertain, recover with an authorized huaqing auth login --provider oa in that profile.');
}
function commitUncertain(): CliError {
  return error('AUTH_COMMIT_UNCERTAIN', 'The local OA session change could not be confirmed.', 11,
    'Inspect auth status before trying another authentication operation.');
}
function storeMismatch(): CliError {
  return error('AUTH_STORE_MISMATCH', 'The configured credential store differs from the stored OA session.', 3,
    'Restore the original credential store and key before logging out or refreshing this session.');
}
function bindingConflict(): CliError {
  return error('AUTH_BINDING_CONFLICT', 'This profile is bound to different application credentials.', 2,
    'Run auth logout for this profile before logging in with changed application credentials.');
}

/** Every async step shares this deadline; SQLite cleanup completes before callers close the state. */
export class OaBudget {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly at: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cancel = () => this.controller.abort();
  constructor(readonly milliseconds: number, readonly external?: AbortSignal) {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 300000) {
      throw error('INVALID_TIMEOUT', 'Timeout must be between 1 and 300000 milliseconds.', 2);
    }
    this.at = performance.now() + milliseconds;
    this.timer = setTimeout(() => this.controller.abort(timeout), milliseconds);
    external?.addEventListener('abort', this.cancel, { once: true });
    if (external?.aborted) this.cancel();
  }
  check(): void {
    if (!this.signal.aborted && performance.now() >= this.at) this.controller.abort(timeout);
    if (this.signal.aborted) {
      throw this.signal.reason === timeout
        ? error('OA_TIMEOUT', 'The OA authentication deadline was exceeded.', 5)
        : error('CANCELLED', 'OA authentication was cancelled.', 130);
    }
  }
  async wait<T>(run: () => Promise<T>): Promise<T> {
    this.check();
    let cancel = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => { try { this.check(); } catch (failure) { reject(failure); } };
      this.signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => { this.check(); return run(); }), aborted]);
      this.check();
      return result;
    } catch (failure) {
      this.check();
      throw failure;
    } finally { this.signal.removeEventListener('abort', cancel); }
  }
  dispose(): void {
    clearTimeout(this.timer);
    this.external?.removeEventListener('abort', this.cancel);
  }
}

function cached(row: AuthState | undefined, now: number): CacheStatus {
  if (!row || row.status === 'empty') return { status: 'logged-out', accessExpiresAt: null, cleanupPending: false };
  let status: SessionStatus;
  if (row.status === 'dispatching') status = (row.leaseUntil ?? 0) > now ? 'authenticating' : 'uncertain';
  else if (row.status === 'uncertain' || !row.secretRef || !row.storeId || row.accessExpiresAt === null) status = 'uncertain';
  else status = row.accessExpiresAt <= now ? 'expired' : row.accessExpiresAt <= now + earlyExpiryMs ? 'refresh-required' : 'active';
  return { status, accessExpiresAt: row.accessExpiresAt, cleanupPending: false };
}

function decodeSession(text: string | undefined, row: AuthState): OaAuthSession {
  if (text === undefined) throw loginRequired();
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
    const record = value as Record<string, unknown>;
    if (record.schemaVersion !== 1 || Object.keys(record).length !== 5 ||
        !isOaCredential(record.accessToken) || !isOaCredential(record.refreshToken) ||
        !Number.isSafeInteger(record.expiresIn) || (record.expiresIn as number) <= 0 ||
        !Number.isSafeInteger(record.accessExpiresAt) || (record.accessExpiresAt as number) <= 0 ||
        record.accessExpiresAt !== row.accessExpiresAt) throw new Error();
    return { accessToken: record.accessToken, refreshToken: record.refreshToken,
      expiresIn: record.expiresIn as number, accessExpiresAt: record.accessExpiresAt as number };
  } catch { throw error('OA_SESSION_INVALID', 'The stored OA session is incomplete or invalid.', 3); }
}

/** Shared application session; callers never manage leases, secret versions or uncertain refreshes. */
export class OaSessionManager {
  readonly #now: () => number;
  constructor(readonly options: {
    state: LocalState; scope: string; binding: string;
    authorizationScope?: string;
    loadStore: () => Promise<Store>; auth?: Auth; now?: () => number; timeoutMs?: number;
  }) { this.options = { ...options }; this.#now = options.now ?? Date.now; }

  status(): CacheStatus {
    const { state, binding } = this.options;
    const scope = state.getAuthBinding(binding);
    return { ...cached(scope ? state.getAuth(scope) : undefined, this.#now()),
      cleanupPending: scope ? state.getAuthCleanup(scope).length > 0 : false };
  }

  async login(options: { signal?: AbortSignal } = {}): Promise<CacheStatus> {
    return this.#operate('login', options.signal) as Promise<CacheStatus>;
  }
  async getToken(options: { signal?: AbortSignal } = {}): Promise<string> {
    return this.#operate('token', options.signal) as Promise<string>;
  }
  async logout(options: { signal?: AbortSignal } = {}): Promise<CacheStatus> {
    return this.#operate('logout', options.signal) as Promise<CacheStatus>;
  }

  async exchangeCode(options: { signal?: AbortSignal } = {}): Promise<CacheStatus> {
    return this.#operate('exchange', options.signal) as Promise<CacheStatus>;
  }

  async renew(options: { signal?: AbortSignal } = {}): Promise<CacheStatus & { renewed: boolean }> {
    return this.#operate('refresh', options.signal) as Promise<CacheStatus & { renewed: boolean }>;
  }

  async issueCode(signal?: AbortSignal): Promise<OaAuthorizationStatus> {
    const { state, authorizationScope: scope, auth } = this.options;
    if (!scope || !auth?.getCode) throw codeUnavailable();
    const budget = new OaBudget(this.options.timeoutMs ?? 30000, signal);
    let lease: AuthLease | undefined, slot: Store | undefined, reference: string | undefined;
    let publishAttempted = false;
    try {
      lease = await this.#claim(budget, scope);
      slot = await budget.wait(this.options.loadStore);
      const previous = state.getAuth(scope);
      if (previous?.storeId && previous.storeId !== slot.id) throw storeMismatch();
      if (!state.markAuthDispatch(lease)) throw uncertain();
      const expiresAt = this.#now() + authorizationCodeTtlMs;
      const code = await budget.wait(() => auth.getCode!({ signal: budget.signal }));
      const creation = slot.store.create(scope, JSON.stringify({ code, expiresAt, applicationScope: this.options.scope }));
      try { reference = await budget.wait(() => creation); }
      catch (failure) {
        void creation.then(value => slot!.store.remove(scope, value)).catch(() => {});
        throw failure;
      }
      budget.check();
      publishAttempted = true;
      if (!state.publishSession(lease, { secretRef: reference, accessExpiresAt: expiresAt, storeId: slot.id })) {
        void slot.store.remove(scope, reference).catch(() => {});
        throw uncertain();
      }
      await this.#cleanup(slot, budget, scope);
      return { codeIssued: true, expiresAt };
    } finally {
      if (slot && reference && !publishAttempted) void slot.store.remove(scope, reference).catch(() => {});
      if (lease) { try { state.releaseAuth(lease); } catch { /* Leave a dispatch marker for safe recovery. */ } }
      budget.dispose();
    }
  }

  async discardCode(signal?: AbortSignal): Promise<void> {
    const { state, authorizationScope: scope } = this.options;
    if (!scope || !state.getAuth(scope)) return;
    const budget = new OaBudget(this.options.timeoutMs ?? 30000, signal);
    let lease: AuthLease | undefined;
    try {
      lease = await this.#claim(budget, scope);
      if (!state.getAuth(scope)?.secretRef) return;
      if (!state.retireAuthCredential(lease)) throw commitUncertain();
      const store = await budget.wait(this.options.loadStore).catch(() => undefined);
      if (store) await this.#cleanup(store, budget, scope);
    } finally {
      if (lease) { try { state.releaseAuth(lease); } catch { /* The lease expires if the state became unavailable. */ } }
      budget.dispose();
    }
  }

  async #takeCode(configured: Store, budget: OaBudget): Promise<string> {
    const { state, authorizationScope: scope } = this.options;
    if (!scope || !this.options.auth?.exchangeCode) throw codeUnavailable();
    const lease = await this.#claim(budget, scope);
    try {
      const row = state.getAuth(scope);
      if (row?.status !== 'ready' || !row.secretRef || row.accessExpiresAt === null) throw codeUnavailable();
      if (row.storeId !== configured.id) throw storeMismatch();
      const text = row.accessExpiresAt > this.#now() ? await budget.wait(() => configured.store.read(scope, row.secretRef!)) : undefined;
      budget.check();
      if (!state.retireAuthCredential(lease)) throw commitUncertain();
      await this.#cleanup(configured, budget, scope);
      if (text === undefined || row.accessExpiresAt <= this.#now()) throw codeUnavailable();
      let cached: { code?: unknown; expiresAt?: unknown; applicationScope?: unknown };
      try { cached = JSON.parse(text) as typeof cached; } catch { throw codeUnavailable(); }
      if (!cached || !isOaCredential(cached.code) || cached.expiresAt !== row.accessExpiresAt || cached.applicationScope !== this.options.scope) throw codeUnavailable();
      return cached.code;
    } finally { try { state.releaseAuth(lease); } catch { /* The lease expires if the state became unavailable. */ } }
  }

  async #claim(budget: OaBudget, scope = this.options.scope): Promise<AuthLease> {
    for (;;) {
      budget.check();
      const lease = this.options.state.claimAuth(scope, budget.milliseconds + 5000);
      if (lease) return lease;
      await budget.wait(() => new Promise<void>(resolve => {
        const timer = setTimeout(finish, 25);
        function finish() { clearTimeout(timer); budget.signal.removeEventListener('abort', finish); resolve(); }
        budget.signal.addEventListener('abort', finish, { once: true });
      }));
    }
  }

  async #cleanup(configured: Store, budget: OaBudget, scope = this.options.scope): Promise<boolean> {
    const { state } = this.options;
    try {
      for (const item of state.getAuthCleanup(scope)) {
        if (item.storeId !== configured.id) return true;
        await budget.wait(() => configured.store.remove(scope, item.secretRef));
        state.ackAuthCleanup(scope, item.secretRef);
      }
      return state.getAuthCleanup(scope).length > 0;
    } catch { return true; }
  }

  async #operate(mode: 'login' | 'token' | 'logout' | 'exchange' | 'refresh', signal?: AbortSignal): Promise<(CacheStatus & { renewed?: boolean }) | string> {
    const budget = new OaBudget(this.options.timeoutMs ?? 30000, signal);
    const { state, scope, binding } = this.options;
    let lease: AuthLease | undefined;
    let dispatched = false;
    let deleting = false;
    let committed = false;
    let publicationAttempted = false;
    let newRef: string | undefined;
    let configured: Store | undefined;
    try {
      budget.check();
      const previousBinding = state.getAuthBinding(binding);
      if (previousBinding && previousBinding !== scope) throw bindingConflict();
      const needsExisting = mode === 'token' || mode === 'refresh';
      if (needsExisting && !previousBinding) throw loginRequired();
      if (mode === 'logout' && !previousBinding) return cached(undefined, this.#now());
      lease = await this.#claim(budget);
      const currentBinding = state.getAuthBinding(binding);
      if (currentBinding && currentBinding !== scope) throw bindingConflict();
      if (needsExisting && !currentBinding) throw loginRequired();
      const row = state.getAuth(scope)!;

      if (mode === 'logout') {
        const pending = state.getAuthCleanup(scope);
        if (currentBinding && state.countAuthBindings(scope) === 1 && (row.secretRef || pending.length)) {
          configured = await budget.wait(this.options.loadStore);
          if ((row.storeId && row.storeId !== configured.id) || pending.some(item => item.storeId !== configured!.id)) throw storeMismatch();
          budget.check();
          if (!state.markAuthDispatch(lease)) throw commitUncertain();
          deleting = true;
          if (row.secretRef) await budget.wait(() => configured!.store.remove(scope, row.secretRef!));
          for (const item of pending) {
            await budget.wait(() => configured!.store.remove(scope, item.secretRef));
            if (!state.ackAuthCleanup(scope, item.secretRef) && state.getAuthCleanup(scope).some(pending => pending.secretRef === item.secretRef)) {
              throw commitUncertain();
            }
          }
        }
        budget.check();
        let result;
        try { result = state.logoutAuth(lease, binding); } catch { throw commitUncertain(); }
        if (!result) throw commitUncertain();
        committed = true;
        return cached(undefined, this.#now());
      }

      if (needsExisting && row.status === 'uncertain') throw uncertain();
      configured = await budget.wait(this.options.loadStore);
      if (row.storeId && row.storeId !== configured.id) throw storeMismatch();
      let session: OaAuthSession | undefined;
      if (mode !== 'exchange' && row.status === 'ready' && row.secretRef) {
        const text = await budget.wait(() => configured!.store.read(scope, row.secretRef!));
        if (text === undefined && mode === 'login') session = undefined;
        else session = decodeSession(text, row);
        if (session && session.accessExpiresAt > this.#now() + earlyExpiryMs) {
          budget.check();
          if (mode === 'login') {
            try { if (!state.bindAuth(lease, binding)) throw commitUncertain(); } catch { throw commitUncertain(); }
            committed = true;
            return { ...cached(row, this.#now()), cleanupPending: await this.#cleanup(configured, budget) };
          }
          if (!state.releaseAuth(lease)) {
            if (!state.getAuthBinding(binding)) throw loginRequired();
            throw error('AUTH_SESSION_CHANGED', 'The OA session changed while its credential was being read.', 3);
          }
          committed = true;
          return mode === 'refresh'
            ? { ...cached(row, this.#now()), cleanupPending: state.getAuthCleanup(scope).length > 0, renewed: false }
            : session.accessToken;
        }
      }
      if (!this.options.auth) throw loginRequired();
      if (needsExisting && !session) throw loginRequired();
      const code = mode === 'exchange' ? await this.#takeCode(configured, budget) : undefined;
      const publishBinding = mode === 'login' || mode === 'exchange' ? binding : undefined;
      budget.check();
      if (!state.markAuthDispatch(lease, publishBinding)) throw uncertain();
      dispatched = true;
      const obtained = await budget.wait(() => code !== undefined ? this.options.auth!.exchangeCode!(code, { signal: budget.signal }) : session
        ? this.options.auth!.refresh(session.refreshToken, { signal: budget.signal })
        : this.options.auth!.login({ signal: budget.signal }));
      budget.check();
      const creation = configured.store.create(scope, JSON.stringify({ schemaVersion: 1, ...obtained }));
      try { newRef = await budget.wait(() => creation); } catch (failure) {
        void creation.then(reference => configured!.store.remove(scope, reference)).catch(() => {});
        throw failure;
      }
      budget.check();
      if (obtained.accessExpiresAt <= this.#now()) throw error('OA_AUTH_RESPONSE_INVALID', 'The new OA session has already expired.', 6);
      let published: boolean;
      try {
        publicationAttempted = true;
        published = state.publishSession(lease, { secretRef: newRef, accessExpiresAt: obtained.accessExpiresAt, storeId: configured.id },
          publishBinding);
      } catch { throw commitUncertain(); }
      if (!published) {
        void configured.store.remove(scope, newRef).catch(() => {});
        throw uncertain();
      }
      committed = true;
      const cleanupPending = await this.#cleanup(configured, budget);
      if (mode === 'token') return obtained.accessToken;
      return { ...cached({ ...row, status: 'ready', secretRef: newRef, accessExpiresAt: obtained.accessExpiresAt, storeId: configured.id }, this.#now()),
        cleanupPending, ...(mode === 'refresh' ? { renewed: true } : {}) };
    } catch (failure) {
      if (newRef && configured && !publicationAttempted) void configured.store.remove(scope, newRef).catch(() => {});
      if ((dispatched || deleting) && !committed) {
        if (lease) { try { state.markAuthUncertain(lease); } catch { /* The dispatch marker remains fail-closed. */ } }
        if (deleting) throw commitUncertain();
        if (failure instanceof CliError && failure.code === 'AUTH_COMMIT_UNCERTAIN') throw failure;
        if (failure instanceof CliError && ['OA_AUTH_FAILED', 'OA_PERMISSION_DENIED', 'OA_RATE_LIMITED',
          'OA_REQUEST_INVALID', 'OA_AUTH_CONFIG_INVALID'].includes(failure.code)) throw failure;
        throw uncertain();
      }
      throw failure;
    } finally {
      if (lease && !committed) { try { state.releaseAuth(lease); } catch { /* Never overwrite an expired or committed generation. */ } }
      budget.dispose();
    }
  }
}

function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function codeScope(profile: Omit<OaProfile, 'env'>): string {
  return hash(['oa:authorization-code:v1', profile.binding, profile.contextHash, profile.connection.operatorId ?? null]);
}

export interface OaInvocationContext {
  config: ConfigOptions; profile?: string; signal: AbortSignal; timeoutMs?: number;
}

export interface OaProfile {
  readonly profile: string;
  readonly connectionId: string;
  readonly connection: OaConnectionConfig;
  readonly binding: string;
  readonly contextHash: string;
  readonly stateHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly normalizedBase: string;
}

export async function pinOaContext<T extends OaInvocationContext>(context: T, budget: OaBudget): Promise<T> {
  const env = Object.freeze({ ...(context.config.env ?? process.env) });
  const options = { ...context.config, env, signal: budget.signal };
  const snapshot = await budget.wait(() => loadConfig(options));
  return { ...context, config: { ...options, snapshot }, signal: budget.signal };
}

/** Resolve and freeze one invocation's profile before reading secrets or issuing any request. */
export async function loadOaProfile(context: OaInvocationContext, budget: OaBudget): Promise<OaProfile> {
  const env = Object.freeze({ ...(context.config.env ?? process.env) });
  const options = { ...context.config, env, signal: budget.signal };
  const { config, path } = await budget.wait(() => loadConfig(options));
  const profile = getProfile(config, selectProfile(config, context.profile));
  const selected = profile.connections.oa;
  if (!selected || selected.config.provider !== 'oa') throw error('OA_CONNECTION_REQUIRED', 'The selected profile has no OA connection.', 2);
  const connection = selected.config as OaConnectionConfig;
  const { stateHome } = resolveConfigPaths(options);
  const normalizedBase = new URL(connection.baseUrl).href.replace(/\/+$/, '');
  const binding = hash(['oa:binding:v1', await budget.wait(() => realpath(path)), profile.name, 'oa']);
  const contextHash = hash(['oa:connection:v1', selected.id, connection.environment, normalizedBase, connection.tenantKey,
    connection.corpId, connection.appKeyRef, connection.appSecretRef,
    ...(connection.allowPrivateHttp === true ? ['allow-private-http:v1'] : [])]);
  return Object.freeze({ profile: profile.name, connectionId: selected.id, connection, stateHome, env, normalizedBase, binding, contextHash });
}

export async function hasOaState(profile: OaProfile, budget: OaBudget): Promise<boolean> {
  try { await budget.wait(() => lstat(join(profile.stateHome, 'state.sqlite3'))); return true; }
  catch (failure) {
    if (typeof failure === 'object' && failure !== null && 'code' in failure && failure.code === 'ENOENT') return false;
    throw failure;
  }
}

type OaStateConstructor<State extends LocalState> = new (directory: string, options?: LocalStateOptions) => State;

export function openOaState(profile: OaProfile, budget: OaBudget, readOnly: boolean): LocalState;
export function openOaState<State extends LocalState>(profile: OaProfile, budget: OaBudget, readOnly: boolean, State: OaStateConstructor<State>): State;
export function openOaState(profile: OaProfile, budget: OaBudget, readOnly: boolean, State: OaStateConstructor<LocalState> = LocalState): LocalState {
  budget.check();
  const state = new State(profile.stateHome, { readOnly,
    busyTimeoutMs: Math.max(1, Math.min(3000, Math.floor(budget.at - performance.now()))) });
  try { budget.check(); return state; } catch (failure) { state.close(); throw failure; }
}

export function oaWriteScope(profile: Omit<OaProfile, 'env'>, applicationScope: string) {
  return deriveWriteScope({ profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash,
    applicationScope, operatorId: requireOaOperatorId(profile.connection.operatorId) });
}

/** Route a write from its original application and operator scope without touching OA. */
export async function resolveOaWriteRecord(executionId: string, context: OaInvocationContext) {
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const pinned = await pinOaContext(context, budget);
    const profile = await loadOaProfile(pinned, budget);
    if (!await hasOaState(profile, budget)) throw loginRequired();
    const state = openOaState(profile, budget, true);
    try {
      const applicationScope = state.getAuthBinding(profile.binding);
      if (!applicationScope) throw loginRequired();
      const scope = oaWriteScope(profile, applicationScope);
      const record = state.getExecution(scope, { executionId });
      budget.check();
      if (!record) throw new CliError('EXECUTION_NOT_FOUND', 'No execution exists in the current OA application and operator scope.', { exitCode: 6 });
      return { operation: record.operation, config: pinned.config, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) };
    } finally { state.close(); }
  } finally { budget.dispose(); }
}

async function configuredSession(profile: OaProfile, state: LocalState, budget: OaBudget, rejectUnsafeIntegers = false) {
  const { connection, env, stateHome, normalizedBase, binding } = profile;
  const transport = new OaTransport({ baseUrl: connection.baseUrl, environment: connection.environment,
    ...(connection.allowPrivateHttp === undefined ? {} : { allowPrivateHttp: connection.allowPrivateHttp }),
    timeoutMs: budget.milliseconds, rejectUnsafeIntegers });
  const [appKey, appSecret] = await budget.wait(() => Promise.all([
    resolveCredentialReference(connection.appKeyRef, { env, signal: budget.signal }),
    resolveCredentialReference(connection.appSecretRef, { env, signal: budget.signal }),
  ]));
  budget.check();
  const identity = hash(['oa:application:v1', appKey, appSecret]);
  state.assertAuthEnvironment(identity, connection.environment);
  const scope = hash(['oa:session:v1', connection.environment, normalizedBase, connection.tenantKey, connection.corpId, identity]);
  const auth = new OaAuth(transport, { corpId: connection.corpId, appKey, appSecret });
  const manager = new OaSessionManager({ state, scope, binding, auth, timeoutMs: budget.milliseconds,
    authorizationScope: codeScope(profile),
    loadStore: () => createConfiguredCredentialStore({ stateHome, env }) });
  return { transport, manager, scope };
}

/** OA OpenAPI authorization steps share the same protected application session as business calls. */
export async function runOaAuthAtom(action: 'get-code' | 'token' | 'refresh', context: OaInvocationContext): Promise<OaAuthorizationStatus | OaAuthStatus | OaAuthRenewal> {
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const profile = await loadOaProfile(context, budget);
    if (action !== 'get-code' && !await hasOaState(profile, budget)) {
      throw action === 'token' ? codeUnavailable() : loginRequired();
    }
    const state = openOaState(profile, budget, false);
    try {
      const { manager } = await configuredSession(profile, state, budget);
      if (action === 'get-code') return await manager.issueCode(budget.signal);
      const status = action === 'token' ? await manager.exchangeCode({ signal: budget.signal }) : await manager.renew({ signal: budget.signal });
      return { provider: 'oa', profile: profile.profile, connection: profile.connectionId,
        operatorId: profile.connection.operatorId ?? null, remoteVerified: false, ...status };
    } finally { state.close(); }
  } finally { budget.dispose(); }
}

export interface OaClient<State extends LocalState = LocalState> {
  readonly profile: Omit<OaProfile, 'env'>;
  readonly scope: string;
  readonly state: State;
  readonly budget: OaBudget;
  markCommitted(): void;
  request(request: OaRequest, options?: OaCallOptions): Promise<Record<string, unknown>>;
  downloadFile(fileId: string, userid: string, module?: string): Promise<Response>;
}

export interface OaClientOptions {
  rejectUnsafeIntegers?: boolean;
  requireOperator?: boolean;
  checkProfile?: (profile: Pick<OaProfile, 'connection'>) => void;
}

/** Share authentication and transport for every OA operation. */
export function withOaClient<T>(context: OaInvocationContext, run: (client: OaClient) => Promise<T>, options?: OaClientOptions): Promise<T> {
  return withOaClientUsingState(context, LocalState, run, options);
}

/** Domain extensions use the same connection with their own transactional state methods. */
export async function withOaClientUsingState<State extends LocalState, T>(context: OaInvocationContext, State: OaStateConstructor<State>,
  run: (client: OaClient<State>) => Promise<T>, options: OaClientOptions = {}): Promise<T> {
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  let state: State | undefined;
  let committed = false;
  try {
    const profile = await loadOaProfile(context, budget);
    options.checkProfile?.(profile);
    if (options.requireOperator) requireOaOperatorId(profile.connection.operatorId);
    if (!await hasOaState(profile, budget)) throw loginRequired();
    state = openOaState(profile, budget, false, State);
    if (!state.getAuthBinding(profile.binding)) throw loginRequired();
    const { transport, manager, scope } = await configuredSession(profile, state, budget, options.rejectUnsafeIntegers ?? false);
    if (state.getAuthBinding(profile.binding) !== scope) throw bindingConflict();
    // Settle refresh/uncertain session state before starting an operator verification attempt.
    if (options.requireOperator) await manager.getToken({ signal: budget.signal });
    const { env: _env, ...publicProfile } = profile;
    const result = await run({ profile: Object.freeze(publicProfile), scope, state, budget,
      markCommitted: () => { committed = true; },
      request: async (request, requestOptions) => {
        budget.check();
        const signal = requestOptions?.signal ? AbortSignal.any([budget.signal, requestOptions.signal]) : budget.signal;
        // Await session coordination before transport so cancellation cannot close its DB mid-finalization.
        const token = await manager.getToken({ signal });
        budget.check();
        return transport.request(request, async () => token, { ...requestOptions, signal });
      },
      downloadFile: async (fileId, userid, module) => {
        budget.check();
        const token = await manager.getToken({ signal: budget.signal });
        return budget.wait(() => transport.downloadFile(fileId, userid, module, token, budget.signal));
      },
    });
    if (!committed) budget.check();
    return result;
  } catch (failure) {
    if (failure instanceof CliError && failure.code === 'CANCELLED') budget.check();
    throw failure;
  } finally { state?.close(); budget.dispose(); }
}

export async function runOaAuth(action: 'login' | 'status' | 'logout', context: OaInvocationContext): Promise<OaAuthStatus> {
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  let state: LocalState | undefined;
  try {
    const profile = await loadOaProfile(context, budget);
    const { binding, connection, stateHome, env } = profile;
    const metadata = { provider: 'oa' as const, profile: profile.profile, connection: profile.connectionId,
      operatorId: connection.operatorId ?? null, remoteVerified: false as const };
    if (action !== 'login' && !await hasOaState(profile, budget)) return { ...metadata, ...cached(undefined, Date.now()) };
    state = openOaState(profile, budget, action === 'status');
    const currentScope = state.getAuthBinding(binding);
    if (action === 'status') {
      const result = { ...metadata, ...cached(currentScope ? state.getAuth(currentScope) : undefined, Date.now()),
        cleanupPending: currentScope ? state.getAuthCleanup(currentScope).length > 0 : false };
      budget.check();
      return result;
    }
    const loadStore = () => createConfiguredCredentialStore({ stateHome, env });
    if (action === 'logout') {
      const authorizationScope = codeScope(profile);
      const manager = new OaSessionManager({ state, scope: currentScope ?? authorizationScope, authorizationScope, binding, loadStore,
        timeoutMs: context.timeoutMs ?? 30000 });
      await manager.discardCode(budget.signal);
      if (!currentScope) return { ...metadata, ...cached(undefined, Date.now()) };
      return { ...metadata, ...await manager.logout({ signal: budget.signal }) };
    }
    const { manager } = await configuredSession(profile, state, budget);
    return { ...metadata, ...await manager.login({ signal: budget.signal }) };
  } finally { state?.close(); budget.dispose(); }
}
