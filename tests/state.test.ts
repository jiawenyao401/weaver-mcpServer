import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { currentStateSchemaVersion, LocalState, type PrepareExecution } from '../src/runtime/state.js';

const run = promisify(execFile);
const authScope = 'oa:test:app';
const spec: PrepareExecution = {
  scope: { profile: 'oa-test', provider: 'oa', connection: 'oa-test', operatorId: '1001' },
  operation: 'oa.expense.draft',
  operationVersion: '1',
  inputHash: 'a'.repeat(64),
  idempotencyKey: 'test-draft',
};

function setup(t: TestContext, options?: { now?: () => number }) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-state-'));
  const states: LocalState[] = [];
  t.after(() => {
    for (const state of states) state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    open: () => {
      const state = new LocalState(directory, options);
      states.push(state);
      return state;
    },
  };
}

test('independent database connections see only a committed secret reference', (t) => {
  let now = 100;
  const { open } = setup(t, { now: () => now });
  const first = open();
  const second = open();
  const original = first.claimAuth(authScope, 30);
  assert.ok(original);
  assert.equal(second.claimAuth(authScope, 30), undefined);
  assert.equal(second.getAuth(authScope)?.secretRef, null);
  assert.throws(() => first.publishAuth(original, 'not-a-version-slot'), { code: 'STATE_INPUT_INVALID' });
  const originalRef = randomUUID();
  assert.equal(first.publishAuth(original, originalRef), true);
  assert.equal(second.getAuth(authScope)?.secretRef, originalRef);

  const expired = first.claimAuth(authScope, 30);
  assert.ok(expired);
  now += 30;
  assert.equal(first.publishAuth(expired, randomUUID()), false);
  const successor = second.claimAuth(authScope, 30);
  assert.ok(successor);
  assert.equal(successor.generation, expired.generation + 1);
  assert.equal(first.releaseAuth(expired), false);
  assert.equal(first.publishAuth(expired, randomUUID()), false);
  assert.equal(first.getAuth(authScope)?.secretRef, originalRef);
  const successorRef = randomUUID();
  assert.equal(second.publishAuth(successor, successorRef), true);
  second.close();

  const reopened = open();
  assert.deepEqual(reopened.getAuth(authScope), {
    generation: successor.generation,
    secretRef: successorRef,
    leaseUntil: null,
    status: 'uncertain',
    accessExpiresAt: null,
    storeId: null,
  });
  const logout = reopened.claimAuth(authScope, 30);
  assert.ok(logout);
  assert.equal(reopened.publishAuth(logout, null), true);
  assert.equal(first.getAuth(authScope)?.secretRef, null);
});

test('execution idempotency binds actor, input and operation version', (t) => {
  const { open } = setup(t);
  const first = open();
  const second = open();
  const prepared = first.prepareExecution(spec);
  assert.equal(prepared.created, true);
  const duplicate = second.prepareExecution(spec);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.execution.executionId, prepared.execution.executionId);
  assert.throws(() => second.prepareExecution({ ...spec, inputHash: 'b'.repeat(64) }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => second.prepareExecution({ ...spec, operationVersion: '2' }), { code: 'IDEMPOTENCY_CONFLICT' });

  const otherScope = { ...spec.scope, operatorId: '1002' };
  assert.equal(second.getExecution(otherScope, { executionId: prepared.execution.executionId }), undefined);
  assert.notEqual(second.prepareExecution({ ...spec, scope: otherScope }).execution.executionId, prepared.execution.executionId);
  assert.equal(second.claimExecution(otherScope, prepared.execution.executionId, spec.inputHash, spec.operationVersion), undefined);
  assert.equal(second.claimExecution(spec.scope, prepared.execution.executionId, spec.inputHash, '2'), undefined);
  assert.equal(second.claimExecution(spec.scope, prepared.execution.executionId, 'b'.repeat(64), spec.operationVersion), undefined);
});

test('concurrent CLI processes cannot replay a dispatched execution', { timeout: 20_000 }, async (t) => {
  const { directory, open } = setup(t);
  const state = open();
  const id = state.prepareExecution(spec).execution.executionId;
  const source = new URL('../src/runtime/state.ts', import.meta.url).href;
  const child = `
    import { writeSync } from 'node:fs';
    import { LocalState } from ${JSON.stringify(source)};
    const state = new LocalState(${JSON.stringify(directory)});
    const claim = state.claimExecution(${JSON.stringify(spec.scope)}, ${JSON.stringify(id)}, ${JSON.stringify(spec.inputHash)}, '1');
    if (claim) {
      state.startStep(claim, 'save-draft');
      writeSync(1, 'true');
      if (process.platform !== 'win32') process.kill(process.pid, 'SIGKILL');
    } else {
      writeSync(1, 'false');
    }
    state.close();
  `;
  const commands = ['--import', 'tsx', '--input-type=module', '-e', child];
  const results = await Promise.allSettled([run(process.execPath, commands), run(process.execPath, commands)]);
  const outputs = results.map((result) => {
    if (result.status === 'fulfilled') return result.value.stdout;
    const error = result.reason as { signal?: string; stdout?: string };
    assert.equal(error.signal, 'SIGKILL');
    return error.stdout;
  });
  assert.deepEqual(outputs.sort(), ['false', 'true']);
  assert.equal(results.filter(({ status }) => status === 'rejected').length, process.platform === 'win32' ? 0 : 1);
  state.close();

  const reopened = open();
  assert.equal(reopened.claimExecution(spec.scope, id, spec.inputHash, spec.operationVersion), undefined);
  const record = reopened.getExecution(spec.scope, { operation: spec.operation, idempotencyKey: spec.idempotencyKey! });
  assert.equal(record?.status, 'dispatching');
  assert.equal(record?.steps[0]?.status, 'dispatching');
});

test('a response loss retains completed steps and fences the uncertain execution', (t) => {
  let now = 200;
  const { open } = setup(t, { now: () => now });
  const state = open();
  const prepared = state.prepareExecution(spec).execution;
  const claim = state.claimExecution(spec.scope, prepared.executionId, spec.inputHash, spec.operationVersion);
  assert.ok(claim);
  state.startStep(claim, 'upload');
  assert.throws(() => state.startStep(claim, 'save'), { code: 'STATE_TRANSITION_INVALID' });
  state.finishStep(claim, 'upload', { status: 'succeeded', objectId: 'att-01' });
  now++;
  state.startStep(claim, 'save');
  assert.throws(() => state.finishExecution(claim, { status: 'failed' }), { code: 'STATE_TRANSITION_INVALID' });
  state.finishExecution(claim, { status: 'uncertain', errorCode: 'WRITE_UNCERTAIN' });
  assert.throws(() => state.startStep(claim, 'save'), { code: 'STATE_TRANSITION_INVALID' });
  assert.equal(open().claimExecution(spec.scope, prepared.executionId, spec.inputHash, spec.operationVersion), undefined);

  const result = state.getExecution(spec.scope, { executionId: prepared.executionId });
  assert.equal(result?.status, 'uncertain');
  assert.deepEqual(result?.steps.map(({ stepId, status, objectId }) => ({ stepId, status, objectId })), [
    { stepId: 'upload', status: 'succeeded', objectId: 'att-01' },
    { stepId: 'save', status: 'uncertain', objectId: null },
  ]);
  const expiry = state.prepareExecution({ ...spec, idempotencyKey: 'expired' }).execution;
  now = expiry.expiresAt;
  assert.equal(state.claimExecution(spec.scope, expiry.executionId, spec.inputHash, spec.operationVersion), undefined);
});

test('unsupported schemas and corrupt records fail without overwriting state', (t) => {
  const { directory, open } = setup(t);
  const file = join(directory, 'state.sqlite3');
  writeFileSync(file, '', { mode: 0o600 });
  const incompatible = new Database(file);
  incompatible.pragma('user_version = 99');
  incompatible.close();
  const original = readFileSync(file);
  assert.throws(open, { code: 'STATE_SCHEMA_UNSUPPORTED' });
  assert.deepEqual(readFileSync(file), original);

  const broken = Buffer.from('not a database');
  writeFileSync(file, broken);
  assert.throws(open, { code: 'STATE_UNAVAILABLE' });
  assert.deepEqual(readFileSync(file), broken);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('state database rejects symbolic links without modifying the target', { skip: process.platform === 'win32' }, (t) => {
  const { directory, open } = setup(t);
  const target = join(directory, 'other');
  writeFileSync(target, 'not state', { mode: 0o600 });
  symlinkSync(target, join(directory, 'state.sqlite3'));
  assert.throws(open, { code: 'STATE_UNAVAILABLE' });
  assert.equal(readFileSync(target, 'utf8'), 'not state');
});

function populatedV3(t: TestContext) {
  const fixture = setup(t, { now: () => 100 });
  const state = fixture.open();
  const application = 'a'.repeat(64);
  const binding = 'b'.repeat(64);
  const first = state.claimAuth(application, 1000)!;
  assert.equal(state.markAuthDispatch(first, binding), true);
  state.publishSession(first, { secretRef: randomUUID(), accessExpiresAt: 10000, storeId: 'encrypted-file-1' }, binding);
  const replacement = state.claimAuth(application, 1000)!;
  assert.equal(state.markAuthDispatch(replacement), true);
  state.publishSession(replacement, { secretRef: randomUUID(), accessExpiresAt: 20000, storeId: 'encrypted-file-1' });
  state.assertAuthEnvironment('c'.repeat(64), 'test');
  const proof = { scope: application, contextHash: 'd'.repeat(64), operatorId: '9007199254740993123',
    verifiedAt: 100, expiresAt: 10000, source: 'oa.queryEmployee.id' as const };
  assert.equal(state.beginOperatorVerification(binding, application, proof.verifiedAt), true);
  assert.equal(state.saveOperatorVerification(binding, proof), true);
  const activeLease = state.claimAuth(application, 1000)!;
  const old = state.prepareExecution(spec).execution;
  const claim = state.claimExecution(spec.scope, old.executionId, spec.inputHash, spec.operationVersion)!;
  state.startStep(claim, 'upload');
  state.finishStep(claim, 'upload', { status: 'succeeded', objectId: 'old-file-1' });
  state.finishExecution(claim, { status: 'uncertain', errorCode: 'WRITE_UNCERTAIN' });
  const pending = state.prepareExecution({ ...spec, idempotencyKey: 'old-pending' }).execution;
  state.close();
  const file = join(fixture.directory, 'state.sqlite3');
  const db = new Database(file);
  db.exec('DROP TABLE legacy_oa_execution; DROP TABLE expense_resource_claim; ALTER TABLE execution DROP COLUMN recovery_binding; PRAGMA user_version = 3;');
  db.pragma('journal_mode = DELETE');
  const tables = ['auth_coordination', 'auth_binding', 'auth_environment', 'auth_cleanup', 'operator_verification', 'operator_verification_attempt', 'execution', 'step'];
  const rows = Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
  db.close();
  return { ...fixture, file, rows, tables, old, pending, application, binding, proof, activeLease };
}

test('v3 migration to current schema preserves every state row and leaves historical recovery bindings null', (t) => {
  const fixture = populatedV3(t);
  const state = fixture.open();
  const db = new Database(fixture.file, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), currentStateSchemaVersion);
    for (const table of fixture.tables) {
      const expected = fixture.rows[table] as Record<string, unknown>[];
      assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(), table === 'execution'
        ? expected.map(row => ({ ...row, recovery_binding: null })) : expected);
    }
  } finally { db.close(); }
  assert.deepEqual(state.getOperatorVerification(fixture.binding), fixture.proof);
  assert.equal(state.getAuthBinding(fixture.binding), fixture.application);
  assert.equal(state.releaseAuth(fixture.activeLease), true, 'Migration must not invalidate an existing v3 auth lease.');
  assert.equal(state.getExecution(spec.scope, fixture.old)?.steps[0]?.objectId, 'old-file-1');
  assert.equal(state.getExecutionForRecovery('e'.repeat(64), fixture.old.executionId), undefined);
  const duplicate = state.prepareExecution({ ...spec, recoveryBinding: 'e'.repeat(64) });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.execution.executionId, fixture.old.executionId);
  assert.equal(state.getExecutionForRecovery('e'.repeat(64), fixture.old.executionId), undefined, 'A duplicate prepare cannot invent a historical binding.');
  assert.ok(state.claimExecution(spec.scope, fixture.pending.executionId, spec.inputHash, spec.operationVersion));
});

test('read-only v3 refuses implicit upgrade without modifying the database', (t) => {
  const fixture = populatedV3(t);
  const before = readFileSync(fixture.file);
  assert.throws(() => new LocalState(fixture.directory, { readOnly: true }), { code: 'STATE_SCHEMA_UPGRADE_REQUIRED', exitCode: 70 });
  assert.deepEqual(readFileSync(fixture.file), before);
  const db = new Database(fixture.file, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 3);
    assert.equal((db.prepare('PRAGMA table_info(execution)').all() as { name: string }[]).some(column => column.name === 'recovery_binding'), false);
  } finally { db.close(); }
});

test('a blocked v3 migration commit rolls back the added column, version and all data', (t) => {
  const fixture = populatedV3(t);
  const blocker = new Database(fixture.file);
  const schema = blocker.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all();
  blocker.exec('BEGIN');
  blocker.prepare('SELECT * FROM execution').all();
  try {
    assert.throws(() => new LocalState(fixture.directory, { busyTimeoutMs: 20 }), { code: 'STATE_UNAVAILABLE', exitCode: 70 });
  } finally { blocker.exec('ROLLBACK'); blocker.close(); }
  const db = new Database(fixture.file, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 3);
    assert.deepEqual(db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(), schema);
    for (const table of fixture.tables) assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(), fixture.rows[table]);
  } finally { db.close(); }
  fixture.open().close();
});

test('recovery lookup matches a hash and exact execution ID without broadening claim or changing a saved binding', (t) => {
  const fixture = setup(t);
  const state = fixture.open();
  const recoveryBinding = 'a'.repeat(64);
  const record = state.prepareExecution({ ...spec, recoveryBinding }).execution;
  assert.deepEqual(state.getExecutionForRecovery(recoveryBinding, record.executionId), record);
  assert.equal(state.getExecutionForRecovery('b'.repeat(64), record.executionId), undefined);
  assert.equal(state.getExecutionForRecovery(recoveryBinding, record.executionId + '%'), undefined);
  assert.equal(state.getExecutionForRecovery(recoveryBinding, randomUUID()), undefined);
  assert.throws(() => state.getExecutionForRecovery('CANARY_INVALID_BINDING', record.executionId), { code: 'STATE_INPUT_INVALID' });
  assert.throws(() => state.prepareExecution({ ...spec, idempotencyKey: 'invalid', recoveryBinding: 'CANARY_INVALID_BINDING' }), { code: 'STATE_INPUT_INVALID' });
  const duplicate = state.prepareExecution({ ...spec, recoveryBinding: 'b'.repeat(64) });
  assert.equal(duplicate.execution.executionId, record.executionId);
  assert.equal(state.getExecutionForRecovery('b'.repeat(64), record.executionId), undefined);
  const readonly = new LocalState(fixture.directory, { readOnly: true });
  try { assert.deepEqual(readonly.getExecutionForRecovery(recoveryBinding, record.executionId), record); }
  finally { readonly.close(); }
  assert.equal(state.claimExecution({ ...spec.scope, connection: 'different-app' }, record.executionId, spec.inputHash, spec.operationVersion), undefined);
  assert.ok(state.claimExecution(spec.scope, record.executionId, spec.inputHash, spec.operationVersion));
});
