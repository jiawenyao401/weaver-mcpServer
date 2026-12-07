import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { runExpenseInvoiceVerify, type ExpenseInvoiceVerifyInput } from '../src/compat/oa-expense/expense-invoice-verify.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import type { ExecutionContext } from '../src/runtime/execute.js';
import { LocalState } from '../src/runtime/state.js';
import { hashWriteInput, RecoveryError } from '../src/runtime/write-execution.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { receptionExpenseFormId, receptionExpenseWorkflowId } from '../src/compat/oa-expense/reception-expense-fields.js';

const actor = '9007199254740993123', entity = '9007199254740993124', target = '9007199254740993125', workflow = '9007199254740993126';
const input: ExpenseInvoiceVerifyInput = { targetRequestId: target, invoice: { infoId: entity, number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic buyer', totalAmount: '10.00' } };
const TOKEN = 'SYNTHETIC_VERIFY_TOKEN', SECRET = 'PRIVATE_VERIFY_RESPONSE';
async function fixture(t: TestContext, template?: ExpenseInvoiceVerifyInput['expenseType']) {
  const configured = template === 'home-travel' ? { workflowId: '1290510326722355255', formId: '1253331513746121491' }
    : { workflowId: workflow, formId: expenseFormId };
  const binding = template === 'business-reception' ? { workflowId: receptionExpenseWorkflowId, formId: receptionExpenseFormId } : configured;
  const home = await mkdtemp(join(tmpdir(), 'huaqing-invoice-verify-')); t.after(() => rm(home, { recursive: true, force: true }));
  const controls = { valid: false, loseResponse: false, rejection: 0, wrongReplyId: false, persistVerdict: true, canEdit: true,
    targetSubmitted: false, wrongWorkflow: false, wrongForm: false, wrongOwner: false };
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'verify', profiles: { verify: { connections: { oa: 'oa' } } }, connections: { oa: {
    provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'test-tenant', corpId: 'fixture-corp',
    appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
    [template === 'home-travel' ? 'homeTravelExpense' : 'travelExpense']: { ...configured, bindingRequestId: '17' },
  } } }), { mode: 0o600 });
  const calls: { path: string; body: string; url: URL; headers: Headers }[] = [];
  const info = () => ({ id: entity, number: input.invoice.number, comm_info: { pro: { date: input.invoice.date, valid: controls.valid, sreim: 0 },
    buyer: { company: input.invoice.buyer }, price: { total: '10.00', treim: '0', zreim: '0.00' } }, modify_info: { del: 0 }, private: SECRET });
  t.mock.method(globalThis, 'fetch', async (value: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(value)), path = url.pathname.slice('/papi/openapi'.length), body = String(init.body ?? '');
    calls.push({ path, body, url, headers: new Headers(init.headers) });
    const result = (data: unknown) => Response.json({ message: { errcode: 0 }, data, private: SECRET });
    if (path === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_VERIFY_CODE' });
    if (path === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: TOKEN, refreshToken: 'SYNTHETIC_VERIFY_REFRESH', expires_in: 7200 });
    if (path === '/api/hrm/restful/queryEmployee') return result({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'Synthetic operator' }] });
    if (path === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') return result({ workflowBaseInfo: { requestId: target,
      workflowId: controls.wrongWorkflow ? '55' : binding.workflowId, userId: controls.wrongOwner ? '78' : actor,
      canEdit: controls.canEdit, flowStatus: { code: controls.targetSubmitted ? '1' : '6', desc: controls.targetSubmitted ? '审批中' : '待提交' } },
      formData: { formId: controls.wrongForm ? '29' : binding.formId }, workflowRequestLogs: controls.targetSubmitted ? [{ logType: 'SUBMIT' }] : [] });
    if (path === '/api/inc/biz/v1/sync') return result({ total: 1, infos: [info()] });
    if (path === '/api/inc/biz/v1/get') return result({ infos: [{ ret: { ret: 0 }, info: info() }] });
    if (path === '/sapi/inc/biz/v1/valid') {
      assert.equal(url.search, ''); assert.equal(new Headers(init.headers).get('tenantKey'), 'test-tenant');
      assert.ok(body.includes(`"userid":${actor}`));
      const parsed = JSON.parse(body); assert.equal(parsed.access_token, TOKEN); assert.equal(parsed.info.id, entity);
      assert.equal(parsed.flag, 100); assert.equal(parsed.is_cut, 0); assert.equal(parsed.is_save, 0);
      if (controls.rejection) return Response.json({ message: { errcode: controls.rejection, errmsg: SECRET } });
      if (controls.persistVerdict) controls.valid = true;
      if (controls.loseResponse) throw Error('Synthetic lost response');
      return result({ info: { id: controls.wrongReplyId ? '19' : entity, comm_info: { pro: { valid: controls.valid } }, private: SECRET } });
    }
    throw Error('Unexpected fixed-route request');
  });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 77).toString('base64'), APP_KEY: 'SYNTHETIC_APP_KEY', APP_SECRET: 'SYNTHETIC_APP_SECRET' } },
    profile: 'verify', signal: new AbortController().signal, timeoutMs: 3000 };
  await runOaAuth('login', context); calls.length = 0;
  const direct = (key: string, options = {}) => runExpenseInvoiceVerify('direct', input, { ...context, execution: { confirm: true, idempotencyKey: key, ...options } });
  return { home, controls, calls, context, direct };
}
function recovery(error: unknown): error is RecoveryError {
  assert.ok(error instanceof RecoveryError); assert.equal(error.exitCode, 11); assert.equal(error.retryable, false);
  assert.equal(JSON.stringify(error).includes(SECRET), false); return true;
}

test('home verification reuses the checked verdict in its own template', async t => {
  const f = await fixture(t, 'home-travel'), value = { ...input, expenseType: 'home-travel' as const };
  const context = { ...f.context, execution: { confirm: true, idempotencyKey: 'home-verification' } };
  const verified = await runExpenseInvoiceVerify('direct', value, context);
  assert.equal(verified.authenticityVerified, true);
  assert.equal((await runExpenseInvoiceVerify('reconcile', value, f.context, verified.execution!.executionId)).authenticityVerified, true);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
  await assert.rejects(runExpenseInvoiceVerify('direct', input, context), { code: 'OA_EXPENSE_BINDING_REQUIRED' });
});

test('reception verification only consumes quota for the selected editable owned invoice draft', async t => {
  const f = await fixture(t, 'business-reception');
  const value = { ...input, expenseType: 'business-reception' as const };
  const confirm = (idempotencyKey: string) => ({ ...f.context, execution: { confirm: true, idempotencyKey } });
  await assert.rejects(runExpenseInvoiceVerify('direct', input, confirm('untagged')), { code: 'OA_EXPENSE_INVOICE_VERIFY_TARGET_INVALID' });
  for (const control of ['wrongWorkflow', 'wrongForm', 'wrongOwner', 'targetSubmitted'] as const) {
    f.controls[control] = true;
    await assert.rejects(runExpenseInvoiceVerify('direct', value, confirm(control)), { code: 'OA_EXPENSE_INVOICE_VERIFY_TARGET_INVALID' });
    f.controls[control] = false;
  }
  assert.equal(f.calls.some(call => call.path.endsWith('/valid')), false);
  const verified = await runExpenseInvoiceVerify('direct', value, confirm('reception-invoice'));
  assert.equal(verified.authenticityVerified, true);
  assert.equal(verified.targetRequestId, target);
  assert.equal(verified.infoId, entity);
  const reconciled = await runExpenseInvoiceVerify('reconcile', value, f.context, verified.execution!.executionId);
  assert.equal(reconciled.authenticityVerified, true);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
});

test('verification prepare reads only; apply verifies one known entity then uses strict fresh OA flags', async t => {
  const f = await fixture(t);
  const prepared = await runExpenseInvoiceVerify('prepare', input, { ...f.context, execution: { idempotencyKey: 'prepare' } });
  assert.equal(prepared.verificationObserved, false); assert.equal(f.calls.some(call => call.path.endsWith('/valid')), false);
  const result = await runExpenseInvoiceVerify('apply', input, { ...f.context, execution: { confirm: true } }, prepared.execution!.executionId);
  assert.equal(result.verificationObserved, true); assert.equal(result.authenticityVerified, true); assert.equal(result.execution?.objectId, entity);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
  const before = f.calls.length; const cached = await f.direct('prepare'); assert.equal(cached.readback, 'cached'); assert.equal(f.calls.length, before);
});

test('confirmation, key, malformed facts and invalid target stop before the verification endpoint', async t => {
  const f = await fixture(t);
  await assert.rejects(runExpenseInvoiceVerify('direct', input, f.context), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(runExpenseInvoiceVerify('direct', input, { ...f.context, execution: { confirm: true } }), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
  await assert.rejects(runExpenseInvoiceVerify('direct', { ...input, invoice: { ...input.invoice, date: '2026-02-30' } }, f.context), { code: 'OA_EXPENSE_INVOICE_GUARD_INPUT_INVALID' });
  assert.equal(f.calls.length, 0); f.controls.canEdit = false;
  await assert.rejects(f.direct('blocked'), { code: 'OA_EXPENSE_INVOICE_VERIFY_TARGET_INVALID' });
  assert.equal(f.calls.some(call => call.path.endsWith('/valid')), false);
});

test('lost verification response retains original execution and reconciles by input ID without replay', async t => {
  const f = await fixture(t); f.controls.loseResponse = true;
  let failed: RecoveryError | undefined;
  try { await f.direct('lost'); } catch (error) { assert.ok(recovery(error)); failed = error; }
  assert.ok(failed); assert.equal(failed.summary.objectId, null);
  const before = f.calls.length; await assert.rejects(f.direct('lost'), recovery); assert.equal(f.calls.length, before);
  await assert.rejects(f.direct('another-key'), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
  f.controls.targetSubmitted = true;
  const observed = await runExpenseInvoiceVerify('reconcile', input, f.context, failed.summary.executionId);
  assert.equal(observed.verificationObserved, true); assert.equal(observed.execution?.status, 'uncertain');
  f.controls.targetSubmitted = false;
  const reused = await f.direct('confirmed-existing');
  assert.equal(reused.authenticityVerified, true); assert.equal(reused.readback, 'live');
  assert.deepEqual(reused.execution?.steps.map(step => step.stepId), ['observe-invoice-authenticity']);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
});

test('verification reconcile releases an expired claim only when no verification step started', async t => {
  const f = await fixture(t);
  const prepared = await runExpenseInvoiceVerify('prepare', input, { ...f.context, execution: { idempotencyKey: 'crashed' } });
  const executionId = prepared.execution!.executionId, directory = join(f.home, 'state'), db = new Database(join(directory, 'state.sqlite3'));
  try {
    const app = (db.prepare('SELECT scope FROM auth_binding LIMIT 1').get() as { scope: string }).scope;
    db.prepare("UPDATE execution SET status = 'dispatching', owner = 'crashed-owner', expires_at = ? WHERE id = ?").run(Date.now() - 300001, executionId);
    const claim = db.prepare("INSERT INTO expense_resource_claim(application_scope,resource_key,kind,execution_id,target_request_id,phase) VALUES (?,?,?,?,?,'reserved')");
    claim.run(app, hashWriteInput(['target', target]), 'target', executionId, target);
    claim.run(app, hashWriteInput(['invoice', input.invoice.number]), 'invoice', executionId, target);
  } finally { db.close(); }
  const before = f.calls.length;
  await assert.rejects(runExpenseInvoiceVerify('reconcile', input, f.context, executionId), { code: 'OA_INVOICE_VERIFICATION_NOT_DISPATCHED' });
  assert.equal(f.calls.length, before);
  const state = new LocalState(directory);
  try { assert.throws(() => state.startStep({ executionId, owner: 'crashed-owner' }, 'verify-invoice'), { code: 'STATE_TRANSITION_INVALID' }); }
  finally { state.close(); }
  assert.equal((await f.direct('after-crash')).authenticityVerified, true);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
});

for (const marker of [1674, 6022, 6028]) test(`verification ${marker} is never a successful draft downgrade or quota replay`, async t => {
  const f = await fixture(t); f.controls.rejection = marker;
  let failed: RecoveryError | undefined;
  try { await f.direct(`reject-${marker}`); } catch (error) { assert.ok(recovery(error)); failed = error; }
  assert.ok(failed); const before = f.calls.length; await assert.rejects(f.direct(`reject-${marker}`), recovery); assert.equal(f.calls.length, before);
  await assert.rejects(runExpenseInvoiceVerify('reconcile', input, f.context, failed.summary.executionId), recovery);
  assert.equal(f.calls.filter(call => call.path.endsWith('/valid')).length, 1);
});

test('wrong acknowledgement ID and a non-genuine result cannot report successful verification', async t => {
  for (const mode of ['wrong-id', 'invalid'] as const) {
    const f = await fixture(t); f.controls.wrongReplyId = mode === 'wrong-id'; f.controls.persistVerdict = mode !== 'invalid';
    let failed: RecoveryError | undefined;
    try { await f.direct(mode); } catch (error) { assert.ok(recovery(error)); failed = error; }
    assert.ok(failed); assert.equal(failed.summary.objectId, null);
    assert.equal(failed.summary.steps[0]?.status, 'uncertain');
  }
});
