import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { isCredentialReference } from './credentials.js';
import { CliError } from './errors.js';

const schemaVersion = 6;
const legacyOaSchemaVersion = 5;
export const currentStateSchemaVersion = schemaVersion;
/** Includes child receipts as well as dispatch checkpoints. */
export const maxExecutionSteps = 256;
const prepareTtlMs = 10 * 60_000;
const digest = /^[a-f0-9]{64}$/;
const finalStatuses = ['succeeded', 'failed', 'uncertain'] as const;

type FinalStatus = (typeof finalStatuses)[number];
type ExecutionStatus = 'prepared' | 'dispatching' | FinalStatus;
type StepStatus = 'dispatching' | FinalStatus;

export interface AuthState {
  readonly generation: number;
  readonly secretRef: string | null;
  readonly leaseUntil: number | null;
  readonly status: 'empty' | 'ready' | 'dispatching' | 'uncertain';
  readonly accessExpiresAt: number | null;
  readonly storeId: string | null;
}

export interface AuthSessionPublication {
  readonly secretRef: string;
  readonly accessExpiresAt: number;
  readonly storeId: string;
}

export interface AuthLogout {
  readonly detached: boolean;
  readonly lastReference: boolean;
  readonly secretRef: string | null;
  readonly storeId: string | null;
}

export interface AuthCleanup {
  readonly secretRef: string;
  readonly storeId: string;
}

export interface OperatorVerification {
  readonly scope: string;
  readonly contextHash: string;
  readonly operatorId: string;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly source: 'oa.queryEmployee.id';
}

export interface LocalStateOptions {
  readonly now?: () => number;
  readonly readOnly?: boolean;
  readonly busyTimeoutMs?: number;
}

export interface AuthLease extends AuthState {
  readonly scope: string;
  readonly owner: string;
  readonly leaseUntil: number;
}

export interface ExecutionScope {
  readonly profile: string;
  readonly provider: string;
  readonly connection: string;
  readonly operatorId?: string;
}

export interface PrepareExecution {
  readonly scope: ExecutionScope;
  readonly operation: string;
  readonly operationVersion: string;
  readonly inputHash: string;
  readonly idempotencyKey?: string;
  /** Read-only recovery locator; never participates in claim or idempotency scope. */
  readonly recoveryBinding?: string;
}

export interface LegacyOaScopeMapping {
  readonly sourceScope: string;
  readonly sourceApplicationScope: string;
  readonly sourceRecoveryBinding: string;
  readonly targetScope: ExecutionScope;
  readonly targetApplicationScope: string;
  readonly targetRecoveryBinding: string;
}

export interface LegacyOaImportResult {
  readonly executionsImported: number;
  readonly executionsAlreadyImported: number;
  readonly stepsImported: number;
  readonly claimsImported: number;
  readonly executionsOutsideMappings: number;
  readonly claimsOutsideMappings: number;
}

export interface ExecutionClaim {
  readonly executionId: string;
  readonly owner: string;
}

export interface ExecutionOutcome {
  readonly status: FinalStatus;
  readonly objectId?: string;
  readonly errorCode?: string;
}

export interface ExecutionStep {
  readonly stepId: string;
  readonly status: StepStatus;
  readonly objectId: string | null;
  readonly errorCode: string | null;
  readonly updatedAt: number;
}

type ExecutionRow = Omit<ExecutionRecord, 'steps'>;
type LegacyExecutionRow = ExecutionRow & { recoveryBinding: string | null };
interface LegacyExpenseClaim {
  resourceKey: string;
  kind: 'target' | 'invoice';
  executionId: string;
  targetRequestId: string;
  phase: 'reserved' | 'linked' | 'uncertain' | 'submitted';
  previousExecutionId: string | null;
}

export interface ExecutionRecord {
  readonly executionId: string;
  readonly operation: string;
  readonly operationVersion: string;
  readonly inputHash: string;
  readonly status: ExecutionStatus;
  readonly idempotencyKey: string | null;
  readonly objectId: string | null;
  readonly errorCode: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly updatedAt: number;
  readonly steps: readonly ExecutionStep[];
}

type ExecutionLocator = { executionId: string } | { operation: string; idempotencyKey: string };

const executionColumns = `id AS executionId, operation, operation_version AS operationVersion,
  input_hash AS inputHash, status, idempotency_key AS idempotencyKey,
  object_id AS objectId, error_code AS errorCode, created_at AS createdAt,
  expires_at AS expiresAt, updated_at AS updatedAt`;
const authColumns = `generation, secret_ref AS secretRef, lease_until AS leaseUntil,
  status, access_expires_at AS accessExpiresAt, store_id AS storeId`;

export function invalidInput(): CliError {
  return new CliError('STATE_INPUT_INVALID', '状态记录的标识、摘要或时间无效。', { exitCode: 2 });
}

export function invalidTransition(): CliError {
  return new CliError('STATE_TRANSITION_INVALID', '执行记录当前状态不允许此操作。', { exitCode: 6 });
}

function unavailable(): CliError {
  return new CliError('STATE_UNAVAILABLE', '本地状态无法安全读取或保存。', { exitCode: 70 });
}

function unsupportedSchema(): CliError {
  return new CliError('STATE_SCHEMA_UNSUPPORTED', '本地状态版本不受当前 CLI 支持。', { exitCode: 70 });
}

function legacyConflict(): CliError {
  return new CliError('OA_LEGACY_LEDGER_CONFLICT', '历史执行、应用作用域或票据占用冲突，导入已回滚。', { exitCode: 6 });
}

export function label(value: string, maxBytes = 256): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > maxBytes || /[\u0000-\u001f\u007f]/u.test(value)) throw invalidInput();
  return value;
}

export function scopeKey(scope: ExecutionScope): string {
  const parts = [
    label(scope.profile),
    label(scope.provider),
    label(scope.connection),
    scope.operatorId === undefined ? null : label(scope.operatorId),
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function validateHash(inputHash: string): void {
  if (typeof inputHash !== 'string' || inputHash.length !== 64 || !digest.test(inputHash)) throw invalidInput();
}

function validateAuthLease(lease: AuthLease): void {
  if (typeof lease !== 'object' || lease === null) throw invalidInput();
  label(lease.scope, 2048);
  label(lease.owner);
  if (!Number.isSafeInteger(lease.generation) || lease.generation < 1 ||
      !Number.isSafeInteger(lease.leaseUntil) || lease.leaseUntil < 0) throw invalidInput();
}

function validateOperatorVerification(record: OperatorVerification): void {
  if (typeof record !== 'object' || record === null) throw invalidInput();
  validateHash(record.scope);
  validateHash(record.contextHash);
  if (typeof record.operatorId !== 'string' || /^[1-9][0-9]{0,127}$/.exec(record.operatorId)?.[0] !== record.operatorId ||
      !Number.isSafeInteger(record.verifiedAt) || record.verifiedAt < 0 ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.verifiedAt ||
      record.source !== 'oa.queryEmployee.id') throw invalidInput();
}

function validateOutcome(outcome: ExecutionOutcome): void {
  if (!finalStatuses.includes(outcome.status)) throw invalidInput();
  if (outcome.objectId !== undefined) label(outcome.objectId);
  if (outcome.errorCode !== undefined) label(outcome.errorCode);
}

export function guard<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw unavailable();
  }
}

function checkPrivate(path: string, directory: boolean): void {
  const stats = lstatSync(path);
  const privateAccess = process.platform === 'win32' || ((stats.mode & 0o077) === 0 && stats.uid === process.getuid?.());
  if (!(directory ? stats.isDirectory() : stats.isFile()) || !privateAccess) throw unavailable();
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function statePath(directory: string, create: boolean): string {
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkPrivate(directory, true);
  const file = join(directory, 'state.sqlite3');
  if (create) {
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  }
  checkPrivate(file, false);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      checkPrivate(file + suffix, false);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }
  return file;
}

function initialize(db: Database.Database, readOnly: boolean): void {
  const observed = db.pragma('user_version', { simple: true });
  if (readOnly) {
    if (typeof observed === 'number' && observed >= 1 && observed < schemaVersion) {
      throw new CliError('STATE_SCHEMA_UPGRADE_REQUIRED', '本地状态需要先通过可写连接升级。', { exitCode: 70 });
    }
    if (observed !== schemaVersion) throw unsupportedSchema();
    return;
  }
  if (typeof observed !== 'number' || !Number.isInteger(observed) || observed < 0 || observed > schemaVersion) throw unsupportedSchema();
  if (observed !== schemaVersion) db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (version === schemaVersion) return;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > schemaVersion) throw unsupportedSchema();
    if (version === 0) {
      if (db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) throw unsupportedSchema();
      db.exec(`
      CREATE TABLE auth_coordination (
        scope TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        secret_ref TEXT,
        owner TEXT,
        lease_until INTEGER
      ) STRICT;
      CREATE TABLE execution (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        operation TEXT NOT NULL,
        operation_version TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        idempotency_key TEXT,
        status TEXT NOT NULL CHECK (status IN ('prepared', 'dispatching', 'succeeded', 'failed', 'uncertain')),
        owner TEXT,
        object_id TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (scope, operation, idempotency_key)
      ) STRICT;
      CREATE TABLE step (
        execution_id TEXT NOT NULL REFERENCES execution(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('dispatching', 'succeeded', 'failed', 'uncertain')),
        object_id TEXT,
        error_code TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (execution_id, step_id)
      ) STRICT;
      PRAGMA user_version = 1;
      `);
    }
    if (version < 2) {
      if (db.prepare('SELECT 1 FROM auth_coordination WHERE generation < 1 OR generation >= ? LIMIT 1').get(Number.MAX_SAFE_INTEGER)) {
        throw unavailable();
      }
      db.exec(`
      ALTER TABLE auth_coordination ADD COLUMN status TEXT NOT NULL DEFAULT 'empty'
        CHECK (status IN ('empty', 'ready', 'dispatching', 'uncertain'));
      ALTER TABLE auth_coordination ADD COLUMN access_expires_at INTEGER;
      ALTER TABLE auth_coordination ADD COLUMN store_id TEXT;
      UPDATE auth_coordination SET
        status = CASE WHEN secret_ref IS NOT NULL OR owner IS NOT NULL OR lease_until IS NOT NULL THEN 'uncertain' ELSE 'empty' END,
        generation = CASE WHEN owner IS NOT NULL OR lease_until IS NOT NULL THEN generation + 1 ELSE generation END,
        owner = NULL, lease_until = NULL;
      CREATE TABLE auth_binding (
        binding TEXT PRIMARY KEY,
        scope TEXT NOT NULL REFERENCES auth_coordination(scope) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX auth_binding_scope ON auth_binding(scope);
      CREATE TABLE auth_cleanup (
        scope TEXT NOT NULL REFERENCES auth_coordination(scope) ON DELETE CASCADE,
        secret_ref TEXT NOT NULL,
        store_id TEXT NOT NULL,
        PRIMARY KEY (scope, secret_ref)
      ) STRICT;
      CREATE TABLE auth_environment (
        application_hash TEXT PRIMARY KEY,
        environment TEXT NOT NULL CHECK (environment IN ('test', 'production'))
      ) STRICT;
      PRAGMA user_version = 2;
      `);
    }
    if (version < 3) db.exec(`
      CREATE TABLE operator_verification (
        binding TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        context_hash TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        verified_at INTEGER NOT NULL CHECK (verified_at >= 0 AND verified_at < 9007199254740991),
        expires_at INTEGER NOT NULL CHECK (expires_at > verified_at AND expires_at <= 9007199254740991),
        source TEXT NOT NULL CHECK (source = 'oa.queryEmployee.id')
      ) STRICT;
      CREATE TABLE operator_verification_attempt (
        binding TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        started_at INTEGER NOT NULL CHECK (started_at >= 0 AND started_at <= 9007199254740991),
        active INTEGER NOT NULL CHECK (active IN (0, 1))
      ) STRICT;
      PRAGMA user_version = 3;
    `);
    if (version < 4) db.exec(`
      ALTER TABLE execution ADD COLUMN recovery_binding TEXT
        CHECK (recovery_binding IS NULL OR (length(recovery_binding) = 64 AND recovery_binding NOT GLOB '*[^0-9a-f]*'));
      PRAGMA user_version = 4;
    `);
    if (version < 5) db.exec(`
      CREATE TABLE expense_resource_claim (
        application_scope TEXT NOT NULL CHECK (length(application_scope) = 64 AND application_scope NOT GLOB '*[^0-9a-f]*'),
        resource_key TEXT NOT NULL CHECK (length(resource_key) = 64 AND resource_key NOT GLOB '*[^0-9a-f]*'),
        kind TEXT NOT NULL CHECK (kind IN ('target', 'invoice')),
        execution_id TEXT NOT NULL REFERENCES execution(id),
        target_request_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('reserved', 'linked', 'uncertain', 'submitted')),
        previous_execution_id TEXT REFERENCES execution(id),
        PRIMARY KEY (application_scope, resource_key)
      ) STRICT;
      CREATE INDEX expense_resource_owner ON expense_resource_claim(application_scope, execution_id, target_request_id);
      PRAGMA user_version = 5;
    `);
    db.exec(`
      CREATE TABLE legacy_oa_execution (
        execution_id TEXT PRIMARY KEY REFERENCES execution(id) ON DELETE CASCADE,
        source_snapshot TEXT NOT NULL CHECK (length(source_snapshot) = 64),
        source_scope TEXT NOT NULL CHECK (length(source_scope) = 64),
        source_application_scope TEXT NOT NULL CHECK (length(source_application_scope) = 64),
        target_application_scope TEXT NOT NULL CHECK (length(target_application_scope) = 64)
      ) STRICT;
      PRAGMA user_version = 6;
    `);
  }).immediate();
  if (db.pragma('journal_mode', { simple: true }) !== 'wal' && db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') throw unavailable();
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
}

export class LocalState {
  protected readonly db: Database.Database;
  private readonly now: () => number;

  constructor(directory: string, options: LocalStateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.db = guard(() => {
      const readOnly = options.readOnly ?? false;
      const timeout = options.busyTimeoutMs ?? 3000;
      if (typeof readOnly !== 'boolean' || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3000) throw invalidInput();
      const db = new Database(statePath(resolve(directory), !readOnly), { timeout, readonly: readOnly, fileMustExist: readOnly });
      try {
        initialize(db, readOnly);
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
  }

  close(): void {
    if (this.db.open) guard(() => this.db.close());
  }

  getAuth(scope: string): AuthState | undefined {
    return guard(() => this.db.prepare(`
      SELECT ${authColumns}
      FROM auth_coordination WHERE scope = ?
    `).get(label(scope, 2048)) as AuthState | undefined);
  }

  claimAuth(scope: string, ttlMs: number): AuthLease | undefined {
    return guard(() => {
      label(scope, 2048);
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw invalidInput();
      const owner = randomUUID();
      return this.db.transaction(() => {
        const now = this.time();
        const leaseUntil = now + ttlMs;
        if (!Number.isSafeInteger(leaseUntil)) throw invalidInput();
        return this.db.prepare(`
          INSERT INTO auth_coordination (scope, generation, owner, lease_until)
          VALUES (?, 1, ?, ?)
          ON CONFLICT(scope) DO UPDATE SET generation = generation + 1,
            owner = excluded.owner, lease_until = excluded.lease_until,
            status = CASE WHEN status = 'dispatching' THEN 'uncertain' ELSE status END
          WHERE (lease_until IS NULL OR lease_until <= ?) AND generation < ?
          RETURNING scope, owner, ${authColumns}
        `).get(scope, owner, leaseUntil, now, Number.MAX_SAFE_INTEGER) as AuthLease | undefined;
      }).immediate();
    });
  }

  publishAuth(lease: AuthLease, secretRef: string | null): boolean {
    return guard(() => {
      validateAuthLease(lease);
      if (secretRef !== null && !isCredentialReference(secretRef)) throw invalidInput();
      return this.db.transaction(() => this.db.prepare(`
        UPDATE auth_coordination SET secret_ref = ?, status = ?, access_expires_at = NULL, store_id = NULL,
          owner = NULL, lease_until = NULL
        WHERE scope = ? AND owner = ? AND generation = ? AND lease_until > ?
      `).run(secretRef, secretRef === null ? 'empty' : 'uncertain', lease.scope, lease.owner, lease.generation, this.time()).changes === 1).immediate();
    });
  }

  releaseAuth(lease: AuthLease): boolean {
    return guard(() => {
      validateAuthLease(lease);
      return this.db.transaction(() => this.db.prepare(`
        UPDATE auth_coordination SET owner = NULL, lease_until = NULL,
          status = CASE WHEN status = 'dispatching' THEN 'uncertain' ELSE status END
        WHERE scope = ? AND owner = ? AND generation = ? AND lease_until > ?
      `).run(lease.scope, lease.owner, lease.generation, this.time()).changes === 1).immediate();
    });
  }

  markAuthDispatch(lease: AuthLease, binding?: string): boolean {
    return guard(() => {
      validateAuthLease(lease);
      if (binding !== undefined) validateHash(binding);
      return this.db.transaction(() => {
        const current = this.ownedAuth(lease);
        if (!current || current.status === 'dispatching') return false;
        if (binding !== undefined) {
          this.checkAuthBinding(lease.scope, binding);
          this.db.prepare('INSERT OR IGNORE INTO auth_binding (binding, scope) VALUES (?, ?)').run(binding, lease.scope);
        }
        this.db.prepare("UPDATE auth_coordination SET status = 'dispatching' WHERE scope = ?").run(lease.scope);
        return true;
      }).immediate();
    });
  }

  publishSession(lease: AuthLease, session: AuthSessionPublication, binding?: string): boolean {
    return guard(() => {
      validateAuthLease(lease);
      if (!session || !isCredentialReference(session.secretRef) ||
          !Number.isSafeInteger(session.accessExpiresAt) || session.accessExpiresAt < 0) throw invalidInput();
      label(session.storeId);
      if (binding !== undefined) validateHash(binding);
      return this.db.transaction(() => {
        const current = this.ownedAuth(lease);
        if (!current || current.status !== 'dispatching') return false;
        if (binding !== undefined) this.checkAuthBinding(lease.scope, binding);
        if (current.secretRef !== null && current.storeId !== null && current.secretRef !== session.secretRef) {
          this.db.prepare('INSERT OR IGNORE INTO auth_cleanup (scope, secret_ref, store_id) VALUES (?, ?, ?)')
            .run(lease.scope, current.secretRef, current.storeId);
        }
        this.db.prepare(`
          UPDATE auth_coordination SET status = 'ready', secret_ref = ?, access_expires_at = ?, store_id = ?,
            owner = NULL, lease_until = NULL WHERE scope = ?
        `).run(session.secretRef, session.accessExpiresAt, session.storeId, lease.scope);
        if (binding !== undefined) this.db.prepare('INSERT OR IGNORE INTO auth_binding (binding, scope) VALUES (?, ?)').run(binding, lease.scope);
        return true;
      }).immediate();
    });
  }

  bindAuth(lease: AuthLease, binding: string): boolean {
    return guard(() => {
      validateAuthLease(lease);
      validateHash(binding);
      return this.db.transaction(() => {
        const current = this.ownedAuth(lease);
        if (!current || current.status !== 'ready' || current.secretRef === null || current.accessExpiresAt === null || current.storeId === null) return false;
        this.checkAuthBinding(lease.scope, binding);
        this.db.prepare('INSERT OR IGNORE INTO auth_binding (binding, scope) VALUES (?, ?)').run(binding, lease.scope);
        this.db.prepare('UPDATE auth_coordination SET owner = NULL, lease_until = NULL WHERE scope = ?').run(lease.scope);
        return true;
      }).immediate();
    });
  }

  /** Consume a leased credential slot and retain its encrypted reference for cleanup. */
  retireAuthCredential(lease: AuthLease): boolean {
    return guard(() => {
      validateAuthLease(lease);
      return this.db.transaction(() => {
        const current = this.ownedAuth(lease);
        if (!current || !['ready', 'uncertain'].includes(current.status) || !current.secretRef || !current.storeId || this.countAuthBindings(lease.scope)) return false;
        this.db.prepare('INSERT OR IGNORE INTO auth_cleanup (scope, secret_ref, store_id) VALUES (?, ?, ?)')
          .run(lease.scope, current.secretRef, current.storeId);
        this.db.prepare(`UPDATE auth_coordination SET status = 'empty', secret_ref = NULL, access_expires_at = NULL,
          store_id = NULL, owner = NULL, lease_until = NULL WHERE scope = ?`).run(lease.scope);
        return true;
      }).immediate();
    });
  }

  getAuthBinding(binding: string): string | undefined {
    return guard(() => {
      validateHash(binding);
      return (this.db.prepare('SELECT scope FROM auth_binding WHERE binding = ?').get(binding) as { scope: string } | undefined)?.scope;
    });
  }

  getOperatorVerification(binding: string): OperatorVerification | undefined {
    return guard(() => {
      validateHash(binding);
      return this.db.prepare(`SELECT proof.scope, proof.context_hash AS contextHash, proof.operator_id AS operatorId,
        proof.verified_at AS verifiedAt, proof.expires_at AS expiresAt, proof.source
        FROM operator_verification AS proof JOIN operator_verification_attempt AS attempt
          ON proof.binding = attempt.binding AND proof.scope = attempt.scope AND proof.verified_at = attempt.started_at
        WHERE proof.binding = ? AND attempt.active = 1`).get(binding) as OperatorVerification | undefined;
    });
  }

  beginOperatorVerification(binding: string, scope: string, startedAt: number): boolean {
    return guard(() => {
      validateHash(binding);
      validateHash(scope);
      if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw invalidInput();
      return this.db.transaction(() => {
        const active = this.db.prepare(`SELECT 1 FROM auth_binding AS binding
          JOIN auth_coordination AS auth ON auth.scope = binding.scope
          WHERE binding.binding = ? AND binding.scope = ? AND auth.status = 'ready'
            AND auth.secret_ref IS NOT NULL AND auth.secret_ref <> ''`).get(binding, scope);
        if (!active) return false;
        return this.db.prepare(`INSERT INTO operator_verification_attempt (binding, scope, started_at, active)
          VALUES (?, ?, ?, 1) ON CONFLICT(binding) DO UPDATE SET scope = excluded.scope, started_at = excluded.started_at, active = 1
          WHERE excluded.started_at > operator_verification_attempt.started_at`)
          .run(binding, scope, startedAt).changes === 1;
      }).immediate();
    });
  }

  saveOperatorVerification(binding: string, record: OperatorVerification): boolean {
    return guard(() => {
      validateHash(binding);
      validateOperatorVerification(record);
      return this.db.transaction(() => {
        const active = this.db.prepare(`SELECT 1 FROM auth_binding AS binding
          JOIN auth_coordination AS auth ON auth.scope = binding.scope
          WHERE binding.binding = ? AND binding.scope = ? AND auth.status = 'ready'
            AND auth.secret_ref IS NOT NULL AND auth.secret_ref <> ''`).get(binding, record.scope);
        if (!active) return false;
        const attempt = this.db.prepare(`SELECT 1 FROM operator_verification_attempt
          WHERE binding = ? AND scope = ? AND started_at = ? AND active = 1`).get(binding, record.scope, record.verifiedAt);
        if (!attempt) return false;
        const previous = this.getOperatorVerification(binding);
        if (previous && previous.verifiedAt >= record.verifiedAt) {
          return previous.verifiedAt === record.verifiedAt && previous.scope === record.scope &&
            previous.contextHash === record.contextHash && previous.operatorId === record.operatorId &&
            previous.expiresAt === record.expiresAt && previous.source === record.source;
        }
        this.db.prepare(`INSERT INTO operator_verification
          (binding, scope, context_hash, operator_id, verified_at, expires_at, source)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(binding) DO UPDATE SET scope = excluded.scope, context_hash = excluded.context_hash,
            operator_id = excluded.operator_id, verified_at = excluded.verified_at,
            expires_at = excluded.expires_at, source = excluded.source`)
          .run(binding, record.scope, record.contextHash, record.operatorId, record.verifiedAt, record.expiresAt, record.source);
        return true;
      }).immediate();
    });
  }

  countAuthBindings(scope: string): number {
    return guard(() => (this.db.prepare('SELECT COUNT(*) AS count FROM auth_binding WHERE scope = ?').get(label(scope, 2048)) as { count: number }).count);
  }

  getAuthCleanup(scope: string): readonly AuthCleanup[] {
    return guard(() => this.db.prepare('SELECT secret_ref AS secretRef, store_id AS storeId FROM auth_cleanup WHERE scope = ? ORDER BY rowid')
      .all(label(scope, 2048)) as AuthCleanup[]);
  }

  ackAuthCleanup(scope: string, secretRef: string): boolean {
    return guard(() => {
      label(scope, 2048);
      if (!isCredentialReference(secretRef)) throw invalidInput();
      return this.db.transaction(() => this.db.prepare(`
        DELETE FROM auth_cleanup WHERE scope = ? AND secret_ref = ?
          AND NOT EXISTS (SELECT 1 FROM auth_coordination WHERE scope = ? AND secret_ref = ?)
      `).run(scope, secretRef, scope, secretRef).changes === 1).immediate();
    });
  }

  logoutAuth(lease: AuthLease, binding: string): AuthLogout | undefined {
    return guard(() => {
      validateAuthLease(lease);
      validateHash(binding);
      return this.db.transaction(() => {
        const current = this.ownedAuth(lease);
        if (!current) return undefined;
        const bound = this.db.prepare('SELECT 1 FROM auth_binding WHERE binding = ? AND scope = ?').get(binding, lease.scope);
        if (bound && this.countAuthBindings(lease.scope) === 1 && this.getAuthCleanup(lease.scope).length !== 0) {
          throw new CliError('AUTH_CLEANUP_REQUIRED', '该应用会话仍有待清理的旧凭据。', { exitCode: 3 });
        }
        const detached = this.db.prepare('DELETE FROM auth_binding WHERE binding = ? AND scope = ?').run(binding, lease.scope).changes === 1;
        if (detached) this.db.prepare('UPDATE operator_verification_attempt SET active = 0 WHERE binding = ?').run(binding);
        const lastReference = detached && this.countAuthBindings(lease.scope) === 0;
        if (lastReference) {
          this.db.prepare(`UPDATE auth_coordination SET status = 'empty', secret_ref = NULL,
            access_expires_at = NULL, store_id = NULL, owner = NULL, lease_until = NULL WHERE scope = ?`).run(lease.scope);
        } else {
          this.db.prepare(`UPDATE auth_coordination SET owner = NULL, lease_until = NULL,
            status = CASE WHEN status = 'dispatching' THEN 'uncertain' ELSE status END WHERE scope = ?`).run(lease.scope);
        }
        return { detached, lastReference, secretRef: lastReference ? current.secretRef : null, storeId: lastReference ? current.storeId : null };
      }).immediate();
    });
  }

  markAuthUncertain(lease: AuthLease): boolean {
    return guard(() => {
      validateAuthLease(lease);
      return this.db.transaction(() => this.db.prepare(`
        UPDATE auth_coordination SET status = 'uncertain', owner = NULL, lease_until = NULL
        WHERE scope = ? AND owner = ? AND generation = ? AND lease_until > ?
      `).run(lease.scope, lease.owner, lease.generation, this.time()).changes === 1).immediate();
    });
  }

  assertAuthEnvironment(applicationHash: string, environment: 'test' | 'production'): void {
    guard(() => {
      validateHash(applicationHash);
      if (environment !== 'test' && environment !== 'production') throw invalidInput();
      this.db.transaction(() => {
        const current = this.db.prepare('SELECT environment FROM auth_environment WHERE application_hash = ?').get(applicationHash) as { environment: string } | undefined;
        if (current && current.environment !== environment) {
          throw new CliError('AUTH_ENVIRONMENT_CONFLICT', '同一 OA 应用凭据不能登记到不同环境。', { exitCode: 2 });
        }
        this.db.prepare('INSERT OR IGNORE INTO auth_environment (application_hash, environment) VALUES (?, ?)').run(applicationHash, environment);
      }).immediate();
    });
  }

  prepareExecution(spec: PrepareExecution): { created: boolean; execution: ExecutionRecord } {
    const scope = scopeKey(spec.scope);
    const operation = label(spec.operation);
    const operationVersion = label(spec.operationVersion);
    const key = spec.idempotencyKey === undefined ? null : label(spec.idempotencyKey);
    validateHash(spec.inputHash);
    if (spec.recoveryBinding !== undefined) validateHash(spec.recoveryBinding);
    return guard(() => this.db.transaction(() => {
      const now = this.time();
      const id = randomUUID();
      const result = this.db.prepare(`
        INSERT INTO execution (id, scope, operation, operation_version, input_hash,
          idempotency_key, status, created_at, expires_at, updated_at, recovery_binding)
        VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?)
        ON CONFLICT(scope, operation, idempotency_key) DO NOTHING
      `).run(id, scope, operation, operationVersion, spec.inputHash, key, now, now + prepareTtlMs, now, spec.recoveryBinding ?? null);
      const created = result.changes === 1;
      const row = created
        ? this.findExecution(scope, { executionId: id })
        : key === null ? undefined : this.findExecution(scope, { operation, idempotencyKey: key });
      if (!row) throw unavailable();
      if (row.inputHash !== spec.inputHash || row.operationVersion !== operationVersion) {
        throw new CliError('IDEMPOTENCY_CONFLICT', '该幂等键已用于不同输入或操作版本。', { exitCode: 6 });
      }
      return { created, execution: this.withSteps(row) };
    }).immediate());
  }

  getExecution(scope: ExecutionScope, locator: ExecutionLocator): ExecutionRecord | undefined {
    const key = scopeKey(scope);
    return guard(() => this.db.transaction(() => {
      const row = this.findExecution(key, locator);
      return row ? this.withSteps(row) : undefined;
    })());
  }

  listAcknowledgedStepObjects(scope: ExecutionScope, operations: readonly string[], steps: readonly string[], limit: number): readonly string[] {
    const key = scopeKey(scope);
    return guard(() => this.db.prepare(`
      SELECT s.object_id
      FROM execution e JOIN step s ON s.execution_id = e.id
      WHERE e.scope = ? AND e.operation IN (${operations.map(() => '?').join(', ')})
        AND s.step_id IN (${steps.map(() => '?').join(', ')}) AND s.status = 'succeeded' AND s.object_id IS NOT NULL
        AND (e.object_id IS NULL OR e.object_id = s.object_id)
      GROUP BY s.object_id ORDER BY max(e.created_at) DESC, max(e.rowid) DESC LIMIT ?
    `).pluck().all(key, ...operations, ...steps, limit) as string[]);
  }

  /** Exact, read-only recovery after logout; this lookup does not grant an execution claim. */
  getExecutionForRecovery(recoveryBinding: string, executionId: string): ExecutionRecord | undefined {
    validateHash(recoveryBinding);
    label(executionId);
    return guard(() => this.db.transaction(() => {
      const row = this.db.prepare(`SELECT ${executionColumns} FROM execution WHERE recovery_binding = ? AND id = ?`)
        .get(recoveryBinding, executionId) as ExecutionRow | undefined;
      return row ? this.withSteps(row) : undefined;
    })());
  }

  /** Key recovery is read-only and must never guess between application-session histories. */
  getExecutionForRecoveryByKey(recoveryBinding: string, operation: string, idempotencyKey: string): ExecutionRecord | undefined {
    validateHash(recoveryBinding);
    label(operation);
    label(idempotencyKey);
    return guard(() => this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT ${executionColumns} FROM execution
        WHERE recovery_binding = ? AND operation = ? AND idempotency_key = ? LIMIT 2`)
        .all(recoveryBinding, operation, idempotencyKey) as ExecutionRow[];
      if (rows.length > 1) throw new CliError('EXECUTION_RECOVERY_AMBIGUOUS', 'More than one execution matches this recovery locator. Use the exact execution ID.', { exitCode: 6 });
      return rows[0] ? this.withSteps(rows[0]) : undefined;
    })());
  }

  /** Import a verified, standalone legacy snapshot. Only the business ledger enters service state. */
  importLegacyOaLedger(snapshotPath: string, snapshotHash: string, mappings: readonly LegacyOaScopeMapping[],
    allowedOperations: ReadonlySet<string>): LegacyOaImportResult {
    validateHash(snapshotHash);
    if (!mappings.length) throw invalidInput();
    const sourceScopes = new Set<string>();
    const applications = new Map<string, string>();
    for (const mapping of mappings) {
      validateHash(mapping.sourceScope);
      validateHash(mapping.sourceApplicationScope);
      validateHash(mapping.sourceRecoveryBinding);
      validateHash(mapping.targetApplicationScope);
      validateHash(mapping.targetRecoveryBinding);
      if (mapping.targetScope.provider !== 'oa' || !/^[1-9][0-9]{0,127}$/u.test(mapping.targetScope.operatorId ?? '') ||
          sourceScopes.has(mapping.sourceScope)) throw invalidInput();
      sourceScopes.add(mapping.sourceScope);
      const mappedApplication = applications.get(mapping.sourceApplicationScope);
      if (mappedApplication && mappedApplication !== mapping.targetApplicationScope) throw legacyConflict();
      applications.set(mapping.sourceApplicationScope, mapping.targetApplicationScope);
    }

    return guard(() => {
      checkPrivate(snapshotPath, false);
      const source = new Database(snapshotPath, { readonly: true, fileMustExist: true });
      try {
        source.pragma('trusted_schema = OFF');
        if (source.pragma('user_version', { simple: true }) !== legacyOaSchemaVersion ||
            source.pragma('journal_mode', { simple: true }) !== 'delete') {
          throw new CliError('OA_LEGACY_LEDGER_SCHEMA_INVALID', '请使用旧版 CLI state backup 生成的独立 v5 快照。', { exitCode: 6 });
        }
        if (source.pragma('quick_check', { simple: true }) !== 'ok' || source.prepare('PRAGMA foreign_key_check').get() !== undefined) {
          throw new CliError('STATE_INTEGRITY_FAILED', '历史状态快照未通过 SQLite 完整性检查。', { exitCode: 6 });
        }
        const count = (table: 'execution' | 'expense_resource_claim') =>
          source.prepare<[], number>(`SELECT count(*) FROM ${table}`).pluck().get()!;
        const readExecutions = source.prepare<[string], LegacyExecutionRow>(
          `SELECT ${executionColumns}, recovery_binding AS recoveryBinding FROM execution WHERE scope = ? ORDER BY rowid`);
        const readSteps = source.prepare<[string], ExecutionStep>(`
          SELECT step_id AS stepId, status, object_id AS objectId, error_code AS errorCode, updated_at AS updatedAt
          FROM step WHERE execution_id = ? ORDER BY rowid
        `);
        const readClaims = source.prepare<[string], LegacyExpenseClaim>(`
          SELECT resource_key AS resourceKey, kind, execution_id AS executionId, target_request_id AS targetRequestId,
            phase, previous_execution_id AS previousExecutionId
          FROM expense_resource_claim WHERE application_scope = ? ORDER BY rowid
        `);
        return this.db.transaction(() => {
          const imported = new Set<string>(), existing = new Set<string>();
          const executionApplications = new Map<string, string>();
          let stepsImported = 0, claimsImported = 0, claimsMapped = 0;
          const findId = this.db.prepare<[string], { scope: string; recoveryBinding: string | null; sourceSnapshot: string | null;
            sourceScope: string | null; sourceApplicationScope: string | null; targetApplicationScope: string | null }>(`
            SELECT e.scope, e.recovery_binding AS recoveryBinding, m.source_snapshot AS sourceSnapshot,
              m.source_scope AS sourceScope, m.source_application_scope AS sourceApplicationScope,
              m.target_application_scope AS targetApplicationScope
            FROM execution e LEFT JOIN legacy_oa_execution m ON m.execution_id = e.id WHERE e.id = ?
          `);
          const findKey = this.db.prepare('SELECT id FROM execution WHERE scope = ? AND operation = ? AND idempotency_key = ?');
          const addExecution = this.db.prepare(`
            INSERT INTO execution (id, scope, operation, operation_version, input_hash, idempotency_key, status, object_id,
              error_code, created_at, expires_at, updated_at, recovery_binding)
            VALUES (@executionId, @scope, @operation, @operationVersion, @inputHash, @idempotencyKey, @status, @objectId,
              @errorCode, @createdAt, @expiresAt, @updatedAt, @recoveryBinding)
          `);
          const addImportMarker = this.db.prepare('INSERT INTO legacy_oa_execution VALUES (?, ?, ?, ?, ?)');
          const addStep = this.db.prepare(`
            INSERT INTO step (execution_id, step_id, status, object_id, error_code, updated_at)
            VALUES (@executionId, @stepId, @status, @objectId, @errorCode, @updatedAt)
          `);
          for (const mapping of mappings) {
            const destination = scopeKey(mapping.targetScope);
            for (const row of readExecutions.iterate(mapping.sourceScope)) {
              if (!allowedOperations.has(row.operation) ||
                  (row.recoveryBinding !== null && row.recoveryBinding !== mapping.sourceRecoveryBinding)) throw legacyConflict();
              const { executionId } = row;
              executionApplications.set(executionId, mapping.sourceApplicationScope);
              const prior = findId.get(executionId);
              if (prior) {
                if (prior.scope !== destination || prior.recoveryBinding !== mapping.targetRecoveryBinding ||
                    prior.sourceSnapshot !== snapshotHash || prior.sourceScope !== mapping.sourceScope ||
                    prior.sourceApplicationScope !== mapping.sourceApplicationScope ||
                    prior.targetApplicationScope !== mapping.targetApplicationScope) throw legacyConflict();
                existing.add(executionId);
                continue;
              }
              if (row.idempotencyKey !== null && findKey.get(destination, row.operation, row.idempotencyKey)) throw legacyConflict();
              addExecution.run({ ...row, scope: destination, recoveryBinding: mapping.targetRecoveryBinding,
                status: row.status === 'dispatching' ? 'uncertain' : row.status });
              addImportMarker.run(executionId, snapshotHash, mapping.sourceScope, mapping.sourceApplicationScope, mapping.targetApplicationScope);
              for (const step of readSteps.iterate(executionId)) {
                addStep.run({ ...step, executionId, status: step.status === 'dispatching' ? 'uncertain' : step.status });
                stepsImported++;
              }
              imported.add(executionId);
            }
          }
          const findClaim = this.db.prepare('SELECT 1 FROM expense_resource_claim WHERE application_scope = ? AND resource_key = ?');
          const addClaim = this.db.prepare(`
            INSERT INTO expense_resource_claim (application_scope, resource_key, kind, execution_id, target_request_id, phase, previous_execution_id)
            VALUES (@applicationScope, @resourceKey, @kind, @executionId, @targetRequestId, @phase, @previousExecutionId)
          `);
          for (const [from, to] of applications) {
            for (const claim of readClaims.iterate(from)) {
              if (executionApplications.get(claim.executionId) !== from ||
                  (claim.previousExecutionId !== null && executionApplications.get(claim.previousExecutionId) !== from)) throw legacyConflict();
              claimsMapped++;
              // A repeat must never restore a claim released by later verified recovery.
              if (existing.has(claim.executionId)) continue;
              if (findClaim.get(to, claim.resourceKey)) throw legacyConflict();
              addClaim.run({ ...claim, applicationScope: to });
              claimsImported++;
            }
          }
          return { executionsImported: imported.size, executionsAlreadyImported: existing.size, stepsImported, claimsImported,
            executionsOutsideMappings: count('execution') - executionApplications.size,
            claimsOutsideMappings: count('expense_resource_claim') - claimsMapped };
        }).immediate();
      } finally { source.close(); }
    });
  }

  claimExecution(scope: ExecutionScope, executionId: string, inputHash: string, operationVersion: string): ExecutionClaim | undefined {
    const key = scopeKey(scope);
    label(executionId);
    label(operationVersion);
    validateHash(inputHash);
    const owner = randomUUID();
    const claimed = guard(() => this.db.transaction(() => {
      if (this.db.prepare(`
        SELECT 1 FROM legacy_oa_execution m JOIN execution e ON e.id = m.execution_id WHERE e.id = ? AND e.scope = ?
      `).get(executionId, key)) {
        throw new CliError('OA_LEGACY_EXECUTION_READ_ONLY', '已迁移的历史执行只能查询或核对回执。', { exitCode: 6 });
      }
      const now = this.time();
      return this.db.prepare(`
        UPDATE execution SET status = 'dispatching', owner = ?, updated_at = ?
        WHERE scope = ? AND id = ? AND input_hash = ? AND operation_version = ?
          AND status = 'prepared' AND expires_at > ?
      `).run(owner, now, key, executionId, inputHash, operationVersion, now).changes === 1;
    }).immediate());
    return claimed ? { executionId, owner } : undefined;
  }

  startStep(claim: ExecutionClaim, stepId: string): void {
    label(stepId);
    guard(() => this.db.transaction(() => {
      this.requireClaim(claim);
      if (this.getSteps(claim.executionId).length >= maxExecutionSteps) throw invalidTransition();
      if (this.db.prepare(`
        SELECT 1 FROM step WHERE execution_id = ? AND (status != 'succeeded' OR step_id = ?) LIMIT 1
      `).get(claim.executionId, stepId)) throw invalidTransition();
      const now = this.time();
      this.db.prepare(`
        INSERT INTO step (execution_id, step_id, status, updated_at) VALUES (?, ?, 'dispatching', ?)
      `).run(claim.executionId, stepId, now);
      this.db.prepare('UPDATE execution SET updated_at = ? WHERE id = ?').run(now, claim.executionId);
    }).immediate());
  }

  finishStep(claim: ExecutionClaim, stepId: string, outcome: ExecutionOutcome): void {
    label(stepId);
    validateOutcome(outcome);
    guard(() => this.db.transaction(() => {
      this.requireClaim(claim);
      const now = this.time();
      const result = this.db.prepare(`
        UPDATE step SET status = ?, object_id = ?, error_code = ?, updated_at = ?
        WHERE execution_id = ? AND step_id = ? AND status = 'dispatching'
      `).run(outcome.status, outcome.objectId ?? null, outcome.errorCode ?? null, now, claim.executionId, stepId);
      if (result.changes !== 1) throw invalidTransition();
      this.db.prepare('UPDATE execution SET updated_at = ? WHERE id = ?').run(now, claim.executionId);
    }).immediate());
  }

  /** Record one remote response and each known receipt together; this never dispatches another action. */
  finishStepWithReceipts(claim: ExecutionClaim, stepId: string, ids: readonly string[]): void {
    const receiptIds = Array.isArray(ids) ? [...ids] : [];
    if (typeof stepId !== 'string' || /^[A-Za-z0-9._:-]{1,128}(?![\s\S])/.exec(stepId)?.[0] !== stepId ||
        !Array.isArray(ids) || receiptIds.length > 100 || new Set(receiptIds).size !== receiptIds.length ||
        receiptIds.some(id => typeof id !== 'string' || /^[A-Za-z0-9._:-]{1,256}(?![\s\S])/.exec(id)?.[0] !== id)) throw invalidInput();
    const steps = receiptIds.map((_, index) => `${stepId}.receipt.${index}`);
    if (steps.some(id => id.length > 128)) throw invalidInput();
    guard(() => this.db.transaction(() => {
      this.requireClaim(claim);
      if (this.getSteps(claim.executionId).length + receiptIds.length > maxExecutionSteps) throw invalidTransition();
      const now = this.time();
      const parent = this.db.prepare(`
        UPDATE step SET status = 'succeeded', object_id = ?, error_code = NULL, updated_at = ?
        WHERE execution_id = ? AND step_id = ? AND status = 'dispatching'
      `).run(receiptIds.length === 1 ? receiptIds[0]! : null, now, claim.executionId, stepId);
      if (parent.changes !== 1) throw invalidTransition();
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO step (execution_id, step_id, status, object_id, error_code, updated_at)
        VALUES (?, ?, 'succeeded', ?, NULL, ?)
      `);
      receiptIds.forEach((id, index) => {
        if (insert.run(claim.executionId, steps[index]!, id, now).changes !== 1) throw invalidTransition();
      });
      this.db.prepare('UPDATE execution SET updated_at = ? WHERE id = ?').run(now, claim.executionId);
    }).immediate());
  }

  finishExecution(claim: ExecutionClaim, outcome: ExecutionOutcome): void {
    validateOutcome(outcome);
    guard(() => this.db.transaction(() => {
      this.requireClaim(claim);
      const steps = this.getSteps(claim.executionId);
      if (outcome.status === 'succeeded' && (!steps.length || steps.some((step) => step.status !== 'succeeded'))) {
        throw invalidTransition();
      }
      if (outcome.status === 'failed' && steps.some((step) => step.status === 'dispatching' || step.status === 'uncertain')) {
        throw invalidTransition();
      }
      const now = this.time();
      if (outcome.status === 'uncertain') {
        this.db.prepare(`
          UPDATE step SET status = 'uncertain', updated_at = ?
          WHERE execution_id = ? AND status = 'dispatching'
        `).run(now, claim.executionId);
      }
      this.db.prepare(`
        UPDATE execution SET status = ?, object_id = ?, error_code = ?, owner = NULL, updated_at = ? WHERE id = ?
      `).run(outcome.status, outcome.objectId ?? null, outcome.errorCode ?? null, now, claim.executionId);
    }).immediate());
  }

  protected time(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + prepareTtlMs)) throw invalidInput();
    return now;
  }

  private ownedAuth(lease: AuthLease): AuthState | undefined {
    return this.db.prepare(`SELECT ${authColumns} FROM auth_coordination
      WHERE scope = ? AND owner = ? AND generation = ? AND lease_until > ?
    `).get(lease.scope, lease.owner, lease.generation, this.time()) as AuthState | undefined;
  }

  private checkAuthBinding(scope: string, binding: string): void {
    const current = this.db.prepare('SELECT scope FROM auth_binding WHERE binding = ?').get(binding) as { scope: string } | undefined;
    if (current && current.scope !== scope) {
      throw new CliError('AUTH_BINDING_CONFLICT', '该 profile 已绑定另一应用会话。', { exitCode: 2, hint: '先对原连接执行 auth logout，再登录新的连接。' });
    }
  }

  private requireClaim(claim: ExecutionClaim): void {
    if (!this.db.prepare(`
      SELECT 1 FROM execution WHERE id = ? AND owner = ? AND status = 'dispatching'
    `).get(claim.executionId, claim.owner)) throw invalidTransition();
  }

  private findExecution(scope: string, locator: ExecutionLocator): ExecutionRow | undefined {
    if ('executionId' in locator) {
      return this.db.prepare(`SELECT ${executionColumns} FROM execution WHERE scope = ? AND id = ?`)
        .get(scope, label(locator.executionId)) as ExecutionRow | undefined;
    }
    return this.db.prepare(`SELECT ${executionColumns} FROM execution WHERE scope = ? AND operation = ? AND idempotency_key = ?`)
      .get(scope, label(locator.operation), label(locator.idempotencyKey)) as ExecutionRow | undefined;
  }

  protected getSteps(executionId: string): ExecutionStep[] {
    return this.db.prepare(`
      SELECT step_id AS stepId, status, object_id AS objectId, error_code AS errorCode, updated_at AS updatedAt
      FROM step WHERE execution_id = ? ORDER BY rowid
    `).all(executionId) as ExecutionStep[];
  }

  private withSteps(row: ExecutionRow): ExecutionRecord {
    return { ...row, steps: this.getSteps(row.executionId) };
  }
}

export interface StateInspection {
  schemaVersion: number; currentSchemaVersion: number; path: string; supported: boolean; upgradeRequired: boolean;
}
export interface StateBackup { schemaVersion: number; path: string; bytes: number; sha256: string }
export interface StateMigration { schemaVersion: number; previousSchemaVersion: number; path: string; changed: boolean; backup: StateBackup }

/** Read the opaque application scope for a verified migration binding without reading credentials. */
export function readOaMigrationScope(file: string, binding: string): string {
  validateHash(binding);
  return guard(() => {
    checkPrivate(file, false);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { checkPrivate(file + suffix, false); }
      catch (failure) { if (!hasCode(failure, 'ENOENT')) throw failure; }
    }
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try {
      database.pragma('trusted_schema = OFF');
      if (![legacyOaSchemaVersion, schemaVersion].includes(observedSchema(database))) throw unsupportedSchema();
      const scope = database.prepare<[string], string>('SELECT scope FROM auth_binding WHERE binding = ?').pluck().get(binding);
      if (scope === undefined) {
        throw new CliError('OA_LEGACY_LEDGER_BINDING_NOT_FOUND', '未找到这一配置的 OA 应用绑定。', { exitCode: 6 });
      }
      validateHash(scope);
      return scope;
    } finally { database.close(); }
  });
}
function maintenanceActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError(signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'STATE_TIMEOUT' : 'CANCELLED',
    'Local state maintenance was interrupted.', { exitCode: signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 5 : 130 });
}
function maintenanceOpen(directory: string): Database.Database {
  return guard(() => new Database(statePath(resolve(directory), false), { readonly: true, fileMustExist: true, timeout: 3000 }));
}
function observedSchema(db: Database.Database): number {
  const value: unknown = db.pragma('user_version', { simple: true });
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw unavailable();
  return value as number;
}
/** Maintenance inspection intentionally bypasses initialize(): older and newer schemas remain untouched. */
export function inspectLocalState(directory: string, options: { signal?: AbortSignal } = {}): StateInspection {
  maintenanceActive(options.signal);
  const db = maintenanceOpen(directory);
  try {
    const version = guard(() => observedSchema(db));
    const supported = version >= 1 && version <= schemaVersion || version === 0 &&
      !guard(() => db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get());
    maintenanceActive(options.signal);
    return { schemaVersion: version, currentSchemaVersion: schemaVersion, path: join(resolve(directory), 'state.sqlite3'), supported,
      upgradeRequired: supported && version !== schemaVersion };
  } finally { db.close(); }
}
/** SQLite's native backup includes WAL commits; a final path appears only after verified, fsynced completion. */
export async function backupLocalState(directory: string, targetPath: string, options: { signal?: AbortSignal } = {}): Promise<StateBackup> {
  maintenanceActive(options.signal);
  if (typeof targetPath !== 'string' || !isAbsolute(targetPath) || targetPath.length > 4096 || targetPath.trim() !== targetPath ||
      /[\u0000-\u001f\u007f]/u.test(targetPath) || ['.', '..'].includes(basename(targetPath))) throw invalidInput();
  let db: Database.Database | undefined, temporary: string | undefined;
  let created = false, committed = false;
  try {
    const parent = await realpath(dirname(targetPath));
    const target = join(parent, basename(targetPath));
    try { await lstat(target); throw new CliError('STATE_BACKUP_TARGET_EXISTS', 'The backup target already exists.', { exitCode: 2 }); }
    catch (failure) { if (!hasCode(failure, 'ENOENT')) throw failure; }
    db = maintenanceOpen(directory);
    if (guard(() => db!.pragma('quick_check', { simple: true })) !== 'ok') throw new CliError('STATE_INTEGRITY_FAILED', 'The local state failed SQLite integrity checking.', { exitCode: 6 });
    temporary = join(parent, `.huaqing-state-${randomUUID()}.partial`);
    const reserved = await open(temporary, 'wx', 0o600); created = true; await reserved.close();
    await db.backup(temporary, { progress: () => { maintenanceActive(options.signal); return 64; } });
    maintenanceActive(options.signal);
    const copied = new Database(temporary, { fileMustExist: true });
    let version: number;
    try {
      if (copied.pragma('quick_check', { simple: true }) !== 'ok') throw new CliError('STATE_INTEGRITY_FAILED', 'The state snapshot failed SQLite integrity checking.', { exitCode: 6 });
      version = observedSchema(copied);
      // A standalone artifact must not need WAL/shm sidecars copied from its source mode.
      if (copied.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw unavailable();
    } finally { copied.close(); }
    const file = await open(temporary, 'r+');
    let bytes: number, sha256: string;
    try {
      const hash = createHash('sha256');
      const stream = file.createReadStream({ autoClose: false, highWaterMark: 65536 });
      for await (const chunk of stream) { maintenanceActive(options.signal); hash.update(chunk as Buffer); }
      bytes = (await file.stat()).size;
      if (!Number.isSafeInteger(bytes) || bytes < 1) throw unavailable();
      sha256 = hash.digest('hex');
      await file.sync();
    } finally { await file.close(); }
    maintenanceActive(options.signal);
    await link(temporary, target); committed = true;
    if (process.platform !== 'win32') {
      const parentHandle = await open(parent, 'r');
      try { await parentHandle.sync(); } finally { await parentHandle.close(); }
    }
    return { schemaVersion: version, path: target, bytes, sha256 };
  } catch (failure) {
    if (committed) throw new CliError('STATE_BACKUP_COMMIT_UNCERTAIN', 'The backup file was created but its durable directory commit could not be confirmed. Inspect the selected target.', { exitCode: 11 });
    if (hasCode(failure, 'EEXIST')) throw new CliError('STATE_BACKUP_TARGET_EXISTS', 'The backup target already exists.', { exitCode: 2 });
    if (failure instanceof CliError) throw failure;
    throw new CliError('STATE_BACKUP_FAILED', 'A consistent local state backup could not be completed.', { exitCode: 5 });
  } finally {
    db?.close();
    if (created && temporary) for (const suffix of ['', '-wal', '-shm', '-journal']) await unlink(temporary + suffix).catch(failure => {
      if (!hasCode(failure, 'ENOENT')) throw new CliError('STATE_BACKUP_CLEANUP_REQUIRED', 'The temporary state snapshot could not be removed. Inspect the selected backup directory.', { exitCode: 11 });
    });
  }
}
/** Never migrates an old database until its independent consistent snapshot has committed successfully. */
export async function migrateLocalState(directory: string, backupPath: string, options: { signal?: AbortSignal } = {}): Promise<StateMigration> {
  const before = inspectLocalState(directory, options);
  if (!before.supported) throw unsupportedSchema();
  const backup = await backupLocalState(directory, backupPath, options);
  maintenanceActive(options.signal);
  const state = new LocalState(directory);
  state.close();
  // Migration is a synchronous atomic commit; cancellation after it does not erase its successful result.
  const after = inspectLocalState(directory);
  return { schemaVersion: after.schemaVersion, previousSchemaVersion: before.schemaVersion, path: after.path,
    changed: before.schemaVersion !== after.schemaVersion, backup };
}
