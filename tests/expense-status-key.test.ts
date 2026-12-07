import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expenseStatus } from '../src/compat/oa-expense/expense.js';
import { expenseWriteOperations, validateExpenseStatusLocator, statusInputSchema } from '../src/compat/oa-expense/expense-status-input.js';
import { loadOaProfile, OaBudget } from '../src/providers/oa/session.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import type { CliError } from '../src/runtime/errors.js';
import { LocalState } from '../src/runtime/state.js';
import { deriveRecoveryBinding, deriveWriteScope, executionSummarySchema } from '../src/runtime/write-execution.js';

const privateKey = 'SYNTHETIC_STATUS_KEY_PRIVATE_CANARY';
function code(expected: string) { return (error: unknown) => { assert.equal((error as CliError).code, expected); assert.ok(!JSON.stringify(error).includes(privateKey)); assert.ok(!(error as Error).message.includes(privateKey)); return true; }; }
const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-status-key-')), stateHome = join(directory, 'state'), configPath = join(directory, 'config.json');
  const config = { schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'synthetic-oa' } }, other: { connections: { oa: 'synthetic-oa' } } }, connections: {
    'synthetic-oa': { provider: 'oa', environment: 'test', baseUrl: 'https://status.invalid/papi/openapi', corpId: 'synthetic-corp', tenantKey: 'synthetic-tenant',
      appKeyRef: 'env:UNSET_STATUS_KEY', appSecretRef: 'env:UNSET_STATUS_SECRET', operatorId: '1001' },
  } };
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: stateHome, HUAQING_CREDENTIAL_STORE: 'invalid-must-not-open' } }, signal: new AbortController().signal };
  const budget = new OaBudget(3000);
  const profile = await loadOaProfile(context, budget); budget.dispose();
  const recoveryContext = { profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash, operatorId: '1001' };
  const recoveryBinding = deriveRecoveryBinding(recoveryContext);
  const state = new LocalState(stateHome);
  function record(operation: typeof expenseWriteOperations[number], key: string, applicationScope = 'a'.repeat(64), options: { uncertain?: boolean; binding?: string } = {}) {
    const scope = deriveWriteScope({ ...recoveryContext, applicationScope });
    const result = state.prepareExecution({ scope, operation, operationVersion: 'synthetic-v1', inputHash: 'b'.repeat(64),
      recoveryBinding: options.binding ?? recoveryBinding, idempotencyKey: key }).execution;
    if (options.uncertain) {
      const claim = state.claimExecution(scope, result.executionId, result.inputHash, result.operationVersion); assert.ok(claim);
      state.startStep(claim, 'synthetic-save'); state.finishStep(claim, 'synthetic-save', { status: 'uncertain', errorCode: 'OA_HTTP_ERROR' });
      state.finishExecution(claim, { status: 'uncertain', errorCode: 'OA_HTTP_ERROR', objectId: '9007199254740993125' });
    }
    return result;
  }
  t.after(async () => { state.close(); await rm(directory, { recursive: true, force: true }); });
  let http = 0;
  t.mock.method(globalThis, 'fetch', async () => { http++; assert.fail('Status must not access HTTP'); });
  return { directory, stateHome, configPath, config, context, recoveryBinding, state, record, http: () => http };
}

test('status input reuses the summary ID definition and accepts exactly ID or supported operation/key', () => {
  assert.deepEqual(statusInputSchema.oneOf[0]!.properties.executionId, executionSummarySchema.properties!.executionId);
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.deepEqual(validateExpenseStatusLocator(id), { executionId: id });
  for (const operation of expenseWriteOperations) assert.deepEqual(validateExpenseStatusLocator({ operation, idempotencyKey: privateKey }), { operation, idempotencyKey: privateKey });
  for (const input of [{}, { executionId: id, operation: 'oa.expense.amend', idempotencyKey: privateKey }, { operation: 'oa.expense.amend' },
    { operation: 'not.allowed', idempotencyKey: privateKey }, { executionId: id + '\n' }, { operation: 'oa.expense.amend', idempotencyKey: '' },
    { operation: 'oa.expense.amend', idempotencyKey: privateKey + '\n' }, { operation: 'oa.expense.amend', idempotencyKey: '汉'.repeat(100) },
    { operation: 'oa.expense.amend', idempotencyKey: privateKey, input: {} }]) {
    assert.throws(() => validateExpenseStatusLocator(input), code('EXECUTION_STATUS_INPUT_INVALID'));
  }
});

test('key-only status works for all six writes after logout with no input, secrets, HTTP or local mutation', async t => {
  const f = await setup(t), records = expenseWriteOperations.map(operation => ({ operation, key: `${privateKey}-${operation}`, record: f.record(operation, `${privateKey}-${operation}`, 'a'.repeat(64), { uncertain: true }) }));
  f.state.close();
  const before = sha(await readFile(join(f.stateHome, 'state.sqlite3')));
  t.mock.method(LocalState.prototype, 'claimExecution', () => assert.fail('Status must not claim an execution'));
  for (const item of records) {
    const byKey = await expenseStatus({ operation: item.operation, idempotencyKey: item.key }, f.context);
    const byId = await expenseStatus(item.record.executionId, f.context);
    const byObjectId = await expenseStatus({ executionId: item.record.executionId }, f.context);
    assert.deepEqual(byKey, byId); assert.deepEqual(byKey, byObjectId);
    assert.equal(byKey.status, 'uncertain'); assert.equal(byKey.failureCode, 'OA_HTTP_ERROR'); assert.equal(byKey.steps.length, 1);
    assert.ok(!JSON.stringify(byKey).includes(privateKey)); assert.equal(Object.hasOwn(byKey, 'idempotencyKey'), false);
  }
  assert.equal(f.http(), 0); assert.equal(sha(await readFile(join(f.stateHome, 'state.sqlite3'))), before);
});

test('cross-application historical reuse of one key is ambiguous and never selects the newest record', async t => {
  const f = await setup(t), operation = 'oa.expense.amend';
  const first = f.record(operation, privateKey, 'a'.repeat(64));
  f.record(operation, privateKey, 'b'.repeat(64)); f.record(operation, privateKey, 'c'.repeat(64));
  await assert.rejects(expenseStatus({ operation, idempotencyKey: privateKey }, f.context), code('EXECUTION_RECOVERY_AMBIGUOUS'));
  assert.equal((await expenseStatus(first.executionId, f.context)).executionId, first.executionId);
  assert.equal(f.http(), 0);
});

test('key matching is exact and parameterized, and operation/binding candidates cannot leak across contexts', async t => {
  const f = await setup(t), key = "synthetic' OR 1=1 --", operation = 'oa.expense.amend';
  const target = f.record(operation, key);
  f.record('oa.expense.complete', key);
  f.record(operation, key, 'b'.repeat(64), { binding: 'f'.repeat(64) });
  assert.equal((await expenseStatus({ operation, idempotencyKey: key }, f.context)).executionId, target.executionId);
  await assert.rejects(expenseStatus({ operation, idempotencyKey: key + 'x' }, f.context), code('EXECUTION_NOT_FOUND'));
  await assert.rejects(expenseStatus({ operation, idempotencyKey: key }, { ...f.context, profile: 'other' }), code('EXECUTION_NOT_FOUND'));
  f.config.connections['synthetic-oa'].operatorId = '1002'; await writeFile(f.configPath, JSON.stringify(f.config), { mode: 0o600 });
  await assert.rejects(expenseStatus({ operation, idempotencyKey: key }, f.context), code('EXECUTION_NOT_FOUND'));
  assert.equal(f.http(), 0);
});

test('old-schema key recovery refuses upgrade and a missing state remains absent', async t => {
  const f = await setup(t), operation = 'oa.expense.amend'; f.record(operation, privateKey); f.state.close();
  const db = new Database(join(f.stateHome, 'state.sqlite3')); db.exec('DROP TABLE expense_resource_claim; PRAGMA user_version = 4;'); db.close();
  const before = sha(await readFile(join(f.stateHome, 'state.sqlite3')));
  await assert.rejects(expenseStatus({ operation, idempotencyKey: privateKey }, f.context), code('STATE_SCHEMA_UPGRADE_REQUIRED'));
  assert.equal(sha(await readFile(join(f.stateHome, 'state.sqlite3'))), before);
  const missingState = join(f.directory, 'missing-state');
  await assert.rejects(expenseStatus({ operation, idempotencyKey: privateKey }, { ...f.context, config: { ...f.context.config, env: { HUAQING_STATE_HOME: missingState } } }), code('EXECUTION_NOT_FOUND'));
  await assert.rejects(readFile(join(missingState, 'state.sqlite3')), { code: 'ENOENT' }); assert.equal(f.http(), 0);
});

test('public execute accepts a business key or consumes the explicit CLI lookup option without enabling writes', async t => {
  const f = await setup(t), operation = 'oa.expense.amend', row = f.record(operation, privateKey);
  const byInput = await execute('operations.status', { operation, idempotencyKey: privateKey }, f.context);
  const byOption = await execute('operations.status', { operation }, { ...f.context, execution: { idempotencyKey: privateKey } });
  assert.deepEqual(byInput, byOption); assert.equal((byInput as { executionId: string }).executionId, row.executionId);
  await assert.rejects(execute('operations.status', { operation, idempotencyKey: privateKey }, { ...f.context, execution: { idempotencyKey: privateKey } }), code('INPUT_CONFLICT'));
  for (const execution of [{ confirm: true }, { confirm: false }, { dryRun: true }, { dryRun: false }]) {
    await assert.rejects(execute('operations.status', { operation, idempotencyKey: privateKey }, { ...f.context, execution }), code('INVALID_EXECUTION_OPTIONS'));
  }
  assert.equal(f.http(), 0);
});

test('actual CLI locates by operation and global idempotency key, retains the positional ID and rejects ambiguity without echoing keys', async t => {
  const f = await setup(t), operation = 'oa.expense.amend', row = f.record(operation, privateKey, 'a'.repeat(64), { uncertain: true });
  const guard = join(f.directory, 'offline-network-guard.mjs');
  await writeFile(guard, "let attempted=false;globalThis.fetch=async()=>{attempted=true;throw Error('Network forbidden');};process.on('exit',()=>{if(attempted)process.exitCode=99;});\n", { mode: 0o600 });
  const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  function cli(args: string[], expectedExit = 0) {
    const result = spawnSync(process.execPath, ['--import', fileURLToPath(import.meta.resolve('tsx')), '--import', guard, entry,
      '--config', f.configPath, ...args, '--format', 'json', '--non-interactive'], { cwd: f.directory, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, HOME: f.directory, USERPROFILE: f.directory,
        HUAQING_STATE_HOME: f.stateHome, HUAQING_CREDENTIAL_STORE: 'invalid-must-not-open' } });
    assert.equal(result.error, undefined); assert.equal(result.status, expectedExit, result.stdout + result.stderr); assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes(privateKey)); return JSON.parse(result.stdout);
  }
  const keyArgs = ['operations', 'status', '--operation', operation, '--idempotency-key', privateKey];
  const byKey = cli(keyArgs), byId = cli(['operations', 'status', row.executionId]);
  assert.equal(byKey.ok, true); assert.equal(byKey.data.executionId, row.executionId); assert.deepEqual(byKey.data, byId.data);
  const api = cli(['api', 'call', 'operations.status', '--json', JSON.stringify({ operation, idempotencyKey: privateKey })]); assert.deepEqual(api.data, byId.data);
  f.record(operation, privateKey, 'b'.repeat(64));
  const ambiguous = cli(keyArgs, 6); assert.equal(ambiguous.error.code, 'EXECUTION_RECOVERY_AMBIGUOUS');
  assert.equal(cli(['operations', 'status', row.executionId]).data.executionId, row.executionId);
});
