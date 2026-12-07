import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Ajv } from 'ajv';
import { failureEnvelope, envelopeSchema } from '../src/runtime/envelope.js';
import { CliError } from '../src/runtime/errors.js';
import { LocalState } from '../src/runtime/state.js';
import { deriveWriteScope, deriveRecoveryBinding, hashWriteInput, RecoveryError, TrackedExecution,
  executionSummarySchema, type PublicExecutionSummary } from '../src/runtime/write-execution.js';

const scopeInput = { profile: 'test', binding: 'a'.repeat(64), contextHash: 'b'.repeat(64),
  applicationScope: 'c'.repeat(64), operatorId: '9007199254740993123' };
const scope = deriveWriteScope(scopeInput);
const spec = { operation: 'oa.expense.draft', operationVersion: '1', inputHash: hashWriteInput({
  draftSchema: 1, templateFingerprint: 'd'.repeat(64), input: { purpose: 'Synthetic incomplete draft' },
  attachments: [{ sha256: 'e'.repeat(64), bytes: 42 }],
}), idempotencyKey: 'synthetic-draft' };
function setup(t: TestContext, now?: () => number) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-write-execution-'));
  const states: LocalState[] = [];
  t.after(() => {
    states.forEach(state => state.close());
    rmSync(directory, { recursive: true, force: true });
  });
  const open = () => { const state = new LocalState(directory, now ? { now } : {}); states.push(state); return state; };
  return { open };
}
function prepare(state: LocalState) {
  const execution = TrackedExecution.prepare(state, scope, spec).execution;
  return { executionId: execution.executionId, operation: spec.operation, inputHash: spec.inputHash, operationVersion: spec.operationVersion };
}
function assertRecovery(error: unknown): asserts error is RecoveryError {
  assert.ok(error instanceof RecoveryError);
  assert.equal(error.exitCode, 11);
  assert.equal(error.retryable, false);
}
function recovery(error: unknown): error is RecoveryError {
  assertRecovery(error);
  return true;
}

test('write scope binds the exact configuration, application and actor; canonical input rejects lossy values', () => {
  assert.ok(Object.isFrozen(scope));
  assert.match(scope.connection, /^[a-f0-9]{64}$/);
  for (const field of ['binding', 'contextHash', 'applicationScope', 'operatorId'] as const) {
    const changed = { ...scopeInput, [field]: field === 'operatorId' ? '42' : 'f'.repeat(64) };
    assert.notEqual(deriveWriteScope(changed).connection, scope.connection);
  }
  assert.notEqual(deriveWriteScope({ ...scopeInput, profile: 'other' }).profile, scope.profile);
  assert.equal(hashWriteInput({ z: [1, '2'], a: { y: true, x: null } }), hashWriteInput({ a: { x: null, y: true }, z: [1, '2'] }));
  assert.notEqual(hashWriteInput([1, 2]), hashWriteInput([2, 1]));
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const sparse = new Array(1);
  for (const value of [undefined, { undefined }, NaN, Infinity, 9007199254740992, 1n, new Date(), cycle, sparse]) {
    assert.throws(() => hashWriteInput(value), { code: 'WRITE_EXECUTION_INVALID' });
  }
  const accessor = { get secret() { throw new Error('MUST_NOT_EXECUTE'); } };
  assert.throws(() => hashWriteInput(accessor), { code: 'WRITE_EXECUTION_INVALID' });
});

test('logout retains exact-context recovery summaries without enabling another application to apply', async (t) => {
  const state = setup(t).open();
  const lease = state.claimAuth(scopeInput.applicationScope, 1000)!;
  assert.equal(state.markAuthDispatch(lease, scopeInput.binding), true);
  assert.equal(state.publishSession(lease, { secretRef: randomUUID(), accessExpiresAt: Date.now() + 60000,
    storeId: 'encrypted-file-1' }, scopeInput.binding), true);
  const recoveryBinding = deriveRecoveryBinding(scopeInput);
  const prepared = TrackedExecution.prepare(state, scope, { ...spec, recoveryBinding }).execution;
  const input = { executionId: prepared.executionId, operation: spec.operation, inputHash: spec.inputHash, operationVersion: spec.operationVersion };
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('create-draft', async () => '9007199254740993132', { primary: true });
    throw new CliError('OA_HTTP_ERROR', 'Synthetic readback unavailable.', { exitCode: 5 });
  }), recovery);
  const before = TrackedExecution.status(state, scope, input);
  assert.equal(before?.status, 'uncertain');
  const logout = state.claimAuth(scopeInput.applicationScope, 1000)!;
  assert.equal(state.logoutAuth(logout, scopeInput.binding)?.detached, true);
  assert.equal(state.getAuthBinding(scopeInput.binding), undefined);
  assert.deepEqual(TrackedExecution.statusForRecovery(state, recoveryBinding, input.executionId), before);
  for (const field of ['profile', 'binding', 'contextHash', 'operatorId'] as const) {
    const changed = { ...scopeInput, [field]: field === 'profile' ? 'other' : field === 'operatorId' ? '42' : 'f'.repeat(64) };
    assert.equal(TrackedExecution.statusForRecovery(state, deriveRecoveryBinding(changed), input.executionId), undefined);
  }
  const otherApplication = { ...scopeInput, applicationScope: 'f'.repeat(64) };
  assert.equal(deriveRecoveryBinding(otherApplication), recoveryBinding);
  assert.notDeepEqual(deriveWriteScope(otherApplication), scope);
  let calls = 0;
  await assert.rejects(TrackedExecution.apply(state, deriveWriteScope(otherApplication), input, async () => { calls++; return 'unused'; }), { code: 'EXECUTION_NOT_FOUND' });
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { calls++; return 'unused'; }), recovery);
  assert.equal(calls, 0);
  assert.equal(TrackedExecution.statusForRecovery(state, recoveryBinding, randomUUID()), undefined);
  assert.throws(() => TrackedExecution.statusForRecovery(state, recoveryBinding, input.executionId + '%'), { code: 'WRITE_EXECUTION_INVALID' });
});

test('prepare deduplicates only identical scoped input and status never claims', (t) => {
  const { open } = setup(t);
  const state = open();
  const first = TrackedExecution.prepare(state, scope, spec);
  const duplicate = TrackedExecution.prepare(open(), scope, spec);
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.deepEqual(duplicate.execution, first.execution);
  assert.equal(first.execution.status, 'prepared');
  assert.equal(first.execution.operationVersion, '1');
  assert.ok(first.execution.expiresAt > Date.now());
  assert.throws(() => TrackedExecution.prepare(state, scope, { ...spec, inputHash: 'f'.repeat(64) }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => TrackedExecution.prepare(state, scope, { ...spec, operationVersion: '2' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(TrackedExecution.status(state, scope, { operation: spec.operation, idempotencyKey: spec.idempotencyKey }), first.execution);
  assert.equal(TrackedExecution.status(state, { ...scope, connection: 'f'.repeat(64) }, { executionId: first.execution.executionId }), undefined);
  assert.equal(state.getExecution(scope, { executionId: first.execution.executionId })?.status, 'prepared');
});

test('two connections cannot dispatch twice; every action observes its durable step and succeeded replay is cached', async (t) => {
  const { open } = setup(t);
  const state = open();
  const other = open();
  const input = prepare(state);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const first = TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('upload:01', async () => {
      calls++;
      const record = other.getExecution(scope, input);
      assert.equal(record?.status, 'dispatching');
      assert.equal(record?.steps[0]?.status, 'dispatching');
      await gate;
      return 'attachment-file:01';
    });
    return tracker.step('create', async () => { calls++; return '9007199254740993124'; }, { primary: true });
  });
  await assert.rejects(TrackedExecution.apply(other, scope, input, async () => { calls++; return 'unexpected'; }), recovery);
  assert.equal(TrackedExecution.status(other, scope, input)?.status, 'uncertain');
  assert.equal(state.getExecution(scope, input)?.status, 'dispatching');
  release();
  const result = await first;
  assert.equal(calls, 2);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.objectId, '9007199254740993124');
  assert.ok(result.steps.every(step => step.status === 'succeeded'));
  assert.deepEqual(await TrackedExecution.apply(other, scope, input, async () => { calls++; return 'unexpected'; }), result);
  assert.equal(calls, 2);
  await assert.rejects(TrackedExecution.apply(other, scope, { ...input, inputHash: 'f'.repeat(64) }, async () => 'unused'), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(TrackedExecution.apply(other, scope, { ...input, operation: 'oa.other.draft' }, async () => 'unused'), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('an expired preparation or pre-dispatch cancellation makes zero actions', async (t) => {
  let now = 100;
  const state = setup(t, () => now).open();
  const input = prepare(state);
  let calls = 0;
  now = TrackedExecution.status(state, scope, input)!.expiresAt;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { calls++; return 'unexpected'; }), { code: 'EXECUTION_EXPIRED' });
  assert.equal(calls, 0);
  const next = TrackedExecution.prepare(state, scope, { ...spec, idempotencyKey: 'other' }).execution;
  await assert.rejects(TrackedExecution.apply(state, scope, { ...input, executionId: next.executionId, signal: AbortSignal.abort() }, async () => {
    calls++; return 'unexpected';
  }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(calls, 0);
  assert.equal(TrackedExecution.status(state, scope, { executionId: next.executionId })?.status, 'prepared');
});

test('a local failure before any action remains a normal error and cannot replay', async (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  const failure = new CliError('INPUT_CHANGED', 'The prepared attachment changed.', { exitCode: 2 });
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { throw failure; }), error => error === failure);
  assert.equal(TrackedExecution.status(state, scope, input)?.status, 'failed');
  let calls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { calls++; return 'unused'; }), { code: 'EXECUTION_ALREADY_FAILED', exitCode: 6 });
  assert.equal(calls, 0);
});

test('successful uploads survive create response loss; errors and details never enter recovery data', async (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  let calls = 0;
  let observed: RecoveryError | undefined;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('upload:01', async () => { calls++; return 'attachment-01'; });
    return tracker.step('create', async () => { calls++; throw new CliError('CANARY_SECRET', 'CANARY_SECRET', { details: { body: 'CANARY_SECRET' } }); });
  }), error => { assertRecovery(error); observed = error; return true; });
  assert.equal(calls, 2);
  assert.equal(observed?.summary.objectId, null);
  assert.deepEqual(observed?.summary.steps, [
    { stepId: 'upload:01', status: 'succeeded', objectId: 'attachment-01', errorCode: null },
    { stepId: 'create', status: 'uncertain', objectId: null, errorCode: 'WRITE_EXECUTION_UNCERTAIN' },
  ]);
  assert.equal(JSON.stringify(failureEnvelope(spec.operation, observed, 'synthetic')).includes('CANARY_SECRET'), false);
  assert.deepEqual(TrackedExecution.status(state, scope, input), observed?.summary);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { calls++; return 'unexpected'; }), recovery);
  assert.equal(calls, 2);
});

test('cancellation after a successful upload stops later writes and preserves known steps', async (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, { ...input, signal: controller.signal }, async tracker => {
    await tracker.step('upload', async () => { calls++; controller.abort(); return 'attachment-01'; });
    return tracker.step('create', async () => { calls++; return 'unexpected'; });
  }), error => {
    assertRecovery(error);
    assert.equal(error.summary.steps[0]?.status, 'succeeded');
    assert.equal(error.summary.steps[0]?.objectId, 'attachment-01');
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(TrackedExecution.status(state, scope, input)?.status, 'uncertain');
});

test('the primary draft ID remains available if a later readback fails', async (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('create', async () => '9007199254740993124', { primary: true });
    tracker.assertActive();
    throw new CliError('OA_HTTP_ERROR', 'Synthetic readback failed.', { exitCode: 5 });
  }), error => {
    assertRecovery(error);
    assert.equal(error.summary.objectId, '9007199254740993124');
    assert.equal(error.summary.steps[0]?.status, 'succeeded');
    return true;
  });
  assert.equal(TrackedExecution.status(state, scope, input)?.objectId, '9007199254740993124');
});

test('a failed start-step persistence never invokes its remote action', async (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  state.startStep = () => { throw new CliError('STATE_UNAVAILABLE', 'Synthetic unavailable state.', { exitCode: 70 }); };
  let calls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => tracker.step('upload', async () => {
    calls++; return 'unused';
  })), { code: 'STATE_UNAVAILABLE', exitCode: 70 });
  assert.equal(calls, 0);
});

for (const failAfterCommit of [false, true]) {
  test(`step persistence failure after remote success preserves its ID (committed=${failAfterCommit})`, async (t) => {
    const state = setup(t).open();
    const input = prepare(state);
    const finish = state.finishStep.bind(state);
    state.finishStep = (...args) => {
      if (failAfterCommit) finish(...args);
      throw new CliError('STATE_UNAVAILABLE', 'CANARY_PERSISTENCE_DETAIL', { exitCode: 70 });
    };
    let calls = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.step('create', async () => { calls++; return '9007199254740993124'; }, { primary: true });
      calls++; return 'unexpected';
    }), error => {
      assertRecovery(error);
      assert.equal(error.summary.objectId, '9007199254740993124');
      assert.equal(error.summary.steps[0]?.objectId, '9007199254740993124');
      assert.equal(JSON.stringify(failureEnvelope(spec.operation, error, 'synthetic')).includes('CANARY'), false);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(TrackedExecution.status(state, scope, input)?.status, 'uncertain');
  });
}

test('final state commit failure never discards a known primary object or permits replay', async (t) => {
  const { open } = setup(t);
  const state = open();
  const input = prepare(state);
  state.finishExecution = () => { throw new CliError('STATE_UNAVAILABLE', 'Synthetic unavailable state.', { exitCode: 70 }); };
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => tracker.step('create', async () => 'draft-01', { primary: true })), error => {
    assertRecovery(error);
    assert.equal(error.summary.objectId, 'draft-01');
    assert.equal(error.summary.steps[0]?.objectId, 'draft-01');
    return true;
  });
  assert.equal(open().getExecution(scope, input)?.status, 'dispatching');
  assert.equal(TrackedExecution.status(open(), scope, input)?.status, 'uncertain');
  await assert.rejects(TrackedExecution.apply(open(), scope, input, async () => 'must-not-run'), recovery);
});

test('only a typed, valid, operation-bound recovery projection enters the failure envelope', (t) => {
  const state = setup(t).open();
  const input = prepare(state);
  const prepared = TrackedExecution.status(state, scope, input)!;
  const error = new RecoveryError(prepared);
  const emitted = failureEnvelope(spec.operation, error, 'synthetic');
  assert.equal(emitted.exitCode, 11);
  assert.equal(emitted.envelope.meta.status, 'uncertain');
  assert.equal(emitted.envelope.data?.executionId, input.executionId);
  assert.ok(Object.isFrozen(error.summary));
  assert.ok(Object.isFrozen(error.summary.steps));
  const ajv = new Ajv({ strict: true });
  assert.equal(ajv.compile(executionSummarySchema)(prepared), true);
  const validate = ajv.compile(envelopeSchema(spec.operation, { type: 'null' }));
  assert.equal(validate(emitted.envelope), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...emitted.envelope, data: { ...error.summary, rawBody: 'CANARY' } }), false);
  assert.equal(validate({ ...emitted.envelope, meta: { ...emitted.envelope.meta, status: 'failed' } }), false);
  assert.equal(validate({ ...emitted.envelope, data: { ...error.summary, operation: 'oa.other.draft' } }), false);
  for (const operation of ['operations.apply', 'operations.prepare', 'operations.reconcile']) {
    const wrapper = failureEnvelope(operation, error, 'synthetic').envelope;
    assert.equal(wrapper.data?.executionId, input.executionId);
    assert.equal(wrapper.data?.operation, spec.operation);
    const validateWrapper = ajv.compile(envelopeSchema(operation, { type: 'null' }));
    assert.equal(validateWrapper(wrapper), true, JSON.stringify(validateWrapper.errors));
  }
  assert.equal(failureEnvelope('other.operation', error, 'synthetic').envelope.data, null);
  const details = { ...error.summary, token: 'CANARY' };
  assert.equal(failureEnvelope(spec.operation, new CliError('UNCERTAIN', 'Synthetic uncertain.', { exitCode: 11, details }), 'synthetic').envelope.data, null);
  assert.equal(failureEnvelope(spec.operation, { ...error, summary: details }, 'synthetic').envelope.data, null);
  assert.throws(() => new RecoveryError({ ...prepared, objectId: '/private/secret' }), { code: 'WRITE_EXECUTION_INVALID' });
  assert.throws(() => new RecoveryError({ ...prepared, objectId: 'draft-01\n' }), { code: 'WRITE_EXECUTION_INVALID' });
  assert.equal(validate({ ...emitted.envelope, data: { ...error.summary, objectId: 'draft-01\n' } }), false);
  Object.defineProperty(error, 'summary', { value: details });
  assert.equal(failureEnvelope(spec.operation, error, 'synthetic').envelope.data, null);
  const badSummary = { ...prepared, steps: [{ stepId: 'upload', status: 'uncertain', objectId: null, errorCode: 'CANARY\nSECRET' }] };
  assert.throws(() => new RecoveryError(badSummary as PublicExecutionSummary), { code: 'WRITE_EXECUTION_INVALID' });
});

test('receipt steps persist the whole acknowledged set before a caller rejects an ambiguous business result', async t => {
  const { open } = setup(t);
  const state = open(), observer = open(), input = prepare(state);
  const ids = ['9007199254740993124', '9007199254740993125'];
  let actions = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    const received = await tracker.stepReceipts('save-invoice', async () => {
      actions++;
      assert.deepEqual(observer.getExecution(scope, input)?.steps.map(step => [step.stepId, step.status]), [['save-invoice', 'dispatching']]);
      return ids;
    }, { primary: true });
    assert.deepEqual(received, ids); assert.ok(Object.isFrozen(received));
    assert.deepEqual(observer.getExecution(scope, input)?.steps.map(step => [step.stepId, step.status, step.objectId]), [
      ['save-invoice', 'succeeded', null], ['save-invoice.receipt.0', 'succeeded', ids[0]], ['save-invoice.receipt.1', 'succeeded', ids[1]],
    ]);
    throw new CliError('INVOICE_AMBIGUOUS', 'A single invoice result was required.', { exitCode: 6 });
  }), error => {
    assertRecovery(error); assert.equal(error.summary.objectId, null);
    assert.deepEqual(error.summary.steps.slice(1).map(step => step.objectId), ids);
    assert.ok(error.summary.steps.every(step => step.status === 'succeeded'));
    return true;
  });
  assert.equal(actions, 1);
  assert.deepEqual(TrackedExecution.status(state, scope, input)?.steps.slice(1).map(step => step.objectId), ids);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { actions++; return 'unexpected'; }), recovery);
  assert.equal(actions, 1);
});

test('only one receipt becomes a primary ID and the successful result remains cached', async t => {
  const state = setup(t).open(), input = prepare(state);
  let actions = 0;
  const result = await TrackedExecution.apply(state, scope, input, async tracker => {
    const ids = await tracker.stepReceipts('save-invoice', async () => { actions++; return ['9007199254740993124']; }, { primary: true });
    return ids[0]!;
  });
  assert.equal(result.objectId, '9007199254740993124');
  assert.deepEqual(result.steps.map(step => [step.stepId, step.status, step.objectId]), [
    ['save-invoice', 'succeeded', '9007199254740993124'], ['save-invoice.receipt.0', 'succeeded', '9007199254740993124'],
  ]);
  assert.deepEqual(await TrackedExecution.apply(state, scope, input, async () => { actions++; return 'unexpected'; }), result);
  assert.equal(actions, 1);
});

test('zero receipts preserve the completed response without inventing an invoice ID', async t => {
  const state = setup(t).open(), input = prepare(state);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    assert.deepEqual(await tracker.stepReceipts('save-invoice', async () => [], { primary: true }), []);
    throw new CliError('OA_INVOICE_REJECTED', 'Synthetic invoice rejection.', { exitCode: 6 });
  }), error => {
    assertRecovery(error); assert.equal(error.summary.objectId, null);
    assert.deepEqual(error.summary.steps, [{ stepId: 'save-invoice', status: 'succeeded', objectId: null, errorCode: null }]);
    return true;
  });
});

test('receipt response validation rejects duplicate, unsafe or oversized IDs without leaking them into recovery data', async t => {
  const bad: unknown[] = [null, {}, ['same', 'same'], ['/private/secret'], ['id\nsecret'], [1], new Array(1),
    Array.from({ length: 3 }, (_, index) => `id-${index}`)];
  for (const [index, value] of bad.entries()) {
    const state = setup(t).open(), input = prepare(state);
    let actions = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.stepReceipts('save', async () => { actions++; return value as readonly string[]; }, { maxReceipts: 2 });
      return 'unexpected';
    }), error => {
      assertRecovery(error); assert.equal(error.summary.objectId, null);
      assert.deepEqual(error.summary.steps, [{ stepId: 'save', status: 'uncertain', objectId: null, errorCode: 'WRITE_EXECUTION_UNCERTAIN' }], `case ${index}`);
      return true;
    });
    assert.equal(actions, 1);
  }
});

test('receipt limits and reserved child names are checked before dispatch', async t => {
  for (const maximum of [0, 101, 1.5, NaN]) {
    const state = setup(t).open(), input = prepare(state);
    let actions = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.stepReceipts('save', async () => { actions++; return []; }, { maxReceipts: maximum });
      return 'unexpected';
    }), { code: 'WRITE_EXECUTION_INVALID', exitCode: 2 });
    assert.equal(actions, 0); assert.deepEqual(TrackedExecution.status(state, scope, input)?.steps, []);
  }
  for (const conflict of ['capacity', 'child-name', 'long-parent'] as const) {
    const state = setup(t).open(), input = prepare(state);
    let receiptActions = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      if (conflict === 'capacity') for (let index = 0; index < 156; index++) await tracker.step(`earlier-${index}`, async () => `id-${index}`);
      if (conflict === 'child-name') await tracker.step('save.receipt.1', async () => 'earlier');
      await tracker.stepReceipts(conflict === 'long-parent' ? 'x'.repeat(128) : 'save', async () => { receiptActions++; return []; });
      return 'unexpected';
    }), error => {
      if (conflict === 'long-parent') assert.equal((error as CliError).code, 'WRITE_EXECUTION_INVALID');
      else assertRecovery(error);
      return true;
    });
    assert.equal(receiptActions, 0);
    assert.equal(TrackedExecution.status(state, scope, input)?.steps.some(step => step.stepId === 'save'), false);
  }
});

test('receipt start persistence failure invokes no action', async t => {
  const state = setup(t).open(), input = prepare(state);
  state.startStep = () => { throw new CliError('STATE_UNAVAILABLE', 'Synthetic state failure.', { exitCode: 70 }); };
  let actions = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.stepReceipts('save', async () => { actions++; return ['known']; });
    return 'unexpected';
  }), { code: 'STATE_UNAVAILABLE', exitCode: 70 });
  assert.equal(actions, 0);
});

for (const failAfterCommit of [false, true]) {
  test(`receipt commit failure preserves all known IDs in the recovery envelope (committed=${failAfterCommit})`, async t => {
    const state = setup(t).open(), input = prepare(state);
    const finish = state.finishStepWithReceipts.bind(state);
    state.finishStepWithReceipts = (...args) => {
      if (failAfterCommit) finish(...args);
      throw new CliError('STATE_UNAVAILABLE', 'PRIVATE_RECEIPT_FAILURE', { exitCode: 70 });
    };
    let actions = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.stepReceipts('save', async () => { actions++; return ['known-1', 'known-2']; }, { primary: true });
      actions++; return 'unexpected';
    }), error => {
      assertRecovery(error); assert.equal(error.summary.objectId, null);
      assert.deepEqual(error.summary.steps.slice(1).map(step => step.objectId), ['known-1', 'known-2']);
      assert.equal(JSON.stringify(failureEnvelope(spec.operation, error, 'test')).includes('PRIVATE_RECEIPT_FAILURE'), false);
      return true;
    });
    assert.equal(actions, 1);
    const saved = TrackedExecution.status(state, scope, input)!;
    assert.equal(saved.status, 'uncertain');
    assert.deepEqual(saved.steps.slice(1).map(step => step.objectId), failAfterCommit ? ['known-1', 'known-2'] : []);
    await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { actions++; return 'unexpected'; }), recovery);
    assert.equal(actions, 1);
  });
}

test('late cancellation records all receipts and prevents subsequent remote actions', async t => {
  const state = setup(t).open(), input = prepare(state), controller = new AbortController();
  let actions = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, { ...input, signal: controller.signal }, async tracker => {
    await tracker.stepReceipts('save', async () => { actions++; controller.abort(); return ['known-1', 'known-2']; });
    actions++; return 'unexpected';
  }), error => {
    assertRecovery(error);
    assert.deepEqual(error.summary.steps.slice(1).map(step => [step.objectId, step.status]), [['known-1', 'succeeded'], ['known-2', 'succeeded']]);
    return true;
  });
  assert.equal(actions, 1);
  assert.deepEqual(TrackedExecution.status(state, scope, input)?.steps.slice(1).map(step => step.objectId), ['known-1', 'known-2']);
});

test('the configured maximum receipt set remains inside the bounded recovery schema', async t => {
  const state = setup(t).open(), input = prepare(state);
  const ids = Array.from({ length: 100 }, (_, index) => `receipt-${index}`);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.stepReceipts('save', async () => ids);
    throw new CliError('INVOICE_AMBIGUOUS', 'Synthetic ambiguous invoice set.', { exitCode: 6 });
  }), error => {
    assertRecovery(error);
    assert.equal(error.summary.steps.length, 101);
    assert.deepEqual(error.summary.steps.slice(1).map(step => step.objectId), ids);
    assert.equal(new Ajv({ strict: true }).compile(executionSummarySchema)(error.summary), true);
    return true;
  });
});

test('a long bounded workflow retains all 100 unexpected receipts at the 256-step boundary without replay', async t => {
  const fixture = setup(t), state = fixture.open(), input = prepare(state);
  const receipts = Array.from({ length: 100 }, (_, i) => `unexpected-receipt-${i}`);
  let receiptCalls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    for (let i = 0; i < 155; i++) await tracker.step(`prior.${i}`, async () => `prior-object-${i}`);
    await tracker.stepReceipts('invoice-save', async () => { receiptCalls++; return receipts; });
    throw new CliError('OA_INVOICE_ADMISSION_REJECTED', 'Synthetic ambiguous response.', { exitCode: 6 });
  }), error => {
    assertRecovery(error);
    assert.equal(error.summary.steps.length, 256);
    assert.deepEqual(error.summary.steps.slice(156).map(step => step.objectId), receipts);
    assert.equal(new Ajv({ strict: true }).compile(executionSummarySchema)(error.summary), true);
    return true;
  });
  const persisted = TrackedExecution.status(fixture.open(), scope, input)!;
  assert.equal(persisted.steps.length, 256);
  assert.deepEqual(persisted.steps.slice(156).map(step => step.objectId), receipts);
  await assert.rejects(TrackedExecution.apply(state, scope, input, async () => { receiptCalls++; return 'must-not-run'; }), recovery);
  assert.equal(receiptCalls, 1);
});

test('a receipt set exceeding the total 256-step budget is rejected before its action', async t => {
  const state = setup(t).open(), input = prepare(state); let receiptCalls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    for (let i = 0; i < 156; i++) await tracker.step(`prior.${i}`, async () => `prior-object-${i}`);
    await tracker.stepReceipts('invoice-save', async () => { receiptCalls++; return ['must-not-run']; });
    return 'must-not-run';
  }), error => { assertRecovery(error); assert.equal(error.summary.steps.length, 156); return true; });
  assert.equal(receiptCalls, 0);
  assert.equal(TrackedExecution.status(state, scope, input)!.steps.some(step => step.stepId === 'invoice-save'), false);
});

test('the runtime and direct state API stop at 256 steps while keeping step IDs bounded to 128 characters', async t => {
  const state = setup(t).open(), input = prepare(state); let actions = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    for (let i = 0; i < 256; i++) await tracker.step(i === 0 ? 'x'.repeat(128) : `step.${i}`, async () => { actions++; return `object-${i}`; });
    await tracker.step('overflow', async () => { actions++; return 'must-not-run'; });
    return 'must-not-run';
  }), error => { assertRecovery(error); assert.equal(error.summary.steps.length, 256); return true; });
  assert.equal(actions, 256);
  const second = state.prepareExecution({ ...spec, scope, idempotencyKey: 'direct-state-limit' }).execution;
  const claim = state.claimExecution(scope, second.executionId, second.inputHash, second.operationVersion)!;
  for (let i = 0; i < 256; i++) {
    state.startStep(claim, `direct.${i}`); state.finishStep(claim, `direct.${i}`, { status: 'succeeded', objectId: `object-${i}` });
  }
  assert.throws(() => state.startStep(claim, 'direct.overflow'), { code: 'STATE_TRANSITION_INVALID' });
  assert.equal(state.getExecution(scope, { executionId: second.executionId })!.steps.length, 256);
});

test('state receipt completion is atomic and rejects stale claims or reserved-child conflicts', t => {
  const state = setup(t).open(), input = prepare(state);
  const claim = state.claimExecution(scope, input.executionId, input.inputHash, input.operationVersion)!;
  assert.ok(claim);
  state.startStep(claim, 'save.receipt.1'); state.finishStep(claim, 'save.receipt.1', { status: 'succeeded', objectId: 'earlier' });
  state.startStep(claim, 'save');
  const initial = state.getExecution(scope, input)!;
  assert.throws(() => state.finishStepWithReceipts({ ...claim, owner: randomUUID() }, 'save', ['one', 'two']), { code: 'STATE_TRANSITION_INVALID' });
  assert.deepEqual(state.getExecution(scope, input), initial);
  // The conflict is the second child: the parent's update and the first inserted child must both roll back.
  assert.throws(() => state.finishStepWithReceipts(claim, 'save', ['one', 'two']), { code: 'STATE_TRANSITION_INVALID' });
  assert.deepEqual(state.getExecution(scope, input), initial);
  assert.throws(() => state.finishStepWithReceipts(claim, 'save', ['one', 'one']), { code: 'STATE_INPUT_INVALID' });
  assert.deepEqual(state.getExecution(scope, input), initial);
  state.finishStepWithReceipts(claim, 'save', ['one']);
  const done = state.getExecution(scope, input)!;
  assert.deepEqual(done.steps.map(step => [step.stepId, step.status, step.objectId]), [
    ['save.receipt.1', 'succeeded', 'earlier'], ['save', 'succeeded', 'one'], ['save.receipt.0', 'succeeded', 'one'],
  ]);
  assert.throws(() => state.finishStepWithReceipts(claim, 'save', ['other']), { code: 'STATE_TRANSITION_INVALID' });
  assert.deepEqual(state.getExecution(scope, input), done);
});

test('a dispatched failure retains a closed diagnostic after reopening state without replay or private text', async t => {
  const { open } = setup(t), state = open(), input = prepare(state);
  let calls = 0;
  let observed: PublicExecutionSummary | undefined;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('upload', async () => { calls++; return 'file-01'; });
    await tracker.stepReceipts('save', async () => {
      calls++;
      throw new CliError('OA_BUSINESS_ERROR', 'PRIVATE_UPSTREAM_REJECTION', { exitCode: 6,
        hint: 'PRIVATE_HINT', details: { body: 'PRIVATE_RESPONSE_BODY' } });
    });
    return 'unreachable';
  }), error => {
    assertRecovery(error); observed = error.summary;
    assert.equal(error.summary.failureCode, 'OA_BUSINESS_ERROR');
    assert.equal(error.summary.objectId, null);
    assert.deepEqual(error.summary.steps.map(step => [step.stepId, step.objectId, step.status]),
      [['upload', 'file-01', 'succeeded'], ['save', null, 'uncertain']]);
    const emitted = failureEnvelope(spec.operation, error, 'synthetic').envelope;
    assert.equal(JSON.stringify(emitted).includes('PRIVATE_'), false);
    assert.equal(new Ajv({ strict: true }).compile(envelopeSchema(spec.operation, { type: 'null' }))(emitted), true);
    return true;
  });
  const reopened = open();
  assert.deepEqual(TrackedExecution.status(reopened, scope, input), observed);
  assert.equal(reopened.getExecution(scope, input)?.errorCode, 'OA_BUSINESS_ERROR');
  await assert.rejects(TrackedExecution.apply(reopened, scope, input, async () => { calls++; return 'unreachable'; }), error => {
    assertRecovery(error); assert.deepEqual(error.summary, observed); return true;
  });
  assert.equal(calls, 2);
});

test('post-receipt validation and readback failures retain their diagnostics and every acknowledged ID', async t => {
  for (const code of ['OA_INVOICE_FACT_MISMATCH', 'OA_EXPENSE_INVOICE_READBACK_MISMATCH', 'OA_HTTP_ERROR',
    'OA_INVOICE_DUPLICATE', 'OA_INVOICE_POLICY_REJECTED', 'OA_INVOICE_ADMISSION_REJECTED']) {
    const state = setup(t).open(), input = prepare(state);
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.stepReceipts('save', async () => ['9007199254740993124'], { primary: true });
      throw new CliError(code, 'PRIVATE_FINAL_CHECK', { exitCode: 6, details: { canary: 'PRIVATE_FACTS' } });
    }), error => {
      assertRecovery(error); assert.equal(error.summary.failureCode, code);
      assert.equal(error.summary.objectId, '9007199254740993124');
      assert.deepEqual(error.summary.steps.map(step => [step.status, step.objectId, step.errorCode]),
        [['succeeded', '9007199254740993124', null], ['succeeded', '9007199254740993124', null]]);
      assert.equal(JSON.stringify(error.summary).includes('PRIVATE_'), false);
      assert.deepEqual(TrackedExecution.status(state, scope, input), error.summary);
      return true;
    });
  }
});

test('known malformed responses and state failures use fixed diagnostic categories', async t => {
  for (const [code, classification] of [['OA_INVOICE_UPLOAD_RESPONSE_INVALID', 'OA_PROTOCOL_ERROR'],
    ['OA_INVOICE_ADMISSION_RESPONSE_INVALID', 'OA_PROTOCOL_ERROR'], ['OA_INVOICE_RESPONSE_INVALID', 'OA_PROTOCOL_ERROR'],
    ['OA_INVOICE_PAGINATION_INCONSISTENT', 'OA_PROTOCOL_ERROR'], ['OA_INVOICE_BUSINESS_ERROR', 'OA_BUSINESS_ERROR'],
    ['STATE_TRANSITION_INVALID', 'STATE_UNAVAILABLE'], ['WRITE_EXECUTION_INVALID', 'WRITE_EXECUTION_INVALID']] as const) {
    const state = setup(t).open(), input = prepare(state);
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.step('write', async () => { throw new CliError(code, 'PRIVATE_PROTOCOL_BODY', { exitCode: 6 }); });
      return 'unreachable';
    }), error => {
      assertRecovery(error); assert.equal(error.summary.failureCode, classification);
      assert.equal(state.getExecution(scope, input)?.errorCode, classification);
      return true;
    });
  }
});

test('untrusted codes, text, object lookalikes and code accessors cannot become recovery diagnostics', async t => {
  let accessed = false;
  const accessor = new CliError('OA_HTTP_ERROR', 'PRIVATE_ACCESSOR_MESSAGE', { exitCode: 5 });
  Object.defineProperty(accessor, 'code', { get() { accessed = true; throw new Error('PRIVATE_ACCESSOR'); } });
  for (const error of [new CliError('PRIVATE_VALID_LOOKING_CODE', 'PRIVATE_MESSAGE', { exitCode: 6 }),
    new Error('OA_HTTP_ERROR PRIVATE_MESSAGE'), { code: 'OA_HTTP_ERROR', message: 'PRIVATE_MESSAGE' }, accessor,
    new Proxy(new CliError('OA_HTTP_ERROR', 'PRIVATE_PROXY'), { getOwnPropertyDescriptor() { throw new Error('PRIVATE_PROXY_TRAP'); } })]) {
    const state = setup(t).open(), input = prepare(state);
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.stepReceipts('save', async () => ['known-1', 'known-2']);
      throw error;
    }), caught => {
      assertRecovery(caught); assert.equal(caught.summary.failureCode, 'WRITE_EXECUTION_UNCERTAIN');
      assert.deepEqual(caught.summary.steps.slice(1).map(step => step.objectId), ['known-1', 'known-2']);
      assert.equal(JSON.stringify(failureEnvelope(spec.operation, caught, 'synthetic')).includes('PRIVATE_'), false);
      assert.deepEqual(TrackedExecution.status(state, scope, input), caught.summary);
      return true;
    });
    assert.equal(state.getExecution(scope, input)?.errorCode, 'WRITE_EXECUTION_UNCERTAIN');
  }
  assert.equal(accessed, false);
});

test('diagnostic projection accepts old summaries and rejects unknown optional failure codes', async t => {
  const state = setup(t).open(), input = prepare(state);
  const prepared = TrackedExecution.status(state, scope, input)!;
  assert.equal(Object.hasOwn(prepared, 'failureCode'), false);
  const old = new RecoveryError(prepared);
  assert.equal(Object.hasOwn(old.summary, 'failureCode'), false);
  const validate = new Ajv({ strict: true }).compile(executionSummarySchema);
  assert.equal(validate(old.summary), true);
  const malformed = { ...old.summary, failureCode: 'PRIVATE_VALID_LOOKING_CODE' };
  assert.equal(validate(malformed), false);
  assert.throws(() => new RecoveryError(malformed as PublicExecutionSummary), { code: 'WRITE_EXECUTION_INVALID' });
  let accessed = false;
  const getter = { ...old.summary };
  Object.defineProperty(getter, 'failureCode', { get() { accessed = true; throw new Error('PRIVATE_DIAGNOSTIC'); }, enumerable: true });
  // Constructor's spread evaluates caller properties; the controlled recovery projection is also used on a tampered error.
  Object.defineProperty(old, 'summary', { value: getter });
  assert.equal(failureEnvelope(spec.operation, old, 'synthetic').envelope.data, null);
  assert.equal(accessed, false);
  const claim = state.claimExecution(scope, input.executionId, input.inputHash, input.operationVersion)!;
  state.startStep(claim, 'save'); state.finishStep(claim, 'save', { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  state.finishExecution(claim, { status: 'uncertain', errorCode: 'PRIVATE_LEGACY_ERROR' });
  const summary = TrackedExecution.status(state, scope, input)!;
  assert.equal(summary.failureCode, 'WRITE_EXECUTION_UNCERTAIN');
  assert.equal(JSON.stringify(summary).includes('PRIVATE_'), false);
});

test('an already-added invoice rejection retains its distinct fixed reason without replaying the save', async t => {
  const { open } = setup(t), state = open(), input = prepare(state);
  let calls = 0;
  await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
    await tracker.step('invoice-upload', async () => { calls++; return 'uploaded-file-01'; });
    await tracker.stepReceipts('invoice-save', async () => {
      calls++;
      throw new CliError('OA_INVOICE_ALREADY_ADDED', 'PRIVATE_UPSTREAM_1686', { exitCode: 6 });
    }, { primary: true });
    return 'unreachable';
  }), error => {
    assertRecovery(error);
    assert.equal(error.summary.failureCode, 'OA_INVOICE_ALREADY_ADDED');
    assert.equal(error.summary.objectId, null);
    assert.equal(error.summary.steps[0]?.objectId, 'uploaded-file-01');
    assert.equal(JSON.stringify(failureEnvelope(spec.operation, error, 'synthetic')).includes('PRIVATE_'), false);
    return true;
  });
  const reopened = open(), saved = TrackedExecution.status(reopened, scope, input)!;
  assert.equal(saved.failureCode, 'OA_INVOICE_ALREADY_ADDED');
  assert.equal(reopened.getExecution(scope, input)?.errorCode, 'OA_INVOICE_ALREADY_ADDED');
  assert.equal(new Ajv({ strict: true }).compile(executionSummarySchema)(saved), true);
  await assert.rejects(TrackedExecution.apply(reopened, scope, input, async () => { calls++; return 'unreachable'; }), error => {
    assertRecovery(error); assert.deepEqual(error.summary, saved); return true;
  });
  assert.equal(calls, 2);
});
