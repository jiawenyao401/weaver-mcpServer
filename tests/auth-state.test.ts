import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspect, promisify } from 'node:util';
import Database from 'better-sqlite3';
import { currentStateSchemaVersion, LocalState, type AuthLease, type AuthSessionPublication, type LocalStateOptions } from '../src/runtime/state.js';
import { CliError } from '../src/runtime/errors.js';

const run = promisify(execFile);
const scope = 'oa:test:shared-application';
const firstBinding = 'a'.repeat(64);
const secondBinding = 'b'.repeat(64);
const secret = 'PRIVATE-AUTH-STATE-CANARY';

function setup(t: TestContext, now?: () => number) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-auth-state-'));
  const opened: LocalState[] = [];
  t.after(() => {
    for (const state of opened) state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    file: join(directory, 'state.sqlite3'),
    open(options: Omit<LocalStateOptions, 'now'> = {}) {
      const state = new LocalState(directory, now === undefined ? options : { ...options, now });
      opened.push(state);
      return state;
    },
  };
}

function session(overrides: Partial<AuthSessionPublication> = {}): AuthSessionPublication {
  return { secretRef: randomUUID(), accessExpiresAt: 10_000, storeId: 'encrypted-file-store-1', ...overrides };
}

function ready(state: LocalState, binding = firstBinding, authScope = scope, publication = session()): AuthSessionPublication {
  const lease = state.claimAuth(authScope, 1_000);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease), true);
  assert.equal(state.publishSession(lease, publication, binding), true);
  return publication;
}

function typedError(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.ok(!inspect(error, { depth: 10 }).includes(secret));
    return true;
  };
}

function createV1(file: string) {
  writeFileSync(file, '', { mode: 0o600 });
  const db = new Database(file);
  db.exec(`
    CREATE TABLE auth_coordination (scope TEXT PRIMARY KEY, generation INTEGER NOT NULL,
      secret_ref TEXT, owner TEXT, lease_until INTEGER) STRICT;
    CREATE TABLE execution (id TEXT PRIMARY KEY, scope TEXT NOT NULL, operation TEXT NOT NULL,
      operation_version TEXT NOT NULL, input_hash TEXT NOT NULL, idempotency_key TEXT,
      status TEXT NOT NULL, owner TEXT, object_id TEXT, error_code TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(scope, operation, idempotency_key)) STRICT;
    CREATE TABLE step (execution_id TEXT NOT NULL REFERENCES execution(id), step_id TEXT NOT NULL,
      status TEXT NOT NULL, object_id TEXT, error_code TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(execution_id, step_id)) STRICT;
    PRAGMA user_version = 1;
  `);
  return db;
}

test('v1 migration retains execution data and legacy references while fencing old leases', (t) => {
  const { file, open } = setup(t, () => 100);
  const db = createV1(file);
  const ref = randomUUID();
  const owner = randomUUID();
  db.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?)').run(scope, 7, ref, owner, 200);
  db.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?)').run('quiescent', 2, randomUUID(), null, null);
  db.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?)').run('empty', 3, null, null, null);
  db.prepare('INSERT INTO execution VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('execution-1', 'scope-1', 'oa.expense.draft', '1', 'c'.repeat(64), 'task-1', 'dispatching', 'owner-1', null, null, 1, 500, 2);
  db.prepare('INSERT INTO step VALUES (?, ?, ?, ?, ?, ?)').run('execution-1', 'upload', 'succeeded', 'attachment-1', null, 2);
  const executions = db.prepare('SELECT * FROM execution').all();
  const steps = db.prepare('SELECT * FROM step').all();
  db.close();

  const state = open();
  assert.deepEqual(state.getAuth(scope), {
    generation: 8, secretRef: ref, leaseUntil: null, status: 'uncertain', accessExpiresAt: null, storeId: null,
  });
  assert.equal(state.getAuth('quiescent')?.status, 'uncertain');
  assert.equal(state.getAuth('quiescent')?.generation, 2);
  assert.equal(state.getAuth('empty')?.status, 'empty');
  const oldLease: AuthLease = { scope, owner, generation: 7, secretRef: ref, leaseUntil: 200, status: 'uncertain', accessExpiresAt: null, storeId: null };
  assert.equal(state.publishAuth(oldLease, randomUUID()), false);
  assert.equal(state.publishSession(oldLease, session(), firstBinding), false);
  assert.equal(state.getAuthBinding(firstBinding), undefined);

  const inspectDb = new Database(file, { readonly: true });
  try {
    assert.equal(inspectDb.pragma('user_version', { simple: true }), currentStateSchemaVersion);
    assert.deepEqual(inspectDb.prepare('SELECT * FROM execution').all(), executions.map(row => ({ ...row as Record<string, unknown>, recovery_binding: null })));
    assert.deepEqual(inspectDb.prepare('SELECT * FROM step').all(), steps);
  } finally { inspectDb.close(); }
});

test('failed v1 migration rolls back all schema edits and preserves old records', (t) => {
  const { file, open } = setup(t);
  const db = createV1(file);
  db.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?)').run(scope, 1, null, null, null);
  db.exec('CREATE TABLE auth_binding (unexpected TEXT) STRICT;');
  const columns = db.prepare('PRAGMA table_info(auth_coordination)').all();
  const rows = db.prepare('SELECT * FROM auth_coordination').all();
  db.close();
  assert.throws(open, typedError('STATE_UNAVAILABLE'));
  const inspectDb = new Database(file);
  try {
    assert.equal(inspectDb.pragma('user_version', { simple: true }), 1);
    assert.deepEqual(inspectDb.prepare('PRAGMA table_info(auth_coordination)').all(), columns);
    assert.deepEqual(inspectDb.prepare('SELECT * FROM auth_coordination').all(), rows);
  } finally { inspectDb.close(); }
});

test('unknown future schema is rejected without attempting a downgrade', (t) => {
  const { file, open } = setup(t);
  const db = createV1(file);
  db.pragma('user_version = 99');
  db.close();
  const original = readFileSync(file);
  assert.throws(open, typedError('STATE_SCHEMA_UNSUPPORTED'));
  assert.deepEqual(readFileSync(file), original);
});

test('dispatch is durable and a complete publication becomes ready and bound atomically', (t) => {
  const { open } = setup(t, () => 100);
  const writer = open();
  const observer = open();
  const lease = writer.claimAuth(scope, 500);
  assert.ok(lease);
  assert.equal(lease.status, 'empty');
  assert.equal(observer.claimAuth(scope, 500), undefined);
  assert.equal(writer.publishSession(lease, session(), firstBinding), false, 'Publishing requires a durable dispatch marker.');
  assert.equal(writer.markAuthDispatch(lease), true);
  assert.equal(writer.markAuthDispatch(lease), false);
  assert.equal(observer.getAuth(scope)?.status, 'dispatching');
  assert.equal(observer.getAuthBinding(firstBinding), undefined);
  const publication = session();
  assert.equal(writer.publishSession(lease, publication, firstBinding), true);
  assert.deepEqual(observer.getAuth(scope), { generation: lease.generation, ...publication, leaseUntil: null, status: 'ready' });
  assert.equal(observer.getAuthBinding(firstBinding), scope);
  assert.equal(observer.countAuthBindings(scope), 1);
  assert.equal(writer.publishSession(lease, session(), secondBinding), false);
  assert.equal(observer.getAuthBinding(secondBinding), undefined);
});

test('first login binding stays discoverable through dispatch and an uncertain response', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const observer = open();
  const lease = state.claimAuth(scope, 100);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease, firstBinding), true);
  assert.equal(observer.getAuthBinding(firstBinding), scope);
  assert.equal(observer.getAuth(scope)?.status, 'dispatching');
  assert.equal(observer.getAuth(scope)?.secretRef, null);
  assert.equal(observer.countAuthBindings(scope), 1);
  assert.equal(state.markAuthUncertain(lease), true);
  assert.equal(observer.getAuthBinding(firstBinding), scope);
  assert.equal(observer.getAuth(scope)?.status, 'uncertain');
  const logout = observer.claimAuth(scope, 100);
  assert.ok(logout);
  assert.deepEqual(observer.logoutAuth(logout, firstBinding), {
    detached: true, lastReference: true, secretRef: null, storeId: null,
  });
  assert.equal(state.getAuthBinding(firstBinding), undefined);
  assert.equal(state.getAuth(scope)?.status, 'empty');
});

test('conflicting first-login bindings are rejected before dispatch without moving the existing binding', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const first = state.claimAuth(scope, 100);
  const other = state.claimAuth('other-app', 100);
  assert.ok(first);
  assert.ok(other);
  assert.equal(state.markAuthDispatch(first, firstBinding), true);
  assert.throws(() => state.markAuthDispatch(other, firstBinding), typedError('AUTH_BINDING_CONFLICT'));
  assert.equal(state.getAuthBinding(firstBinding), scope);
  assert.equal(state.getAuth(scope)?.status, 'dispatching');
  assert.equal(state.getAuth('other-app')?.status, 'empty');
  assert.equal(state.countAuthBindings('other-app'), 0);
  assert.equal(state.releaseAuth(other), true);
});

test('expired first-login lease cannot publish a binding or a new dispatch marker', (t) => {
  let now = 100;
  const { open } = setup(t, () => now);
  const state = open();
  const expired = state.claimAuth(scope, 10);
  assert.ok(expired);
  now = 110;
  assert.equal(state.markAuthDispatch(expired, firstBinding), false);
  assert.equal(state.getAuthBinding(firstBinding), undefined);
  assert.equal(state.getAuth(scope)?.status, 'empty');
  const active = state.claimAuth(scope, 100);
  assert.ok(active);
  assert.equal(state.markAuthDispatch(active, firstBinding), true);
  now = active.leaseUntil;
  const replacement = state.claimAuth(scope, 100);
  assert.ok(replacement);
  assert.equal(replacement.status, 'uncertain');
  assert.equal(state.getAuthBinding(firstBinding), scope);
  assert.equal(state.markAuthDispatch(active, secondBinding), false);
  assert.equal(state.getAuthBinding(secondBinding), undefined);
});

test('expired dispatched lease turns uncertain and late owners cannot publish or bind', (t) => {
  let now = 100;
  const { open } = setup(t, () => now);
  const writer = open();
  const other = open();
  const initial = ready(writer);
  const lost = writer.claimAuth(scope, 20);
  assert.ok(lost);
  assert.equal(writer.markAuthDispatch(lost), true);
  assert.equal(other.getAuth(scope)?.secretRef, initial.secretRef);
  now = lost.leaseUntil;
  assert.equal(writer.publishSession(lost, session()), false);
  const replacement = other.claimAuth(scope, 50);
  assert.ok(replacement);
  assert.equal(replacement.status, 'uncertain');
  assert.equal(replacement.generation, lost.generation + 1);
  assert.equal(replacement.secretRef, initial.secretRef);
  assert.equal(writer.releaseAuth(lost), false);
  assert.equal(writer.markAuthUncertain(lost), false);
  assert.equal(writer.publishAuth(lost, randomUUID()), false);
  assert.equal(writer.bindAuth(lost, secondBinding), false);
  assert.equal(other.bindAuth(replacement, secondBinding), false);
  assert.equal(other.publishSession(replacement, session(), secondBinding), false);
  assert.equal(other.releaseAuth(replacement), true);
  assert.equal(other.getAuth(scope)?.status, 'uncertain');
  assert.equal(other.getAuthBinding(firstBinding), scope);
});

test('release and explicit uncertainty keep old references without restoring ready', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const original = ready(state);
  const dispatch = state.claimAuth(scope, 100);
  assert.ok(dispatch);
  assert.equal(state.markAuthDispatch(dispatch), true);
  assert.equal(state.releaseAuth(dispatch), true);
  assert.equal(state.getAuth(scope)?.status, 'uncertain');
  assert.equal(state.getAuth(scope)?.secretRef, original.secretRef);
  const retry = state.claimAuth(scope, 100);
  assert.ok(retry);
  assert.equal(state.markAuthDispatch(retry), true, 'An explicitly authorized login may start from uncertain.');
  assert.equal(state.markAuthUncertain(retry), true);
  assert.equal(state.markAuthUncertain(retry), false);
  assert.equal(state.getAuth(scope)?.leaseUntil, null);
  assert.equal(state.getAuth(scope)?.secretRef, original.secretRef);
});

test('profiles share a ready scope and only the last logout clears session metadata', (t) => {
  const { open } = setup(t, () => 100);
  const first = open();
  const second = open();
  const original = ready(first);
  const attach = second.claimAuth(scope, 100);
  assert.ok(attach);
  assert.equal(second.bindAuth(attach, secondBinding), true);
  assert.equal(first.countAuthBindings(scope), 2);
  const duplicate = first.claimAuth(scope, 100);
  assert.ok(duplicate);
  assert.equal(first.bindAuth(duplicate, firstBinding), true);
  assert.equal(first.countAuthBindings(scope), 2);
  const detachFirst = first.claimAuth(scope, 100);
  assert.ok(detachFirst);
  assert.deepEqual(first.logoutAuth(detachFirst, firstBinding), { detached: true, lastReference: false, secretRef: null, storeId: null });
  assert.equal(second.getAuth(scope)?.status, 'ready');
  assert.equal(second.getAuth(scope)?.secretRef, original.secretRef);
  assert.equal(first.getAuthBinding(firstBinding), undefined);
  assert.equal(second.getAuthBinding(secondBinding), scope);
  assert.equal(first.countAuthBindings(scope), 1);
  const detachLast = second.claimAuth(scope, 100);
  assert.ok(detachLast);
  assert.deepEqual(second.logoutAuth(detachLast, secondBinding), { detached: true, lastReference: true, secretRef: original.secretRef, storeId: original.storeId });
  assert.equal(first.countAuthBindings(scope), 0);
  assert.deepEqual(first.getAuth(scope), {
    generation: detachLast.generation, status: 'empty', secretRef: null, accessExpiresAt: null, storeId: null, leaseUntil: null,
  });
});

test('missing or foreign logout binding leaves the existing shared session unchanged', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const original = ready(state);
  ready(state, secondBinding, 'other-app');
  for (const binding of ['c'.repeat(64), secondBinding]) {
    const lease = state.claimAuth(scope, 100);
    assert.ok(lease);
    assert.deepEqual(state.logoutAuth(lease, binding), { detached: false, lastReference: false, secretRef: null, storeId: null });
    assert.equal(state.getAuth(scope)?.secretRef, original.secretRef);
    assert.equal(state.getAuth(scope)?.leaseUntil, null);
  }
  assert.equal(state.getAuthBinding(firstBinding), scope);
  assert.equal(state.getAuthBinding(secondBinding), 'other-app');
});

test('a binding cannot be silently moved by bind or publish, and failed publication is atomic', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  ready(state);
  const other = ready(state, secondBinding, 'other-app');
  const bind = state.claimAuth('other-app', 100);
  assert.ok(bind);
  assert.throws(() => state.bindAuth(bind, firstBinding), typedError('AUTH_BINDING_CONFLICT'));
  assert.equal(state.releaseAuth(bind), true);
  const publish = state.claimAuth('other-app', 100);
  assert.ok(publish);
  assert.equal(state.markAuthDispatch(publish), true);
  assert.throws(() => state.publishSession(publish, session(), firstBinding), typedError('AUTH_BINDING_CONFLICT'));
  assert.equal(state.getAuth('other-app')?.secretRef, other.secretRef);
  assert.equal(state.getAuth('other-app')?.status, 'dispatching');
  assert.deepEqual(state.getAuthCleanup('other-app'), []);
  assert.equal(state.getAuthBinding(firstBinding), scope);
  assert.equal(state.getAuthBinding(secondBinding), 'other-app');
  assert.equal(state.markAuthUncertain(publish), true);
});

test('empty and legacy metadata cannot be bound as an authenticated ready session', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const empty = state.claimAuth(scope, 100);
  assert.ok(empty);
  assert.equal(state.bindAuth(empty, firstBinding), false);
  const ref = randomUUID();
  assert.equal(state.publishAuth(empty, ref), true);
  assert.equal(state.getAuth(scope)?.status, 'uncertain');
  const legacy = state.claimAuth(scope, 100);
  assert.ok(legacy);
  assert.equal(state.bindAuth(legacy, firstBinding), false);
  assert.equal(state.publishAuth(legacy, null), true);
  assert.equal(state.getAuth(scope)?.status, 'empty');
  assert.equal(state.getAuthBinding(firstBinding), undefined);
});

test('application environment registration is idempotent and rejects cross-environment reuse after restart', (t) => {
  const { open } = setup(t);
  const first = open();
  const second = open();
  const hash = 'd'.repeat(64);
  first.assertAuthEnvironment(hash, 'test');
  second.assertAuthEnvironment(hash, 'test');
  assert.throws(() => second.assertAuthEnvironment(hash, 'production'), typedError('AUTH_ENVIRONMENT_CONFLICT'));
  second.assertAuthEnvironment('e'.repeat(64), 'production');
  first.close();
  assert.throws(() => open().assertAuthEnvironment(hash, 'production'), typedError('AUTH_ENVIRONMENT_CONFLICT'));
});

test('process death after dispatch preserves uncertainty and the previous committed reference', { timeout: 20_000 }, async (t) => {
  let now = 100;
  const { directory, open } = setup(t, () => now);
  const state = open();
  const original = ready(state);
  const source = new URL('../src/runtime/state.ts', import.meta.url).href;
  const child = `
    import { writeSync } from 'node:fs';
    import { LocalState } from ${JSON.stringify(source)};
    const state = new LocalState(${JSON.stringify(directory)}, { now: () => 100 });
    const lease = state.claimAuth(${JSON.stringify(scope)}, 20);
    if (!lease || !state.markAuthDispatch(lease)) process.exit(2);
    writeSync(1, JSON.stringify(lease));
    if (process.platform !== 'win32') process.kill(process.pid, 'SIGKILL');
    state.close();
  `;
  let output: string;
  try {
    const result = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child]);
    assert.equal(process.platform, 'win32');
    output = result.stdout;
  } catch (error) {
    const stopped = error as { signal?: string; stdout?: string };
    assert.equal(stopped.signal, 'SIGKILL');
    assert.ok(stopped.stdout);
    output = stopped.stdout;
  }
  const lost = JSON.parse(output) as AuthLease;
  assert.equal(state.getAuth(scope)?.status, 'dispatching');
  now = 120;
  const successor = open().claimAuth(scope, 100);
  assert.ok(successor);
  assert.equal(successor.status, 'uncertain');
  assert.equal(successor.secretRef, original.secretRef);
  assert.equal(state.publishSession(lost, session()), false);
  assert.equal(state.logoutAuth(lost, firstBinding), undefined);
  assert.equal(state.getAuthBinding(firstBinding), scope);
});

test('invalid auth inputs and storage failures expose only fixed typed errors', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const lease = state.claimAuth(scope, 100);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease), true);
  for (const bad of [session({ secretRef: secret }), session({ storeId: `${secret}\n` }), session({ accessExpiresAt: Number.NaN })]) {
    assert.throws(() => state.publishSession(lease, bad, firstBinding), typedError('STATE_INPUT_INVALID'));
  }
  assert.throws(() => state.getAuthBinding(secret), typedError('STATE_INPUT_INVALID'));
  assert.throws(() => state.assertAuthEnvironment(secret, 'test'), typedError('STATE_INPUT_INVALID'));
  assert.throws(() => state.claimAuth(scope, Infinity), typedError('STATE_INPUT_INVALID'));
  assert.throws(() => state.bindAuth({ ...lease, generation: 0 }, firstBinding), typedError('STATE_INPUT_INVALID'));
  assert.equal(state.getAuth(scope)?.status, 'dispatching');
  state.close();
  assert.throws(() => state.getAuth(scope), typedError('STATE_UNAVAILABLE'));
});

test('read-only state does not create a missing directory or database', (t) => {
  const { directory, open } = setup(t);
  assert.throws(() => open({ readOnly: true }), typedError('STATE_UNAVAILABLE'));
  assert.deepEqual(readdirSync(directory), []);
  const missing = join(directory, 'missing');
  assert.throws(() => new LocalState(missing, { readOnly: true }), typedError('STATE_UNAVAILABLE'));
  assert.equal(existsSync(missing), false);
});

test('read-only v1 access requires an explicit upgrade and leaves the schema and file unchanged', (t) => {
  const { file, open } = setup(t);
  const legacy = createV1(file);
  legacy.prepare('INSERT INTO auth_coordination VALUES (?, ?, ?, ?, ?)').run(scope, 2, randomUUID(), null, null);
  legacy.close();
  const before = readFileSync(file);
  assert.throws(() => open({ readOnly: true }), (error: unknown) => {
    assert.ok(typedError('STATE_SCHEMA_UPGRADE_REQUIRED')(error));
    assert.equal((error as CliError).exitCode, 70);
    return true;
  });
  assert.deepEqual(readFileSync(file), before);
  const inspection = new Database(file, { readonly: true });
  try { assert.equal(inspection.pragma('user_version', { simple: true }), 1); }
  finally { inspection.close(); }
});

test('read-only current schema does not alter journal mode, rows or the database file', (t) => {
  const { file, open } = setup(t, () => 100);
  const writable = open();
  const initial = ready(writable);
  writable.close();
  const preparation = new Database(file);
  assert.equal(preparation.pragma('journal_mode = DELETE', { simple: true }), 'delete');
  preparation.close();
  const before = readFileSync(file);
  const readonly = open({ readOnly: true });
  assert.equal(readonly.getAuth(scope)?.secretRef, initial.secretRef);
  assert.equal(readonly.getAuthBinding(firstBinding), scope);
  assert.throws(() => readonly.assertAuthEnvironment('f'.repeat(64), 'test'), typedError('STATE_UNAVAILABLE'));
  readonly.close();
  assert.deepEqual(readFileSync(file), before);
  const inspection = new Database(file, { readonly: true });
  try {
    assert.equal(inspection.pragma('journal_mode', { simple: true }), 'delete');
    assert.equal(inspection.pragma('user_version', { simple: true }), currentStateSchemaVersion);
    assert.equal((inspection.prepare('SELECT COUNT(*) AS count FROM auth_environment').get() as { count: number }).count, 0);
  } finally { inspection.close(); }
});

test('current-schema open and reads avoid migration write locks while writes respect the busy budget', (t) => {
  const { file, open } = setup(t, () => 100);
  ready(open());
  const blocker = new Database(file);
  blocker.exec('BEGIN IMMEDIATE');
  try {
    const openedAt = performance.now();
    const readonly = open({ readOnly: true, busyTimeoutMs: 20 });
    const writable = open({ busyTimeoutMs: 20 });
    assert.equal(readonly.getAuth(scope)?.status, 'ready');
    assert.equal(writable.getAuthBinding(firstBinding), scope);
    assert.ok(performance.now() - openedAt < 500, 'Existing-schema reads must not wait for the held writer.');
    const writeAt = performance.now();
    assert.throws(() => writable.claimAuth(scope, 100), typedError('STATE_UNAVAILABLE'));
    assert.ok(performance.now() - writeAt < 500, 'The configured short SQLite busy timeout must replace the 3-second default.');
    assert.equal(blocker.inTransaction, true);
  } finally { blocker.exec('ROLLBACK'); blocker.close(); }
});

test('invalid busy timeouts fail before creating the state database', (t) => {
  const { directory, open } = setup(t);
  for (const busyTimeoutMs of [0, -1, 1.5, 3001, Infinity, Number.NaN]) {
    assert.throws(() => open({ busyTimeoutMs }), typedError('STATE_INPUT_INVALID'));
  }
  assert.deepEqual(readdirSync(directory), []);
});

test('replacing a session records the previous secret store and reference in the same commit', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const initial = ready(state);
  const lease = state.claimAuth(scope, 100);
  assert.ok(lease);
  assert.equal(state.markAuthDispatch(lease), true);
  const replacement = session({ storeId: 'replacement-store' });
  assert.equal(state.publishSession(lease, replacement), true);
  state.close();
  const reopened = open();
  assert.equal(reopened.getAuth(scope)?.secretRef, replacement.secretRef);
  assert.deepEqual(reopened.getAuthCleanup(scope), [{ secretRef: initial.secretRef, storeId: initial.storeId }]);
  assert.equal(reopened.ackAuthCleanup('other-scope', initial.secretRef), false);
  assert.equal(reopened.ackAuthCleanup(scope, randomUUID()), false);
  assert.equal(reopened.ackAuthCleanup(scope, initial.secretRef), true);
  assert.equal(reopened.ackAuthCleanup(scope, initial.secretRef), false);
  assert.deepEqual(reopened.getAuthCleanup(scope), []);
  assert.equal(reopened.getAuth(scope)?.secretRef, replacement.secretRef);
});

test('the last logout retains its binding until retired-secret cleanup has been acknowledged', (t) => {
  const { open } = setup(t, () => 100);
  const state = open();
  const initial = ready(state);
  const attach = state.claimAuth(scope, 100);
  assert.ok(attach);
  assert.equal(state.bindAuth(attach, secondBinding), true);
  const refresh = state.claimAuth(scope, 100);
  assert.ok(refresh);
  assert.equal(state.markAuthDispatch(refresh), true);
  const current = session();
  assert.equal(state.publishSession(refresh, current), true);
  const firstLogout = state.claimAuth(scope, 100);
  assert.ok(firstLogout);
  assert.equal(state.logoutAuth(firstLogout, firstBinding)?.lastReference, false);
  assert.equal(state.getAuthCleanup(scope).length, 1);
  const lastLogout = state.claimAuth(scope, 100);
  assert.ok(lastLogout);
  assert.throws(() => state.logoutAuth(lastLogout, secondBinding), (error: unknown) => {
    assert.ok(typedError('AUTH_CLEANUP_REQUIRED')(error));
    assert.equal((error as CliError).exitCode, 3);
    return true;
  });
  assert.equal(state.getAuthBinding(secondBinding), scope);
  assert.equal(state.getAuth(scope)?.secretRef, current.secretRef);
  assert.equal(state.ackAuthCleanup(scope, initial.secretRef), true);
  assert.deepEqual(state.logoutAuth(lastLogout, secondBinding), {
    detached: true, lastReference: true, secretRef: current.secretRef, storeId: current.storeId,
  });
  assert.equal(state.getAuthBinding(secondBinding), undefined);
  assert.deepEqual(state.getAuthCleanup(scope), []);
});

test('cleanup acknowledgment cannot discard evidence for a currently published reference', (t) => {
  const { file, open } = setup(t, () => 100);
  const state = open();
  const current = ready(state);
  const fixture = new Database(file);
  fixture.prepare('INSERT INTO auth_cleanup (scope, secret_ref, store_id) VALUES (?, ?, ?)').run(scope, current.secretRef, current.storeId);
  fixture.close();
  assert.equal(state.ackAuthCleanup(scope, current.secretRef), false);
  assert.deepEqual(state.getAuthCleanup(scope), [{ secretRef: current.secretRef, storeId: current.storeId }]);
  assert.equal(state.getAuth(scope)?.secretRef, current.secretRef);
});
