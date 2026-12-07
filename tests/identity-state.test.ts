import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import Database from 'better-sqlite3';
import { CliError } from '../src/runtime/errors.js';
import { currentStateSchemaVersion, LocalState, type LocalStateOptions, type OperatorVerification } from '../src/runtime/state.js';

const scope = 'a'.repeat(64);
const otherScope = 'b'.repeat(64);
const binding = 'c'.repeat(64);
const otherBinding = 'd'.repeat(64);
const canary = 'PRIVATE-IDENTITY-STATE-CANARY';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-identity-state-'));
  const opened: LocalState[] = [];
  t.after(() => {
    for (const state of opened) state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    file: join(directory, 'state.sqlite3'),
    open(options: LocalStateOptions = {}) {
      const state = new LocalState(directory, { now: () => 100, ...options });
      opened.push(state);
      return state;
    },
  };
}

function record(overrides: Partial<OperatorVerification> = {}): OperatorVerification {
  return {
    scope, contextHash: 'e'.repeat(64), operatorId: '900719925474099312345678901234567890',
    verifiedAt: 1000, expiresAt: 61_000, source: 'oa.queryEmployee.id', ...overrides,
  };
}

function ready(state: LocalState, authBinding = binding, authScope = scope) {
  const lease = state.claimAuth(authScope, 1_000);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease, authBinding), true);
  assert.equal(state.publishSession(lease, {
    secretRef: randomUUID(), accessExpiresAt: 100_000, storeId: 'encrypted-file-1',
  }), true);
}

function beginAndSave(state: LocalState, evidence = record(), authBinding = binding): boolean {
  assert.equal(state.beginOperatorVerification(authBinding, evidence.scope, evidence.verifiedAt), true);
  return state.saveOperatorVerification(authBinding, evidence);
}

function typedError(code: string, exitCode: number) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.ok(!inspect(error, { depth: 10 }).includes(canary));
    return true;
  };
}

function createV2(file: string) {
  writeFileSync(file, '', { mode: 0o600 });
  const db = new Database(file);
  db.exec(`
    CREATE TABLE auth_coordination (scope TEXT PRIMARY KEY, generation INTEGER NOT NULL,
      secret_ref TEXT, owner TEXT, lease_until INTEGER, status TEXT NOT NULL DEFAULT 'empty'
      CHECK (status IN ('empty', 'ready', 'dispatching', 'uncertain')),
      access_expires_at INTEGER, store_id TEXT) STRICT;
    CREATE TABLE auth_binding (binding TEXT PRIMARY KEY,
      scope TEXT NOT NULL REFERENCES auth_coordination(scope) ON DELETE CASCADE) STRICT;
    CREATE INDEX auth_binding_scope ON auth_binding(scope);
    CREATE TABLE auth_cleanup (scope TEXT NOT NULL REFERENCES auth_coordination(scope) ON DELETE CASCADE,
      secret_ref TEXT NOT NULL, store_id TEXT NOT NULL, PRIMARY KEY(scope, secret_ref)) STRICT;
    CREATE TABLE auth_environment (application_hash TEXT PRIMARY KEY,
      environment TEXT NOT NULL CHECK (environment IN ('test', 'production'))) STRICT;
    CREATE TABLE execution (id TEXT PRIMARY KEY, scope TEXT NOT NULL, operation TEXT NOT NULL,
      operation_version TEXT NOT NULL, input_hash TEXT NOT NULL, idempotency_key TEXT,
      status TEXT NOT NULL, owner TEXT, object_id TEXT, error_code TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(scope, operation, idempotency_key)) STRICT;
    CREATE TABLE step (execution_id TEXT NOT NULL REFERENCES execution(id), step_id TEXT NOT NULL,
      status TEXT NOT NULL, object_id TEXT, error_code TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(execution_id, step_id)) STRICT;
    PRAGMA user_version = 2;
  `);
  db.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(scope, 3, randomUUID(), 'active-owner', 500, 'ready', 10_000, 'encrypted-file-1');
  db.prepare('INSERT INTO auth_binding VALUES (?, ?)').run(binding, scope);
  db.prepare('INSERT INTO auth_cleanup VALUES (?, ?, ?)').run(scope, randomUUID(), 'encrypted-file-1');
  db.prepare('INSERT INTO auth_environment VALUES (?, ?)').run('f'.repeat(64), 'test');
  db.prepare('INSERT INTO execution VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('execution-1', 'scope-1', 'oa.expense.draft', '1', 'f'.repeat(64), 'task-1', 'dispatching', 'owner-1', null, null, 1, 500, 2);
  db.prepare('INSERT INTO step VALUES (?, ?, ?, ?, ?, ?)')
    .run('execution-1', 'upload', 'succeeded', 'attachment-1', null, 2);
  return db;
}

const legacyTables = ['auth_coordination', 'auth_binding', 'auth_cleanup', 'auth_environment', 'execution', 'step'] as const;
function legacyRows(db: Database.Database) {
  return legacyTables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
}

test('operator evidence persists only defined fields, preserves exact IDs and supports read-only retrieval', (t) => {
  const { file, open } = setup(t);
  const state = open();
  ready(state);
  const evidence = record();
  assert.equal(state.getOperatorVerification(binding), undefined);
  assert.equal(beginAndSave(state, { ...evidence, name: canary, token: canary } as OperatorVerification), true);
  assert.deepEqual(state.getOperatorVerification(binding), evidence);
  state.close();
  const observer = open({ readOnly: true });
  assert.deepEqual(observer.getOperatorVerification(binding), evidence);
  assert.equal(observer.getOperatorVerification(otherBinding), undefined);
  const db = new Database(file, { readonly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(operator_verification)').all() as { name: string }[];
    assert.deepEqual(columns.map((column) => column.name), ['binding', 'scope', 'context_hash', 'operator_id', 'verified_at', 'expires_at', 'source']);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM operator_verification').all()).includes(canary));
  } finally { db.close(); }
});

test('evidence requires the same active binding and application scope', (t) => {
  const { open } = setup(t);
  const state = open();
  assert.equal(state.saveOperatorVerification(binding, record()), false);
  ready(state);
  ready(state, otherBinding, otherScope);
  assert.equal(state.saveOperatorVerification(binding, record()), false, 'Saving requires a matching persisted attempt.');
  assert.equal(state.beginOperatorVerification(binding, scope, 1000), true);
  assert.equal(state.beginOperatorVerification(otherBinding, otherScope, 1000), true);
  assert.equal(state.saveOperatorVerification(binding, record({ scope: otherScope })), false);
  assert.equal(state.saveOperatorVerification(otherBinding, record()), false);
  assert.equal(state.saveOperatorVerification(binding, record()), true);
  assert.equal(state.saveOperatorVerification(otherBinding, record({ scope: otherScope, operatorId: '42' })), true);
  assert.equal(state.getOperatorVerification(binding)?.operatorId, record().operatorId);
  assert.equal(state.getOperatorVerification(otherBinding)?.operatorId, '42');
});

test('dispatching, uncertain, empty and incomplete ready sessions cannot save verification evidence', (t) => {
  const { file, open } = setup(t);
  const state = open();
  const lease = state.claimAuth(scope, 1_000);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease, binding), true);
  assert.equal(state.saveOperatorVerification(binding, record()), false);
  assert.equal(state.markAuthUncertain(lease), true);
  assert.equal(state.saveOperatorVerification(binding, record()), false);
  const replacement = state.claimAuth(scope, 1_000);
  assert.ok(replacement);
  assert.equal(state.publishAuth(replacement, null), true);
  assert.equal(state.getAuthBinding(binding), scope);
  assert.equal(state.saveOperatorVerification(binding, record()), false);
  assert.equal(state.getOperatorVerification(binding), undefined);
  const db = new Database(file);
  try {
    db.prepare("UPDATE auth_coordination SET status = 'ready' WHERE scope = ?").run(scope);
    assert.equal(state.saveOperatorVerification(binding, record()), false);
    db.prepare("UPDATE auth_coordination SET secret_ref = '' WHERE scope = ?").run(scope);
    assert.equal(state.saveOperatorVerification(binding, record()), false);
  } finally { db.close(); }
});

test('late and equal-time conflicting results cannot replace newer verification, exact replay is idempotent', (t) => {
  const { open } = setup(t);
  const first = open();
  const second = open();
  ready(first);
  const newer = record({ verifiedAt: 2000, expiresAt: 62_000 });
  assert.equal(beginAndSave(second, newer), true);
  assert.equal(first.saveOperatorVerification(binding, record()), false);
  assert.equal(first.saveOperatorVerification(binding, { ...newer, operatorId: '17' }), false);
  assert.equal(first.saveOperatorVerification(binding, { ...newer, contextHash: 'f'.repeat(64) }), false);
  assert.equal(first.saveOperatorVerification(binding, { ...newer, expiresAt: 63_000 }), false);
  assert.equal(first.saveOperatorVerification(binding, { ...newer }), true);
  assert.deepEqual(second.getOperatorVerification(binding), newer);
  const latest = record({ verifiedAt: 3000, expiresAt: 63_000, operatorId: '17', contextHash: 'f'.repeat(64) });
  assert.equal(beginAndSave(first, latest), true);
  assert.deepEqual(second.getOperatorVerification(binding), latest);
});

test('logout preserves historical evidence but refuses results arriving after detach', (t) => {
  const { file, open } = setup(t);
  const querying = open();
  const loggingOut = open();
  ready(querying);
  assert.equal(beginAndSave(querying), true);
  const lease = loggingOut.claimAuth(scope, 1_000);
  assert.ok(lease);
  assert.equal(loggingOut.logoutAuth(lease, binding)?.detached, true);
  assert.equal(querying.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), false);
  assert.equal(querying.saveOperatorVerification(binding, record()), false);
  assert.equal(querying.getOperatorVerification(binding), undefined);
  assert.equal(querying.getAuthBinding(binding), undefined);
  assert.equal(querying.getAuth(scope)?.status, 'empty');
  const db = new Database(file, { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT verified_at AS verifiedAt FROM operator_verification').all(), [{ verifiedAt: 1000 }]);
    assert.deepEqual(db.prepare('SELECT started_at AS startedAt, active FROM operator_verification_attempt').all(), [{ startedAt: 1000, active: 0 }]);
  } finally { db.close(); }
});

test('logout and same-scope relogin cannot revive old proofs, inflight results or reused start times', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), true);
  const logout = state.claimAuth(scope, 1000);
  assert.ok(logout);
  assert.equal(state.logoutAuth(logout, binding)?.detached, true);
  state.close();
  const reopened = open();
  ready(reopened);
  assert.equal(reopened.getOperatorVerification(binding), undefined);
  assert.equal(reopened.saveOperatorVerification(binding, record()), false);
  assert.equal(reopened.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), false);
  assert.equal(reopened.beginOperatorVerification(binding, scope, 2000), false);
  assert.equal(beginAndSave(reopened, record({ verifiedAt: 3000 })), true);
  assert.equal(reopened.getOperatorVerification(binding)?.verifiedAt, 3000);
});

test('logout invalidates only a binding that was actually detached, preserving other shared-profile evidence', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  const share = state.claimAuth(scope, 1000);
  assert.ok(share);
  assert.equal(state.bindAuth(share, otherBinding), true);
  assert.equal(beginAndSave(state), true);
  assert.equal(beginAndSave(state, record({ operatorId: '42' }), otherBinding), true);
  const unmatched = state.claimAuth(scope, 1000);
  assert.ok(unmatched);
  assert.equal(state.logoutAuth(unmatched, 'f'.repeat(64))?.detached, false);
  assert.deepEqual(state.getOperatorVerification(binding), record());
  assert.equal(state.getOperatorVerification(otherBinding)?.operatorId, '42');
  const logout = state.claimAuth(scope, 1000);
  assert.ok(logout);
  assert.equal(state.logoutAuth(logout, binding)?.lastReference, false);
  assert.equal(state.getOperatorVerification(binding), undefined);
  assert.equal(state.getOperatorVerification(otherBinding)?.operatorId, '42');
});

test('invalid verification fields fail with sanitized input errors without replacing evidence', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  const invalid: unknown[] = [null, undefined,
    { scope: canary }, { scope: 'A'.repeat(64) }, { contextHash: 'a'.repeat(63) }, { scope: scope + '\n' },
    ...['0', '01', '-1', '1.2', '1e3', ' 1', '1\n', '1\r', '1\u2028', '1'.repeat(129), canary, 1].map((operatorId) => ({ operatorId })),
    ...[-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((verifiedAt) => ({ verifiedAt })),
    ...[0, 1000, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((expiresAt) => ({ expiresAt })),
    { source: 'oa.queryEmployee.userId' }, { source: canary },
  ];
  for (const value of invalid) {
    const candidate = value == null ? value : { ...record(), ...value as object };
    assert.throws(() => state.saveOperatorVerification(binding, candidate as OperatorVerification), typedError('STATE_INPUT_INVALID', 2));
  }
  assert.throws(() => state.saveOperatorVerification(canary, record()), typedError('STATE_INPUT_INVALID', 2));
  assert.throws(() => state.getOperatorVerification(canary), typedError('STATE_INPUT_INVALID', 2));
  assert.deepEqual(state.getOperatorVerification(binding), record());
  assert.equal(beginAndSave(state, record({ operatorId: '1'.repeat(128), verifiedAt: 2000, expiresAt: Number.MAX_SAFE_INTEGER })), true);
});

test('a failed save transaction retains the historical row but keeps current verification unverified', (t) => {
  const { file, open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), true);
  const db = new Database(file);
  try {
    db.exec(`CREATE TRIGGER reject_verification BEFORE UPDATE ON operator_verification
      BEGIN SELECT RAISE(ABORT, '${canary}'); END;`);
    assert.throws(() => state.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), typedError('STATE_UNAVAILABLE', 70));
    assert.equal(state.getOperatorVerification(binding), undefined);
    assert.deepEqual(db.prepare('SELECT verified_at AS verifiedAt FROM operator_verification').all(), [{ verifiedAt: 1000 }]);
    assert.equal(state.getAuthBinding(binding), scope);
    assert.equal(state.getAuth(scope)?.status, 'ready');
    db.exec('DROP TRIGGER reject_verification;');
    assert.equal(state.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), true);
  } finally { db.close(); }
});

test('starting a fresh verification hides existing evidence until its matching result is saved', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), true);
  assert.equal(state.getOperatorVerification(binding), undefined);
  assert.equal(state.beginOperatorVerification(binding, scope, 3000), true);
  assert.equal(state.getOperatorVerification(binding), undefined);
  assert.equal(state.saveOperatorVerification(binding, record({ verifiedAt: 3000 })), true);
  assert.equal(state.getOperatorVerification(binding)?.verifiedAt, 3000);
});

test('older verification starts cannot invalidate a newer result or another scope binding', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  ready(state, otherBinding, otherScope);
  const evidence = record({ verifiedAt: 2000 });
  assert.equal(beginAndSave(state, evidence), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 1999), false);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), false);
  assert.equal(state.beginOperatorVerification(binding, otherScope, 3000), false);
  assert.equal(state.beginOperatorVerification(otherBinding, scope, 3000), false);
  assert.deepEqual(state.getOperatorVerification(binding), evidence);
  assert.equal(state.getOperatorVerification(otherBinding), undefined);
});

test('a newer failed attempt persistently fences a late successful result from an older request', (t) => {
  const { open } = setup(t);
  const earlier = open();
  const later = open();
  ready(earlier);
  assert.equal(beginAndSave(earlier), true);
  assert.equal(earlier.beginOperatorVerification(binding, scope, 2000), true);
  assert.equal(later.beginOperatorVerification(binding, scope, 3000), true);
  assert.equal(earlier.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), false);
  assert.equal(earlier.beginOperatorVerification(binding, scope, 2000), false);
  assert.equal(earlier.beginOperatorVerification(binding, scope, 3000), false);
  assert.equal(earlier.getOperatorVerification(binding), undefined);
  earlier.close();
  later.close();
  const reopened = open();
  assert.equal(reopened.getOperatorVerification(binding), undefined);
  assert.equal(reopened.saveOperatorVerification(binding, record({ verifiedAt: 2000 })), false);
  assert.equal(beginAndSave(reopened, record({ verifiedAt: 4000 })), true);
  assert.equal(reopened.getOperatorVerification(binding)?.verifiedAt, 4000);
});

test('starting verification refuses detached or uncertain sessions and preserves historical evidence', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  const lease = state.claimAuth(scope, 1000);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), false);
  assert.equal(state.markAuthUncertain(lease), true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), false);
  const logout = state.claimAuth(scope, 1000);
  assert.ok(logout);
  assert.equal(state.logoutAuth(logout, binding)?.detached, true);
  assert.equal(state.beginOperatorVerification(binding, scope, 2000), false);
  assert.equal(state.getOperatorVerification(binding), undefined);
});

test('failed verification start transactions roll back their fence without exposing storage errors', (t) => {
  const { file, open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  const db = new Database(file);
  try {
    db.exec(`CREATE TRIGGER reject_invalidation AFTER UPDATE ON operator_verification_attempt
      BEGIN SELECT RAISE(ABORT, '${canary}'); END;`);
    assert.throws(() => state.beginOperatorVerification(binding, scope, 2000), typedError('STATE_UNAVAILABLE', 70));
    assert.deepEqual(state.getOperatorVerification(binding), record());
    db.exec('DROP TRIGGER reject_invalidation;');
    assert.equal(state.beginOperatorVerification(binding, scope, 2000), true);
    assert.equal(state.getOperatorVerification(binding), undefined);
  } finally { db.close(); }
});

test('starting verification rejects malformed scope, binding and times before changing evidence', (t) => {
  const { open } = setup(t);
  const state = open();
  ready(state);
  assert.equal(beginAndSave(state), true);
  for (const startedAt of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => state.beginOperatorVerification(binding, scope, startedAt), typedError('STATE_INPUT_INVALID', 2));
  }
  assert.throws(() => state.beginOperatorVerification(canary, scope, 2000), typedError('STATE_INPUT_INVALID', 2));
  assert.throws(() => state.beginOperatorVerification(binding, canary, 2000), typedError('STATE_INPUT_INVALID', 2));
  assert.deepEqual(state.getOperatorVerification(binding), record());
});

test('schema v2 upgrades to current schema without changing auth leases, bindings, cleanup or execution records', (t) => {
  const { file, open } = setup(t);
  const db = createV2(file);
  const before = legacyRows(db);
  db.close();
  const state = open();
  assert.equal(state.getOperatorVerification(binding), undefined);
  assert.equal(beginAndSave(state), true);
  const observer = new Database(file, { readonly: true });
  try {
    assert.equal(observer.pragma('user_version', { simple: true }), currentStateSchemaVersion);
    assert.deepEqual(legacyRows(observer), before.map((rows, index) => legacyTables[index] === 'execution'
      ? rows.map(row => ({ ...row as Record<string, unknown>, recovery_binding: null })) : rows));
  } finally { observer.close(); }
});

test('read-only v2 state requires upgrade without changing the database', (t) => {
  const { file, open } = setup(t);
  const db = createV2(file);
  db.close();
  const before = readFileSync(file);
  assert.throws(() => open({ readOnly: true }), typedError('STATE_SCHEMA_UPGRADE_REQUIRED', 70));
  assert.deepEqual(readFileSync(file), before);
  const observer = new Database(file, { readonly: true });
  try { assert.equal(observer.pragma('user_version', { simple: true }), 2); }
  finally { observer.close(); }
});

test('a failed v2 upgrade rolls back its version and retains all original data', (t) => {
  const { file, open } = setup(t);
  const db = createV2(file);
  db.exec('CREATE TABLE operator_verification_attempt (unexpected TEXT) STRICT;');
  db.prepare('INSERT INTO operator_verification_attempt VALUES (?)').run(canary);
  const before = legacyRows(db);
  const originalSchema = db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all();
  db.close();
  assert.throws(open, typedError('STATE_UNAVAILABLE', 70));
  const observer = new Database(file);
  try {
    assert.equal(observer.pragma('user_version', { simple: true }), 2);
    assert.deepEqual(legacyRows(observer), before);
    assert.deepEqual(observer.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(), originalSchema);
    assert.deepEqual(observer.prepare('SELECT * FROM operator_verification_attempt').all(), [{ unexpected: canary }]);
    assert.equal(observer.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operator_verification'").get(), undefined);
  } finally { observer.close(); }
});
