import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { OaResourceState, type ExpenseResource } from '../src/providers/oa/resource-state.js';
import { currentStateSchemaVersion, LocalState, type ExecutionScope } from '../src/runtime/state.js';
import { hashWriteInput } from '../src/runtime/write-execution.js';

const app = 'a'.repeat(64), otherApp = 'b'.repeat(64), target = '10001', secondTarget = '10002';
const invoice = (number = '26317000000000000017'): ExpenseResource => ({ kind: 'invoice', resourceKey: hashWriteInput(['invoice', number]) });
const writeScope: ExecutionScope = { profile: 'expense-resource-test', provider: 'oa', connection: 'synthetic-app', operatorId: '1001' };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-expense-claims-')), states: LocalState[] = [];
  let now = 100, count = 0;
  const open = () => { const state = new OaResourceState(directory, { now: () => now }); states.push(state); return state; };
  t.after(() => { for (const state of states) state.close(); rmSync(directory, { recursive: true, force: true }); });
  const state = open();
  function begin(operation = 'oa.expense.complete', connection = state, scope = writeScope) {
    const prepared = connection.prepareExecution({ scope, operation, operationVersion: '1', inputHash: 'c'.repeat(64), idempotencyKey: `key-${++count}` }).execution;
    const claim = connection.claimExecution(scope, prepared.executionId, prepared.inputHash, prepared.operationVersion)!;
    assert.ok(claim); return { prepared, claim, id: prepared.executionId, scope, state: connection };
  }
  function linked(resources = [invoice()], applicationScope = app) {
    const execution = begin(); state.claimExpenseResources(applicationScope, execution.id, target, resources);
    state.startStep(execution.claim, 'complete-form-data'); state.finishStep(execution.claim, 'complete-form-data', { status: 'succeeded', objectId: target });
    state.confirmExpenseResources(applicationScope, execution.id, target, 'linked'); state.finishExecution(execution.claim, { status: 'succeeded', objectId: target });
    return execution;
  }
  function rows() {
    const db = new Database(join(directory, 'state.sqlite3'), { readonly: true });
    try { return db.prepare('SELECT * FROM expense_resource_claim ORDER BY resource_key').all() as Record<string, unknown>[]; } finally { db.close(); }
  }
  return { state, directory, open, begin, linked, rows, advance: (milliseconds: number) => { now += milliseconds; } };
}

test('same application serializes empty-invoice targets across connections, operators and keys', t => {
  const f = fixture(t), first = f.begin('oa.workflow.submit'), second = f.begin('oa.workflow.submit', f.open(), { ...writeScope, profile: 'other', operatorId: '1002' });
  f.state.claimExpenseResources(app, first.id, target, []);
  assert.equal(f.rows().length, 1, 'The target is mandatory even when no invoice is claimed.');
  assert.throws(() => second.state.claimExpenseResources(app, second.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT', exitCode: 6 });
  f.state.claimExpenseResources(app, first.id, target, []);
  second.state.claimExpenseResources(otherApp, second.id, target, []);
  assert.equal(f.rows().length, 2, 'Independent OA applications have independent local reservations.');
});

test('all resources are claimed atomically and a shared invoice blocks another target', t => {
  const f = fixture(t), first = f.begin(), second = f.begin('oa.workflow.submit', f.open());
  f.state.claimExpenseResources(app, first.id, target, [invoice()]);
  const before = f.rows();
  assert.throws(() => second.state.claimExpenseResources(app, second.id, secondTarget, [invoice('26317000000000000018'), invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.deepEqual(f.rows(), before, 'A late conflicting invoice must not leave a partial target or invoice reservation.');
  const third = f.begin(); f.state.claimExpenseResources(app, third.id, secondTarget, [invoice('26317000000000000018')]);
  assert.equal(f.rows().length, 4);
});

test('linked same-target resources transfer and a pre-dispatch failure restores the previous association', t => {
  const f = fixture(t), old = f.linked(), next = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, next.id, target, [invoice(), invoice('26317000000000000018')]);
  const transferred = f.rows().filter(row => row.previous_execution_id === old.id);
  assert.equal(transferred.length, 2); assert.ok(transferred.every(row => row.execution_id === next.id && row.phase === 'reserved'));
  assert.equal(f.state.releaseExpenseResources(app, next.id, target), false, 'A running financial execution cannot release its resources.');
  f.state.finishExecution(next.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
  assert.equal(f.state.releaseExpenseResources(app, next.id, target), true);
  assert.equal(f.rows().length, 2); assert.ok(f.rows().every(row => row.execution_id === old.id && row.phase === 'linked' && row.previous_execution_id === null));
  assert.equal(f.state.getExecution(old.scope, { executionId: old.id })?.status, 'succeeded');
});

test('uncertain ownership never expires or rolls back; live submission observation makes it terminal', t => {
  const f = fixture(t), old = f.linked(), next = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, next.id, target, [invoice()]); f.state.startStep(next.claim, 'submit-request');
  f.state.finishExecution(next.claim, { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  f.state.markExpenseResourcesUncertain(app, next.id, target); f.advance(365 * 86400_000);
  assert.ok(f.rows().every(row => row.phase === 'uncertain' && row.previous_execution_id === old.id));
  assert.equal(f.state.releaseExpenseResources(app, next.id, target), false);
  assert.equal(f.state.abandonExpiredUndispatchedExpense(app, next.id), false);
  const other = f.begin(); assert.throws(() => f.state.claimExpenseResources(app, other.id, target, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  f.state.confirmExpenseResources(app, next.id, target, 'submitted');
  assert.ok(f.rows().every(row => row.phase === 'submitted' && row.previous_execution_id === null));
  assert.equal(f.state.getExecution(next.scope, { executionId: next.id })?.status, 'uncertain', 'Readback changes safeguards, never historical execution outcome.');
  assert.throws(() => f.state.claimExpenseResources(app, other.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  f.state.markExpenseResourcesUncertain(app, next.id, target); assert.ok(f.rows().every(row => row.phase === 'submitted'));
});

test('only persisted not-dispatched failures release newly-created claims', t => {
  const f = fixture(t), failed = f.begin(); f.state.claimExpenseResources(app, failed.id, target, [invoice()]);
  f.state.finishExecution(failed.claim, { status: 'failed', errorCode: 'SOME_FAILURE' });
  assert.equal(f.state.releaseExpenseResources(app, failed.id, target), false); assert.equal(f.rows().length, 2);
  const safe = f.begin(); f.state.claimExpenseResources(app, safe.id, secondTarget, []);
  f.state.startStep(safe.claim, 'complete-form-data'); f.state.finishStep(safe.claim, 'complete-form-data', { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
  f.state.finishExecution(safe.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
  assert.equal(f.state.releaseExpenseResources(app, safe.id, secondTarget), true); assert.equal(f.rows().length, 2);
});

test('expired zero-step dispatch is abandoned only after grace and the old owner cannot dispatch afterward', t => {
  const f = fixture(t), old = f.linked(), crashed = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, crashed.id, target, [invoice(), invoice('26317000000000000018')]);
  f.advance(10 * 60_000 + 5 * 60_000);
  assert.equal(f.state.abandonExpiredUndispatchedExpense(app, crashed.id), false, 'At the exact deadline a previous public request may still be alive.');
  const next = f.begin(); assert.throws(() => f.state.claimExpenseResources(app, next.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  f.advance(1); assert.equal(f.state.abandonExpiredUndispatchedExpense(app, crashed.id), true);
  const record = f.state.getExecution(crashed.scope, { executionId: crashed.id }); assert.equal(record?.status, 'failed'); assert.equal(record?.errorCode, 'WRITE_NOT_DISPATCHED');
  assert.equal(f.rows().length, 2); assert.ok(f.rows().every(row => row.execution_id === old.id && row.phase === 'linked'));
  assert.throws(() => f.state.startStep(crashed.claim, 'submit-request'), { code: 'STATE_TRANSITION_INVALID' });
  assert.equal(f.state.abandonExpiredUndispatchedExpense(app, crashed.id), false);
  f.state.claimExpenseResources(app, next.id, target, [invoice()]);
});

test('expiry cannot abandon a persisted step, uncertain outcome, prepared plan or another operation', t => {
  const f = fixture(t), dispatched = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, dispatched.id, target, []); f.state.startStep(dispatched.claim, 'submit-request');
  f.advance(24 * 3600_000); assert.equal(f.state.abandonExpiredUndispatchedExpense(app, dispatched.id), false);
  f.state.finishExecution(dispatched.claim, { status: 'uncertain' }); assert.equal(f.state.abandonExpiredUndispatchedExpense(app, dispatched.id), false);
  const prepared = f.state.prepareExecution({ scope: writeScope, operation: 'oa.expense.complete', operationVersion: '1', inputHash: 'd'.repeat(64) }).execution;
  f.advance(24 * 3600_000); assert.equal(f.state.abandonExpiredUndispatchedExpense(app, prepared.executionId), false);
  const other = f.begin('oa.workflow.travel.application.draft');
  assert.throws(() => f.state.claimExpenseResources(app, other.id, secondTarget, []), { code: 'STATE_TRANSITION_INVALID' });
  assert.throws(() => f.state.abandonExpiredUndispatchedExpense(app, other.id), { code: 'STATE_TRANSITION_INVALID' });
});

test('read-only draft proof preserves an active writer until its owner is fenced', t => {
  const f = fixture(t), original = f.begin('oa.workflow.form.fill'), other = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, original.id, target, []);
  f.state.startStep(original.claim, 'save-form-data');
  f.state.releaseVerifiedDraftPatchResources(app, original.id, target, true);
  assert.throws(() => f.state.claimExpenseResources(app, other.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  f.advance(24 * 3600_000);
  f.state.releaseVerifiedDraftPatchResources(app, original.id, target, true);
  assert.throws(() => f.state.finishStep(original.claim, 'save-form-data', { status: 'succeeded', objectId: target }),
    { code: 'STATE_TRANSITION_INVALID' });
  f.state.claimExpenseResources(app, other.id, target, []);
});

for (const [operation, step] of [
  ['oa.expense.draft', 'workflow-link'], ['oa.expense.complete', 'complete-form-data'], ['oa.expense.invoice.link', 'link-invoice-data'],
] as const) {
  test(`${operation} recovery retains the active link owner until normal completion or fencing`, t => {
    const f = fixture(t), original = f.begin(operation), contender = f.begin('oa.workflow.form.fill', f.open());
    if (operation === 'oa.expense.draft') {
      f.state.startStep(original.claim, 'workflow-create');
      f.state.finishStep(original.claim, 'workflow-create', { status: 'succeeded', objectId: target });
    }
    f.state.claimExpenseResources(app, original.id, target, [invoice()]);
    f.state.startStep(original.claim, step);
    f.state.confirmExpenseResources(app, original.id, target, 'linked', true);
    assert.throws(() => contender.state.claimExpenseResources(app, contender.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });

    if (operation === 'oa.expense.draft') {
      f.advance(24 * 3600_000);
      f.state.confirmExpenseResources(app, original.id, target, 'linked', true);
      assert.equal(f.state.getExecution(original.scope, { executionId: original.id })?.status, 'uncertain');
      assert.throws(() => f.state.finishStep(original.claim, step, { status: 'succeeded', objectId: target }), { code: 'STATE_TRANSITION_INVALID' });
    } else {
      f.state.finishStep(original.claim, step, { status: 'succeeded', objectId: target });
      f.state.confirmExpenseResources(app, original.id, target, 'linked');
      f.state.finishExecution(original.claim, { status: 'succeeded', objectId: target });
      f.state.confirmExpenseResources(app, original.id, target, 'linked', true);
    }
    contender.state.claimExpenseResources(app, contender.id, target, []);
  });
}

test('resource inputs and confirmation cannot bypass the target or dispatched financial step', t => {
  const f = fixture(t), pending = f.begin();
  assert.throws(() => f.state.claimExpenseResources(app, pending.id, target, [{ kind: 'target', resourceKey: 'e'.repeat(64) }]), { code: 'STATE_INPUT_INVALID' });
  assert.throws(() => f.state.claimExpenseResources(app, pending.id, target, [invoice(), invoice()]), { code: 'STATE_INPUT_INVALID' });
  f.state.claimExpenseResources(app, pending.id, target, []);
  assert.throws(() => f.state.confirmExpenseResources(app, pending.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.startStep(pending.claim, 'complete-form-data'); f.state.finishStep(pending.claim, 'complete-form-data', { status: 'succeeded', objectId: target });
  assert.throws(() => f.state.confirmExpenseResources(app, pending.id, target, 'submitted'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.confirmExpenseResources(app, pending.id, target, 'linked');
  assert.throws(() => f.state.claimExpenseResources(app, pending.id, secondTarget, []), { code: 'STATE_TRANSITION_INVALID' });
  const content = JSON.stringify(f.rows()); assert.equal(content.includes('26317000000000000017'), false);
});

test('a confirmed invoice link transfers same-target reservations to complete without recreating the link', t => {
  const f = fixture(t), linked = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, linked.id, target, [invoice()]);
  f.state.startStep(linked.claim, 'link-invoice-data');
  f.state.finishStep(linked.claim, 'link-invoice-data', { status: 'succeeded', objectId: target });
  f.state.confirmExpenseResources(app, linked.id, target, 'linked');
  f.state.finishExecution(linked.claim, { status: 'succeeded', objectId: target });
  const complete = f.begin();
  f.state.claimExpenseResources(app, complete.id, target, [invoice(), invoice('26317000000000000018')]);
  assert.equal(f.rows().filter(row => row.previous_execution_id === linked.id).length, 2);
  assert.ok(f.rows().every(row => row.execution_id === complete.id && row.phase === 'reserved'));
  f.state.startStep(complete.claim, 'complete-form-data');
  f.state.finishStep(complete.claim, 'complete-form-data', { status: 'succeeded', objectId: target });
  f.state.confirmExpenseResources(app, complete.id, target, 'linked');
  f.state.finishExecution(complete.claim, { status: 'succeeded', objectId: target });
  assert.ok(f.rows().every(row => row.execution_id === complete.id && row.phase === 'linked' && row.previous_execution_id === null));
  const original = f.state.getExecution(linked.scope, { executionId: linked.id });
  assert.equal(original?.operation, 'oa.expense.invoice.link'); assert.equal(original.status, 'succeeded');
  assert.deepEqual(original.steps.map(step => step.stepId), ['link-invoice-data']);
});

test('an uncertain invoice link blocks other writes until read-only confirmation and never expires', t => {
  const f = fixture(t), linked = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, linked.id, target, [invoice()]);
  f.state.startStep(linked.claim, 'link-invoice-data');
  f.state.finishExecution(linked.claim, { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  f.state.markExpenseResourcesUncertain(app, linked.id, target); f.advance(365 * 86400_000);
  assert.ok(f.rows().every(row => row.phase === 'uncertain'));
  assert.equal(f.state.releaseExpenseResources(app, linked.id, target), false);
  assert.equal(f.state.abandonExpiredUndispatchedExpense(app, linked.id), false);
  for (const operation of ['oa.expense.complete', 'oa.workflow.submit', 'oa.expense.invoice.link']) {
    const next = f.begin(operation, f.open());
    assert.throws(() => next.state.claimExpenseResources(app, next.id, target, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  }
  f.state.confirmExpenseResources(app, linked.id, target, 'linked');
  assert.ok(f.rows().every(row => row.phase === 'linked'));
  assert.equal(f.state.getExecution(linked.scope, { executionId: linked.id })?.status, 'uncertain');
  const complete = f.begin(); f.state.claimExpenseResources(app, complete.id, target, [invoice()]);
  assert.ok(f.rows().every(row => row.execution_id === complete.id && row.previous_execution_id === linked.id));
});

test('a linked invoice cannot transfer to a different expense target or leave partial new claims', t => {
  const f = fixture(t), linked = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, linked.id, target, [invoice()]);
  f.state.startStep(linked.claim, 'link-invoice-data');
  f.state.finishStep(linked.claim, 'link-invoice-data', { status: 'succeeded', objectId: target });
  f.state.confirmExpenseResources(app, linked.id, target, 'linked');
  f.state.finishExecution(linked.claim, { status: 'succeeded', objectId: target });
  const before = f.rows(), other = f.begin('oa.expense.invoice.link', f.open());
  assert.throws(() => other.state.claimExpenseResources(app, other.id, secondTarget,
    [invoice('26317000000000000018'), invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.deepEqual(f.rows(), before);
});

test('invoice link confirmation requires its own dispatched step and never permits submitted phase', t => {
  const f = fixture(t), pending = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, pending.id, target, [invoice()]);
  assert.throws(() => f.state.confirmExpenseResources(app, pending.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.startStep(pending.claim, 'complete-form-data');
  f.state.finishStep(pending.claim, 'complete-form-data', { status: 'succeeded', objectId: target });
  assert.throws(() => f.state.confirmExpenseResources(app, pending.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.startStep(pending.claim, 'link-invoice-data');
  f.state.finishStep(pending.claim, 'link-invoice-data', { status: 'succeeded', objectId: target });
  assert.throws(() => f.state.confirmExpenseResources(app, pending.id, target, 'submitted'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.confirmExpenseResources(app, pending.id, target, 'linked');
  const submit = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, submit.id, target, [invoice()]);
  f.state.startStep(submit.claim, 'submit-request');
  f.state.finishStep(submit.claim, 'submit-request', { status: 'succeeded', objectId: target });
  assert.throws(() => f.state.confirmExpenseResources(app, submit.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.confirmExpenseResources(app, submit.id, target, 'submitted');
  assert.ok(f.rows().every(row => row.phase === 'submitted'));
});

test('invoice link cannot confirm failed writes or admit unrelated operation names to financial safeguards', t => {
  const f = fixture(t), failed = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, failed.id, target, [invoice()]);
  f.state.startStep(failed.claim, 'link-invoice-data');
  f.state.finishStep(failed.claim, 'link-invoice-data', { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
  assert.throws(() => f.state.confirmExpenseResources(app, failed.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.finishExecution(failed.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
  assert.equal(f.state.releaseExpenseResources(app, failed.id, target), true);
  assert.deepEqual(f.rows(), []);
  const admission = f.begin('oa.expense.invoice.save'); f.state.claimExpenseResources(app, admission.id, target, [invoice()]);
  assert.throws(() => f.state.confirmExpenseResources(app, admission.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  for (const operation of ['oa.expense.amend', 'oa.expense.draft', 'oa.expense.invoice.link.extra']) {
    const unrelated = f.begin(operation);
    assert.throws(() => f.state.claimExpenseResources(app, unrelated.id, target, [invoice()]), { code: 'STATE_TRANSITION_INVALID' });
    assert.throws(() => f.state.confirmExpenseResources(app, unrelated.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  }
});

test('the default workflow reserves target and invoices only after its exact known create checkpoint', t => {
  const f = fixture(t), workflow = f.begin('oa.expense.draft');
  assert.throws(() => f.state.claimExpenseResources(app, workflow.id, target, [invoice()]), { code: 'STATE_TRANSITION_INVALID' });
  f.state.startStep(workflow.claim, 'support.0');
  f.state.finishStep(workflow.claim, 'support.0', { status: 'succeeded', objectId: 'support-file' });
  f.state.startStep(workflow.claim, 'workflow-create');
  f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
  f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
  assert.equal(f.rows().length, 2);
  assert.throws(() => f.state.confirmExpenseResources(app, workflow.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.startStep(workflow.claim, 'workflow-link');
  f.state.finishStep(workflow.claim, 'workflow-link', { status: 'succeeded', objectId: target });
  assert.throws(() => f.state.confirmExpenseResources(app, workflow.id, target, 'submitted'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.confirmExpenseResources(app, workflow.id, target, 'linked');
  f.state.finishExecution(workflow.claim, { status: 'succeeded', objectId: target });
  const complete = f.begin(); f.state.claimExpenseResources(app, complete.id, target, [invoice()]);
  assert.ok(f.rows().every(row => row.execution_id === complete.id && row.previous_execution_id === workflow.id));
});

test('the default workflow can claim after fixed invoice admission and target-bound snapshot checkpoints', t => {
  const f = fixture(t), workflow = f.begin('oa.expense.draft');
  const finish = (stepId: string, objectId: string) => {
    f.state.startStep(workflow.claim, stepId); f.state.finishStep(workflow.claim, stepId, { status: 'succeeded', objectId });
  };
  finish('support.0', 'support-file'); finish('workflow-create', target);
  finish(`created-base.${'c'.repeat(64)}`, target);
  f.state.startStep(workflow.claim, 'invoice.1.upload');
  f.state.finishStepWithReceipts(workflow.claim, 'invoice.1.upload', ['image-1']);
  finish('invoice.1.preview', 'image-1');
  f.state.startStep(workflow.claim, 'invoice.1.save');
  f.state.finishStepWithReceipts(workflow.claim, 'invoice.1.save', ['5001']);
  finish('invoice.1.verified', '5001');
  finish('invoice.2.reuse', '5002'); finish(`link-base.${'d'.repeat(64)}`, target);
  const resources = [invoice(), invoice('26317000000000000018')];
  const before = f.state.getExecution(workflow.scope, { executionId: workflow.id });
  f.state.claimExpenseResources(app, workflow.id, target, resources);
  const competitor = f.begin();
  assert.throws(() => f.state.claimExpenseResources(app, competitor.id, target, resources), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.throws(() => f.state.claimExpenseResources(app, competitor.id, secondTarget, resources), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.deepEqual(f.state.getExecution(workflow.scope, { executionId: workflow.id }), before);
});

test('a default workflow claim rejects legacy creation, unknown steps, untrusted receipts and mismatched checkpoints', t => {
  for (const mode of ['legacy', 'wrong-target', 'unacknowledged', 'failed', 'missing-receipts', 'orphan-receipt',
    'mismatched-receipt', 'wrong-created-base', 'wrong-link-base', 'unknown-step', 'workflow-link', 'invoice-index'] as const) {
    const f = fixture(t), workflow = f.begin('oa.expense.draft');
    const stepId = mode === 'legacy' ? 'create-draft' : 'workflow-create';
    f.state.startStep(workflow.claim, stepId);
    if (mode !== 'unacknowledged') f.state.finishStep(workflow.claim, stepId, mode === 'failed'
      ? { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' }
      : { status: 'succeeded', objectId: mode === 'wrong-target' ? secondTarget : target });
    if (mode === 'missing-receipts' || mode === 'mismatched-receipt') {
      f.state.startStep(workflow.claim, 'invoice.0.upload'); f.state.finishStep(workflow.claim, 'invoice.0.upload', { status: 'succeeded', objectId: 'upload-receipt' });
    }
    const extra = mode === 'orphan-receipt' || mode === 'mismatched-receipt' ? 'invoice.0.upload.receipt.0'
      : mode === 'wrong-created-base' ? `created-base.${'c'.repeat(64)}` : mode === 'wrong-link-base' ? `link-base.${'d'.repeat(64)}`
        : mode === 'unknown-step' ? 'link-revision' : mode === 'workflow-link' ? 'workflow-link' : mode === 'invoice-index' ? 'invoice.10.reuse' : undefined;
    if (extra) {
      f.state.startStep(workflow.claim, extra);
      f.state.finishStep(workflow.claim, extra, { status: 'succeeded', objectId: secondTarget });
    }
    assert.throws(() => f.state.claimExpenseResources(app, workflow.id, target, [invoice()]), { code: 'STATE_TRANSITION_INVALID' });
    assert.deepEqual(f.rows(), []);
  }
});

test('a default workflow failure after creation retains uncertainty and cross-target invoice exclusion until final readback', t => {
  const f = fixture(t), workflow = f.begin('oa.expense.draft');
  f.state.startStep(workflow.claim, 'workflow-create'); f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
  f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
  f.state.startStep(workflow.claim, 'invoice.0.upload');
  f.state.finishExecution(workflow.claim, { status: 'uncertain', objectId: target, errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  f.state.markExpenseResourcesUncertain(app, workflow.id, target); f.advance(365 * 86400_000);
  assert.equal(f.state.releaseExpenseResources(app, workflow.id, target), false);
  assert.equal(f.state.abandonExpiredUndispatchedExpense(app, workflow.id), false);
  const other = f.begin(); assert.throws(() => f.state.claimExpenseResources(app, other.id, secondTarget, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.throws(() => f.state.confirmExpenseResources(app, workflow.id, target, 'linked'), { code: 'STATE_TRANSITION_INVALID' });
  assert.ok(f.rows().every(row => row.phase === 'uncertain'));
});

test('a stopped default workflow can release only its unlinked reservations while preserving creation history', t => {
  for (const status of ['failed', 'uncertain'] as const) {
    const f = fixture(t), old = f.linked(), workflow = f.begin('oa.expense.draft');
    f.state.startStep(workflow.claim, 'workflow-create');
    f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
    f.state.claimExpenseResources(app, workflow.id, target, [invoice(), invoice('26317000000000000018')]);
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), false, 'A live writer retains its reservation.');
    f.state.finishExecution(workflow.claim, { status, objectId: target, errorCode: 'PREFLIGHT_FAILED' });
    if (status === 'uncertain') f.state.markExpenseResourcesUncertain(app, workflow.id, target);
    const before = f.state.getExecution(workflow.scope, { executionId: workflow.id });
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, secondTarget), false);
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), true);
    assert.deepEqual(f.state.getExecution(workflow.scope, { executionId: workflow.id }), before);
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), true, 'Repeated local cleanup is safe.');
    const otherTarget = f.begin();
    assert.throws(() => f.state.claimExpenseResources(app, otherTarget.id, secondTarget, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
    f.state.claimExpenseResources(app, otherTarget.id, secondTarget, [invoice('26317000000000000018')]);
    const sameTarget = f.begin(); f.state.claimExpenseResources(app, sameTarget.id, target, [invoice()]);
    f.state.finishExecution(sameTarget.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
    assert.equal(f.state.releaseExpenseResources(app, sameTarget.id, target), true);
    assert.equal(f.state.getExecution(old.scope, { executionId: old.id })?.status, 'succeeded');
  }
});

test('any recorded workflow link prevents local reservation release, including a reported non-dispatch', t => {
  for (const outcome of ['failed', 'succeeded', 'uncertain'] as const) {
    const f = fixture(t), workflow = f.begin('oa.expense.draft');
    f.state.startStep(workflow.claim, 'workflow-create');
    f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
    f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
    f.state.startStep(workflow.claim, 'workflow-link');
    if (outcome !== 'uncertain') f.state.finishStep(workflow.claim, 'workflow-link', outcome === 'failed'
      ? { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' } : { status: 'succeeded', objectId: target });
    f.state.finishExecution(workflow.claim, { status: outcome === 'failed' ? 'failed' : 'uncertain', objectId: target,
      errorCode: outcome === 'failed' ? 'WRITE_NOT_DISPATCHED' : 'WRITE_EXECUTION_UNCERTAIN' });
    if (outcome !== 'failed') f.state.markExpenseResourcesUncertain(app, workflow.id, target);
    const before = f.state.getExecution(workflow.scope, { executionId: workflow.id });
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), false);
    assert.deepEqual(f.state.getExecution(workflow.scope, { executionId: workflow.id }), before);
    const other = f.begin();
    assert.throws(() => f.state.claimExpenseResources(app, other.id, target, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  }
});

test('exact verification proof can settle an expired mixed execution before letting another writer link', t => {
  const f = fixture(t), workflow = f.begin('oa.expense.draft');
  f.state.startStep(workflow.claim, 'workflow-create');
  f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
  f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
  f.state.startStep(workflow.claim, 'invoice.0.reuse');
  f.state.finishStep(workflow.claim, 'invoice.0.reuse', { status: 'succeeded', objectId: '5001' });
  const stepId = 'invoice.0.authenticity', proof = [{ stepId, infoId: '5001' }];
  f.state.startStep(workflow.claim, stepId);
  assert.equal(f.state.confirmUnlinkedExpenseWorkflowVerification(app, workflow.id, target, proof), false);
  f.advance(15 * 60_000 + 1);
  assert.equal(f.state.confirmUnlinkedExpenseWorkflowVerification(app, workflow.id, target, [{ stepId, infoId: '5002' }]), false);
  assert.equal(f.state.confirmUnlinkedExpenseWorkflowVerification(app, workflow.id, target, proof), true);
  assert.equal(f.state.getExecution(workflow.scope, { executionId: workflow.id })?.status, 'uncertain');
  assert.throws(() => f.state.startStep(workflow.claim, 'workflow-link'), { code: 'STATE_TRANSITION_INVALID' });
  const next = f.begin('oa.expense.invoice.link');
  f.state.claimExpenseResources(app, next.id, target, [invoice()]);
});

test('unlinked workflow cleanup retains any unknown admission or saved invoice without its exact verified checkpoint', t => {
  for (const mode of ['upload-uncertain', 'save-uncertain', 'save-failed', 'save-unverified', 'save-ambiguous', 'verified-wrong-id', 'verified-failed'] as const) {
    const f = fixture(t), workflow = f.begin('oa.expense.draft');
    f.state.startStep(workflow.claim, 'workflow-create');
    f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
    f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
    f.state.startStep(workflow.claim, 'invoice.0.upload');
    if (mode !== 'upload-uncertain') {
      f.state.finishStepWithReceipts(workflow.claim, 'invoice.0.upload', ['image-1']);
      f.state.startStep(workflow.claim, 'invoice.0.preview');
      f.state.finishStep(workflow.claim, 'invoice.0.preview', { status: 'succeeded', objectId: 'image-1' });
      f.state.startStep(workflow.claim, 'invoice.0.save');
      if (mode === 'save-failed') f.state.finishStep(workflow.claim, 'invoice.0.save', { status: 'failed', errorCode: 'OA_INVOICE_ADMISSION_REJECTED' });
      else if (mode !== 'save-uncertain') {
        f.state.finishStepWithReceipts(workflow.claim, 'invoice.0.save', mode === 'save-ambiguous' ? ['5001', '5002'] : ['5001']);
        if (mode === 'verified-wrong-id' || mode === 'verified-failed') {
          f.state.startStep(workflow.claim, 'invoice.0.verified');
          f.state.finishStep(workflow.claim, 'invoice.0.verified', mode === 'verified-failed'
            ? { status: 'failed', errorCode: 'OA_INVOICE_FACT_MISMATCH' } : { status: 'succeeded', objectId: '5002' });
        }
      }
    }
    f.state.finishExecution(workflow.claim, { status: 'uncertain', objectId: target, errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
    f.state.markExpenseResourcesUncertain(app, workflow.id, target);
    const before = f.state.getExecution(workflow.scope, { executionId: workflow.id });
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), false, mode);
    assert.deepEqual(f.state.getExecution(workflow.scope, { executionId: workflow.id }), before);
    const other = f.begin();
    assert.throws(() => f.state.claimExpenseResources(app, other.id, secondTarget, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' }, mode);
  }
});

test('unlinked cleanup permits a rejected preview, a definitely undispatched save or a uniquely saved and verified invoice', t => {
  for (const mode of ['preview-rejected', 'save-not-dispatched', 'save-verified'] as const) {
    const f = fixture(t), workflow = f.begin('oa.expense.draft');
    f.state.startStep(workflow.claim, 'workflow-create');
    f.state.finishStep(workflow.claim, 'workflow-create', { status: 'succeeded', objectId: target });
    f.state.claimExpenseResources(app, workflow.id, target, [invoice()]);
    f.state.startStep(workflow.claim, 'invoice.0.upload');
    f.state.finishStepWithReceipts(workflow.claim, 'invoice.0.upload', ['image-1']);
    f.state.startStep(workflow.claim, 'invoice.0.preview');
    f.state.finishStep(workflow.claim, 'invoice.0.preview', mode === 'preview-rejected'
      ? { status: 'failed', errorCode: 'OA_INVOICE_ADMISSION_REJECTED' } : { status: 'succeeded', objectId: 'image-1' });
    if (mode !== 'preview-rejected') {
      f.state.startStep(workflow.claim, 'invoice.0.save');
      if (mode === 'save-not-dispatched') f.state.finishStep(workflow.claim, 'invoice.0.save', { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
      else {
        f.state.finishStepWithReceipts(workflow.claim, 'invoice.0.save', ['5001']);
        f.state.startStep(workflow.claim, 'invoice.0.verified');
        f.state.finishStep(workflow.claim, 'invoice.0.verified', { status: 'succeeded', objectId: '5001' });
      }
    }
    f.state.finishExecution(workflow.claim, { status: 'uncertain', objectId: target, errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
    f.state.markExpenseResourcesUncertain(app, workflow.id, target);
    const before = f.state.getExecution(workflow.scope, { executionId: workflow.id });
    assert.equal(f.state.releaseUnlinkedExpenseWorkflow(app, workflow.id, target), true, mode);
    assert.deepEqual(f.state.getExecution(workflow.scope, { executionId: workflow.id }), before);
    const other = f.begin(); f.state.claimExpenseResources(app, other.id, secondTarget, [invoice()]);
  }
});

for (const version of [3, 4]) test(`v${version} to current schema preserves historical execution rows and introduces only empty financial safeguards`, t => {
  const f = fixture(t), old = f.begin(); f.state.finishExecution(old.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' }); f.state.close();
  const file = join(f.directory, 'state.sqlite3'), db = new Database(file);
  db.exec('DROP TABLE legacy_oa_execution; DROP TABLE expense_resource_claim;'); if (version === 3) db.exec('ALTER TABLE execution DROP COLUMN recovery_binding;');
  db.pragma(`user_version = ${version}`); db.pragma('journal_mode = DELETE');
  const before = db.prepare('SELECT * FROM execution').all(); db.close(); const bytes = readFileSync(file);
  assert.throws(() => new LocalState(f.directory, { readOnly: true }), { code: 'STATE_SCHEMA_UPGRADE_REQUIRED' }); assert.deepEqual(readFileSync(file), bytes);
  const upgraded = f.open(), inspect = new Database(file, { readonly: true });
  try {
    assert.equal(inspect.pragma('user_version', { simple: true }), currentStateSchemaVersion);
    assert.deepEqual(inspect.prepare('SELECT * FROM execution').all(), version === 3 ? before.map(row => ({ ...(row as object), recovery_binding: null })) : before);
    assert.deepEqual(inspect.prepare('SELECT * FROM expense_resource_claim').all(), []);
  } finally { inspect.close(); }
  assert.equal(upgraded.getExecution(old.scope, { executionId: old.id })?.errorCode, 'WRITE_NOT_DISPATCHED');
});

test('a blocked v4 migration atomically rolls back its table, index, version and existing records', t => {
  const f = fixture(t); f.begin(); f.state.close();
  const file = join(f.directory, 'state.sqlite3'), db = new Database(file); db.exec('DROP TABLE legacy_oa_execution; DROP TABLE expense_resource_claim; PRAGMA user_version = 4;'); db.pragma('journal_mode = DELETE');
  const schema = db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(), rows = db.prepare('SELECT * FROM execution').all();
  db.exec('BEGIN'); db.prepare('SELECT * FROM execution').all();
  try { assert.throws(() => new LocalState(f.directory, { busyTimeoutMs: 20 }), { code: 'STATE_UNAVAILABLE' }); } finally { db.exec('ROLLBACK'); db.close(); }
  const inspect = new Database(file, { readonly: true });
  try { assert.equal(inspect.pragma('user_version', { simple: true }), 4); assert.deepEqual(inspect.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(), schema); assert.deepEqual(inspect.prepare('SELECT * FROM execution').all(), rows); } finally { inspect.close(); }
  f.open();
});

test('verified admission reservations transfer only to the same target and rollback as reserved, never linked', t => {
  const f = fixture(t), admitted = f.begin('oa.expense.invoice.save');
  f.state.claimExpenseResources(app, admitted.id, target, [invoice()]);
  f.state.startStep(admitted.claim, 'invoice-save'); f.state.finishStepWithReceipts(admitted.claim, 'invoice-save', ['20001']);
  f.state.startStep(admitted.claim, 'invoice-verified'); f.state.finishStep(admitted.claim, 'invoice-verified', { status: 'succeeded', objectId: '20001' });
  f.state.finishExecution(admitted.claim, { status: 'succeeded', objectId: '20001' });
  assert.ok(f.rows().every(row => row.phase === 'reserved'));
  assert.throws(() => f.state.assertInvoiceAdmissionAvailable(app, target, invoice().resourceKey), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  const otherTarget = f.begin('oa.expense.invoice.link');
  assert.throws(() => f.state.claimExpenseResources(app, otherTarget.id, secondTarget, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  for (const operation of ['oa.expense.invoice.link', 'oa.expense.complete']) {
    const next = f.begin(operation); f.state.claimExpenseResources(app, next.id, target, [invoice()]);
    f.state.finishExecution(next.claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' });
    assert.equal(f.state.releaseExpenseResources(app, next.id, target), true);
    assert.ok(f.rows().every(row => row.execution_id === admitted.id && row.phase === 'reserved' && row.previous_execution_id === null));
  }
});

test('unknown admission readback preserves historical uncertainty and enables a verified same-target handoff', t => {
  const f = fixture(t), admitted = f.begin('oa.expense.invoice.save');
  f.state.claimExpenseResources(app, admitted.id, target, [invoice()]);
  f.state.startStep(admitted.claim, 'invoice-save'); f.state.finishStepWithReceipts(admitted.claim, 'invoice-save', ['20001']);
  f.state.finishExecution(admitted.claim, { status: 'uncertain', objectId: '20001', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  f.state.markExpenseResourcesUncertain(app, admitted.id, target);
  assert.equal(f.state.releaseInvoiceAdmissionResources(app, admitted.id, target), false, 'Acknowledged but unverified save cannot release.');
  const next = f.begin('oa.expense.invoice.link');
  assert.throws(() => f.state.claimExpenseResources(app, next.id, target, [invoice()]), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.throws(() => f.state.confirmInvoiceAdmissionResources(app, admitted.id, target, '20002'), { code: 'STATE_TRANSITION_INVALID' });
  f.state.confirmInvoiceAdmissionResources(app, admitted.id, target, '20001');
  f.state.confirmInvoiceAdmissionResources(app, admitted.id, target, '20001');
  assert.equal(f.state.getExecution(admitted.scope, { executionId: admitted.id })!.status, 'uncertain');
  assert.equal(f.state.getExecution(admitted.scope, { executionId: admitted.id })!.steps.filter(step => step.stepId === 'invoice-verified').length, 1);
  f.state.claimExpenseResources(app, next.id, target, [invoice()]);
  f.state.startStep(next.claim, 'link-invoice-data'); f.state.finishStep(next.claim, 'link-invoice-data', { status: 'succeeded', objectId: target });
  f.state.confirmExpenseResources(app, next.id, target, 'linked');
  assert.ok(f.rows().every(row => row.execution_id === next.id && row.phase === 'linked'));
});

test('only known pre-save admission failures release and unknown upload or save stays reserved', t => {
  for (const stepName of [null, 'invoice-upload', 'invoice-save'] as const) {
    const f = fixture(t), admitted = f.begin('oa.expense.invoice.save'); f.state.claimExpenseResources(app, admitted.id, target, [invoice()]);
    if (stepName) f.state.startStep(admitted.claim, stepName);
    f.state.finishExecution(admitted.claim, { status: stepName ? 'uncertain' : 'failed', errorCode: stepName ? 'WRITE_EXECUTION_UNCERTAIN' : 'WRITE_NOT_DISPATCHED' });
    assert.equal(f.state.releaseInvoiceAdmissionResources(app, admitted.id, target), stepName === null);
    assert.equal(f.rows().length, stepName === null ? 0 : 2);
  }
  const f = fixture(t), admitted = f.begin('oa.expense.invoice.save'); f.state.claimExpenseResources(app, admitted.id, target, [invoice()]);
  f.state.startStep(admitted.claim, 'invoice-upload'); f.state.finishStepWithReceipts(admitted.claim, 'invoice-upload', ['upload:known']);
  f.state.finishExecution(admitted.claim, { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  assert.equal(f.state.releaseInvoiceAdmissionResources(app, admitted.id, target), true); assert.equal(f.rows().length, 0);
});

test('an OCR preview or lookup failure keeps the original under its task key and releases the draft for corrected material', t => {
  const original = { kind: 'invoice' as const, resourceKey: hashWriteInput(['invoice-original', 'a'.repeat(64)]) };
  for (const knownNumber of [false, true]) {
    const f = fixture(t), admission = f.begin('oa.expense.invoice.save');
    f.state.claimExpenseResources(app, admission.id, target, [original]);
    f.state.startStep(admission.claim, 'invoice-original-upload');
    f.state.finishStepWithReceipts(admission.claim, 'invoice-original-upload', ['upload:known']);
    f.state.startStep(admission.claim, 'invoice-preview');
    if (knownNumber) {
      f.state.finishStep(admission.claim, 'invoice-preview', { status: 'succeeded', objectId: 'b'.repeat(64) });
      assert.equal(f.state.reserveRecognizedInvoice(app, admission.id, target, original.resourceKey, invoice().resourceKey), null);
      assert.equal(f.rows().length, 3);
    }
    f.state.finishExecution(admission.claim, { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
    assert.equal(f.state.releaseInvoiceAdmissionResources(app, admission.id, target, original.resourceKey), true);
    assert.deepEqual(f.rows().map(row => [row.resource_key, row.phase]), [[original.resourceKey, 'uncertain']]);
    assert.throws(() => f.state.assertInvoiceAdmissionAvailable(app, target, original.resourceKey), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
    const correction = f.begin('oa.expense.invoice.save');
    f.state.claimExpenseResources(app, correction.id, target, [invoice()]);
  }
});

test('a lost OCR admission response keeps source, invoice number and draft reserved without expiry or key rotation', t => {
  const f = fixture(t), admission = f.begin('oa.expense.invoice.save');
  const original = { kind: 'invoice' as const, resourceKey: hashWriteInput(['invoice-original', 'a'.repeat(64)]) };
  f.state.claimExpenseResources(app, admission.id, target, [original]);
  f.state.startStep(admission.claim, 'invoice-original-upload');
  f.state.finishStepWithReceipts(admission.claim, 'invoice-original-upload', ['upload:known']);
  f.state.startStep(admission.claim, 'invoice-preview');
  f.state.finishStep(admission.claim, 'invoice-preview', { status: 'succeeded', objectId: 'b'.repeat(64) });
  f.state.reserveRecognizedInvoice(app, admission.id, target, original.resourceKey, invoice().resourceKey);
  f.state.startStep(admission.claim, 'invoice-save');
  f.state.finishExecution(admission.claim, { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
  assert.equal(f.state.releaseInvoiceAdmissionResources(app, admission.id, target, original.resourceKey), false);
  f.state.markExpenseResourcesUncertain(app, admission.id, target);
  f.advance(365 * 86400_000);
  assert.equal(f.rows().length, 3);
  assert.ok(f.rows().every(row => row.phase === 'uncertain'));
  for (const resource of [original, invoice()]) {
    assert.throws(() => f.state.assertInvoiceAdmissionAvailable(app, secondTarget, resource.resourceKey), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  }
});

test('later approvals reserve only the submitted request and restore its permanent first-submit claim', t => {
  const f = fixture(t);
  const submitted = f.begin('oa.workflow.submit');
  f.state.claimExpenseResources(app, submitted.id, target, [invoice()]);
  f.state.startStep(submitted.claim, 'submit-request');
  f.state.finishStep(submitted.claim, 'submit-request', { status: 'succeeded', objectId: target });
  f.state.confirmExpenseResources(app, submitted.id, target, 'submitted');
  f.state.finishExecution(submitted.claim, { status: 'succeeded', objectId: target });
  const original = f.rows();
  const approval = f.begin('oa.workflow.request.approve');
  f.state.claimExpenseResources(app, approval.id, target, []);
  const other = f.begin('oa.workflow.request.reject');
  assert.throws(() => f.state.claimExpenseResources(app, other.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  f.state.startStep(approval.claim, 'approve-request');
  f.state.finishStep(approval.claim, 'approve-request', { status: 'succeeded', objectId: target });
  f.state.releaseVerifiedDraftPatchResources(app, approval.id, target);
  f.state.finishExecution(approval.claim, { status: 'succeeded', objectId: target });
  assert.deepEqual(f.rows(), original);
  const patch = f.begin('oa.workflow.form.fill');
  assert.throws(() => f.state.claimExpenseResources(app, patch.id, target, []), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
});
