import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { readOaExecutionStatus } from '../src/providers/oa/execution-status.js';
import { OaResourceState } from '../src/providers/oa/resource-state.js';
import { loadOaProfile, OaBudget } from '../src/providers/oa/session.js';
import { describeLegacyOaBinding, importLegacyOaLedger } from '../src/runtime/import-legacy-oa-ledger.js';
import { backupLocalState, LocalState } from '../src/runtime/state.js';
import { deriveRecoveryBinding, deriveWriteScope, TrackedExecution } from '../src/runtime/write-execution.js';

const operation = 'oa.expense.invoice.save';
const requestId = '9080';
const operatorId = '9001';
const invoice = { kind: 'invoice', resourceKey: 'd'.repeat(64) } as const;
const inputHash = 'e'.repeat(64);
const oldIdentity = {
  profile: 'old', binding: 'a'.repeat(64), contextHash: 'b'.repeat(64), operatorId, applicationScope: 'c'.repeat(64),
};
const recoveryBinding = deriveRecoveryBinding(oldIdentity);
const sourceScope = deriveWriteScope(oldIdentity);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'oa-ledger-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourceDirectory = join(directory, 'source'), targetDirectory = join(directory, 'destination');
  const old = new OaResourceState(sourceDirectory);
  let acknowledgedId: string, preparedId: string, inFlightId: string;
  try {
    old.claimAuth('auth-record-from-old-application', 5000);
    const common = { scope: sourceScope, recoveryBinding, operationVersion: '1', inputHash };
    acknowledgedId = old.prepareExecution({ ...common, operation: 'oa.expense.amend', idempotencyKey: 'completed' }).execution.executionId;
    const acknowledged = old.claimExecution(sourceScope, acknowledgedId, inputHash, '1')!;
    old.startStep(acknowledged, 'save-amendment');
    old.finishStep(acknowledged, 'save-amendment', { status: 'succeeded', objectId: requestId });
    old.finishExecution(acknowledged, { status: 'succeeded', objectId: requestId });
    preparedId = old.prepareExecution({ ...common, operation: 'oa.workflow.draft.create', idempotencyKey: 'prepared' }).execution.executionId;
    inFlightId = old.prepareExecution({ ...common, operation, idempotencyKey: 'dispatched' }).execution.executionId;
    const inFlight = old.claimExecution(sourceScope, inFlightId, inputHash, '1')!;
    old.claimExpenseResources(oldIdentity.applicationScope, inFlightId, requestId, [invoice]);
    old.startStep(inFlight, 'invoice-upload');
    old.finishStepWithReceipts(inFlight, 'invoice-upload', ['image-1', 'image-2']);
    old.startStep(inFlight, 'invoice-save');
    old.prepareExecution({ ...common, scope: { ...sourceScope, operatorId: '9002' }, operation });
  } finally { old.close(); }
  const sourceDb = new Database(join(sourceDirectory, 'state.sqlite3'));
  try { sourceDb.exec('DROP TABLE legacy_oa_execution; PRAGMA user_version = 5;'); } finally { sourceDb.close(); }
  const snapshot = await backupLocalState(sourceDirectory, join(directory, 'snapshot.sqlite3'));
  const configPath = join(directory, 'service.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'destination', profiles: { destination: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa-test.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', operatorId, appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET' } },
  }), { mode: 0o600 });
  const context = { config: { configPath, env: { HUAQING_STATE_HOME: targetDirectory } }, signal: new AbortController().signal };
  const budget = new OaBudget(5000, context.signal);
  try {
    const profile = await loadOaProfile(context, budget);
    const identity = { profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash, operatorId,
      applicationScope: 'f'.repeat(64) };
    const manifest = { schemaVersion: 1, snapshotSha256: snapshot.sha256, mappings: [{ source: oldIdentity, target: identity }] };
    return { targetDirectory, context, snapshot, manifest, identity, acknowledgedId, preparedId, inFlightId };
  } finally { budget.dispose(); }
}

test('imports old receipts and claims into live OA recovery scope and blocks old dispatch', async t => {
  const f = await fixture(t);
  const result = await importLegacyOaLedger(f.snapshot.path, f.targetDirectory, f.manifest);
  assert.deepEqual(result, {
    executionsImported: 3, executionsAlreadyImported: 0, stepsImported: 5, claimsImported: 2,
    executionsOutsideMappings: 1, claimsOutsideMappings: 0,
  });
  const recovered = await readOaExecutionStatus({ operation, idempotencyKey: 'dispatched' }, f.context);
  assert.equal(recovered.executionId, f.inFlightId);
  assert.equal(recovered.status, 'uncertain');
  assert.deepEqual(recovered.steps.map(step => [step.stepId, step.status, step.objectId]), [
    ['invoice-upload', 'succeeded', null], ['invoice-upload.receipt.0', 'succeeded', 'image-1'],
    ['invoice-upload.receipt.1', 'succeeded', 'image-2'], ['invoice-save', 'uncertain', null],
  ]);
  const acknowledged = await readOaExecutionStatus({ executionId: f.acknowledgedId }, f.context);
  assert.equal(acknowledged.objectId, requestId);
  const ledger = new OaResourceState(f.targetDirectory);
  try {
    const destination = deriveWriteScope(f.identity);
    assert.equal(ledger.getAuth('auth-record-from-old-application'), undefined);
    assert.equal(ledger.getExecution(sourceScope, { executionId: f.inFlightId }), undefined);
    assert.equal(ledger.getExecution({ ...destination, operatorId: '9002' }, { executionId: f.inFlightId }), undefined);
    assert.equal(ledger.getExecution(destination, { executionId: f.preparedId })?.status, 'prepared');
    const replay = { operation: 'oa.workflow.draft.create', operationVersion: '1', inputHash, executionId: f.preparedId };
    await assert.rejects(TrackedExecution.apply(ledger, destination, replay, async () => assert.fail('migration dispatched a write')),
      { code: 'OA_LEGACY_EXECUTION_READ_ONLY' });
    assert.throws(() => ledger.prepareExecution({ ...replay, scope: destination, inputHash: '1'.repeat(64), idempotencyKey: 'prepared' }),
      { code: 'IDEMPOTENCY_CONFLICT' });
    assert.throws(() => ledger.assertInvoiceAdmissionAvailable(f.identity.applicationScope, requestId, invoice.resourceKey),
      { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  } finally { ledger.close(); }

  const sql = new Database(join(f.targetDirectory, 'state.sqlite3'));
  try { sql.prepare('DELETE FROM expense_resource_claim WHERE kind = ?').run('target'); } finally { sql.close(); }
  const repeated = await importLegacyOaLedger(f.snapshot.path, f.targetDirectory, f.manifest);
  assert.equal(repeated.executionsImported, 0);
  assert.equal(repeated.executionsAlreadyImported, 3);
  assert.equal(repeated.claimsImported, 0);
  const after = new Database(join(f.targetDirectory, 'state.sqlite3'), { readonly: true });
  try { assert.equal(after.prepare('SELECT count(*) FROM expense_resource_claim').pluck().get(), 1); }
  finally { after.close(); }
});

test('a conflicting invoice claim rolls back all writes and preserves current service state', async t => {
  const f = await fixture(t);
  const ledger = new OaResourceState(f.targetDirectory);
  try {
    const scope = deriveWriteScope(f.identity);
    const existing = ledger.prepareExecution({ scope, operation, operationVersion: '1', inputHash, idempotencyKey: 'current' }).execution.executionId;
    ledger.claimExecution(scope, existing, inputHash, '1');
    ledger.claimExpenseResources(f.identity.applicationScope, existing, requestId, [invoice]);
    await assert.rejects(importLegacyOaLedger(f.snapshot.path, f.targetDirectory, f.manifest), { code: 'OA_LEGACY_LEDGER_CONFLICT' });
    for (const executionId of [f.acknowledgedId, f.preparedId, f.inFlightId]) assert.equal(ledger.getExecution(scope, { executionId }), undefined);
    assert.throws(() => ledger.assertInvoiceAdmissionAvailable(f.identity.applicationScope, requestId, invoice.resourceKey),
      { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  } finally { ledger.close(); }
});

test('checks the archive digest and refuses to reassign a write to another OA operator', async t => {
  const f = await fixture(t);
  await assert.rejects(importLegacyOaLedger(f.snapshot.path, f.targetDirectory,
    { ...f.manifest, snapshotSha256: '0'.repeat(64) }), { code: 'OA_LEGACY_LEDGER_DIGEST_MISMATCH' });
  await assert.rejects(importLegacyOaLedger(f.snapshot.path, f.targetDirectory,
    { ...f.manifest, mappings: [{ source: oldIdentity, target: { ...f.identity, operatorId: '9002' } }] }),
  { code: 'OA_LEGACY_LEDGER_MANIFEST_INVALID' });
  assert.throws(() => new LocalState(f.targetDirectory, { readOnly: true }), { code: 'STATE_UNAVAILABLE' });
});

test('describes the actual config-path binding from a private v5 archive without resolving secrets', async t => {
  const f = await fixture(t);
  const configPath = f.context.config.configPath;
  const ledger = new LocalState(f.targetDirectory);
  try {
    const lease = ledger.claimAuth(f.identity.applicationScope, 5000)!;
    assert.equal(ledger.markAuthDispatch(lease, f.identity.binding), true);
    assert.equal(ledger.releaseAuth(lease), true);
  } finally { ledger.close(); }
  const db = new Database(join(f.targetDirectory, 'state.sqlite3'));
  try { db.exec('DROP TABLE legacy_oa_execution; PRAGMA user_version = 5;'); }
  finally { db.close(); }
  const backup = await backupLocalState(f.targetDirectory, join(f.targetDirectory, 'binding.sqlite3'));
  assert.deepEqual(await describeLegacyOaBinding(configPath, 'destination', backup.path), f.identity);
  await assert.rejects(describeLegacyOaBinding(configPath, 'destination', f.snapshot.path), { code: 'OA_LEGACY_LEDGER_BINDING_NOT_FOUND' });
});
