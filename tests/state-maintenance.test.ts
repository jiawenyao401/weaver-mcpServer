import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, chmodSync, readFileSync, readdirSync, statSync, symlinkSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { backupLocalState, currentStateSchemaVersion, inspectLocalState, LocalState, migrateLocalState } from '../src/runtime/state.js';
import { runStateBackup, runStateInspect, runStateMigrate } from '../src/runtime/state-maintenance.js';
import type { CliError } from '../src/runtime/errors.js';
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-state-maintenance-')), stateHome = join(directory, 'state'), source = join(stateHome, 'state.sqlite3');
  const states: LocalState[] = [];
  const open = () => { const state = new LocalState(stateHome); states.push(state); return state; };
  t.after(() => { for (const state of states) state.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, stateHome, source, open };
}
function code(expected: string) { return (error: unknown) => { assert.equal((error as CliError).code, expected); return true; }; }
function toV4(f: ReturnType<typeof setup>) {
  f.open().close();
  const db = new Database(f.source);
  db.exec('DROP TABLE legacy_oa_execution; DROP TABLE expense_resource_claim; PRAGMA user_version = 4;'); db.close();
}

test('read-only inspection reports old and future schema without upgrading or creating missing state', t => {
  const f = setup(t); toV4(f);
  const original = readFileSync(f.source);
  assert.deepEqual(inspectLocalState(f.stateHome), { schemaVersion: 4, currentSchemaVersion: currentStateSchemaVersion, path: f.source, supported: true, upgradeRequired: true });
  assert.deepEqual(readFileSync(f.source), original);
  const db = new Database(f.source); db.pragma('user_version=99'); db.close();
  assert.equal(inspectLocalState(f.stateHome).supported, false); assert.equal(inspectLocalState(f.stateHome).schemaVersion, 99);
  const absent = join(f.directory, 'absent'); assert.throws(() => inspectLocalState(absent), code('STATE_UNAVAILABLE')); assert.equal(existsSync(absent), false);
});

test('native snapshot includes committed WAL data and hashes the exact private standalone artifact', async t => {
  const f = setup(t), state = f.open();
  const auth = state.claimAuth('fixture-scope', 1000); assert.ok(auth); state.publishAuth(auth, null);
  const prepared = state.prepareExecution({ scope: { profile: 'fixture', provider: 'oa', connection: 'oa', operatorId: '1001' },
    operation: 'oa.expense.draft', operationVersion: '1', inputHash: 'a'.repeat(64), idempotencyKey: 'maintenance-fixture' });
  assert.ok(statSync(f.source + '-wal').size > 0);
  const result = await backupLocalState(f.stateHome, join(f.directory, 'backup.sqlite3'));
  assert.equal(result.schemaVersion, currentStateSchemaVersion); assert.equal(result.bytes, statSync(result.path).size);
  assert.equal(result.sha256, createHash('sha256').update(readFileSync(result.path)).digest('hex')); assert.equal(statSync(result.path).mode & 0o077, 0);
  const copied = new Database(result.path, { readonly: true });
  assert.equal(copied.pragma('quick_check', { simple: true }), 'ok');
  assert.equal((copied.prepare('SELECT id FROM execution').get() as { id: string }).id, prepared.execution.executionId);
  assert.equal((copied.prepare('SELECT scope FROM auth_coordination').get() as { scope: string }).scope, 'fixture-scope'); copied.close();
  assert.ok(readdirSync(f.directory).every(name => !name.includes('.partial')));
});

test('backup refuses existing files, directories, broken symlinks and symlinked state', async t => {
  const f = setup(t); f.open().close(); const target = join(f.directory, 'backup.sqlite3');
  await backupLocalState(f.stateHome, target); const original = readFileSync(target);
  await assert.rejects(backupLocalState(f.stateHome, target), code('STATE_BACKUP_TARGET_EXISTS')); assert.deepEqual(readFileSync(target), original);
  const existingDirectory = join(f.directory, 'existing'); mkdirSync(existingDirectory);
  await assert.rejects(backupLocalState(f.stateHome, existingDirectory), code('STATE_BACKUP_TARGET_EXISTS'));
  const symlink = join(f.directory, 'symlink'); symlinkSync(join(f.directory, 'missing'), symlink);
  await assert.rejects(backupLocalState(f.stateHome, symlink), code('STATE_BACKUP_TARGET_EXISTS'));
  const alias = join(f.directory, 'alias'); symlinkSync(f.stateHome, alias);
  await assert.rejects(backupLocalState(alias, join(f.directory, 'alias-backup.sqlite3')), code('STATE_UNAVAILABLE'));
  assert.ok(readdirSync(f.directory).every(name => !name.includes('.partial')));
});

test('cancellation leaves neither final target nor a false complete partial snapshot', async t => {
  const f = setup(t); f.open().close();
  const db = new Database(f.source); db.exec('CREATE TABLE large_fixture(data BLOB); INSERT INTO large_fixture VALUES(zeroblob(8388608));'); db.close();
  const controller = new AbortController(), target = join(f.directory, 'canceled.sqlite3');
  const timer = setInterval(() => { if (readdirSync(f.directory).some(name => name.endsWith('.partial'))) controller.abort(); }, 1); t.after(() => clearInterval(timer));
  await assert.rejects(backupLocalState(f.stateHome, target, { signal: controller.signal }), code('CANCELLED'));
  assert.equal(existsSync(target), false); assert.ok(readdirSync(f.directory).every(name => !name.includes('.partial')));
  assert.equal(inspectLocalState(f.stateHome).schemaVersion, currentStateSchemaVersion);
});

test('migration commits a verified version4 backup before upgrading to current schema and preserves its execution history', async t => {
  const f = setup(t), current = f.open();
  const execution = current.prepareExecution({ scope: { profile: 'fixture', provider: 'oa', connection: 'oa' }, operation: 'oa.expense.draft', operationVersion: '1', inputHash: 'a'.repeat(64) });
  current.close(); const old = new Database(f.source); old.exec('DROP TABLE legacy_oa_execution; DROP TABLE expense_resource_claim; PRAGMA user_version = 4;'); old.close();
  const backupPath = join(f.directory, 'pre-upgrade.sqlite3'), result = await migrateLocalState(f.stateHome, backupPath);
  assert.equal(result.previousSchemaVersion, 4); assert.equal(result.schemaVersion, currentStateSchemaVersion); assert.equal(result.changed, true); assert.equal(result.backup.schemaVersion, 4);
  const before = new Database(backupPath, { readonly: true }); assert.equal(before.pragma('user_version', { simple: true }), 4);
  assert.equal((before.prepare('SELECT id FROM execution').get() as { id: string }).id, execution.execution.executionId); before.close();
  assert.equal(inspectLocalState(f.stateHome).schemaVersion, currentStateSchemaVersion);
  const after = new Database(f.source, { readonly: true }); assert.equal((after.prepare('SELECT id FROM execution').get() as { id: string }).id, execution.execution.executionId);
  assert.ok(after.prepare("SELECT name FROM sqlite_schema WHERE name='expense_resource_claim'").get()); after.close();
});

test('a failed/overwriting backup prevents migration, and a future schema is never downgraded', async t => {
  const f = setup(t); toV4(f); const target = join(f.directory, 'snapshot.sqlite3');
  await backupLocalState(f.stateHome, target);
  await assert.rejects(migrateLocalState(f.stateHome, target), code('STATE_BACKUP_TARGET_EXISTS')); assert.equal(inspectLocalState(f.stateHome).schemaVersion, 4);
  await assert.rejects(migrateLocalState(f.stateHome, join(f.directory, 'absent', 'backup.sqlite3')), code('STATE_BACKUP_FAILED')); assert.equal(inspectLocalState(f.stateHome).schemaVersion, 4);
  const db = new Database(f.source); db.pragma('user_version=99'); db.close();
  await assert.rejects(migrateLocalState(f.stateHome, join(f.directory, 'future.sqlite3')), code('STATE_SCHEMA_UNSUPPORTED')); assert.equal(existsSync(join(f.directory, 'future.sqlite3')), false);
});

test('maintenance public context works without config file, profile or credentials and retains explicit destinations', async t => {
  const f = setup(t); f.open().close();
  const context = { config: { env: { HUAQING_STATE_HOME: f.stateHome, HUAQING_CONFIG_HOME: f.directory } }, signal: new AbortController().signal };
  assert.equal((await runStateInspect(context)).schemaVersion, currentStateSchemaVersion);
  const first = await runStateBackup({ targetPath: join(f.directory, 'backup.sqlite3') }, context); assert.equal(first.schemaVersion, currentStateSchemaVersion);
  const migration = await runStateMigrate({ backupPath: join(f.directory, 'before.sqlite3') }, context); assert.equal(migration.changed, false);
  await assert.rejects(runStateBackup({ targetPath: join(f.directory, 'unused.sqlite3'), overwrite: true }, context), code('STATE_INPUT_INVALID'));
  assert.equal(existsSync(join(f.directory, 'config.json')), false);
});
