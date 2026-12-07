import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import type { ExpenseInvoiceInput } from '../src/compat/oa-expense/expense-invoice.js';
import { receptionExpenseFormId, receptionExpenseWorkflowId } from '../src/compat/oa-expense/reception-expense-fields.js';
import { withOaClient } from '../src/providers/oa/session.js';
import { snapshotOaAttachments } from '../src/providers/oa/attachments.js';
import { CliError } from '../src/runtime/errors.js';
import { deriveWriteScope, deriveRecoveryBinding, hashWriteInput, RecoveryError, TrackedExecution } from '../src/runtime/write-execution.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 120).toString('base64');
const appKey = 'SYNTHETIC_INVOICE_APP_KEY', appSecret = 'SYNTHETIC_INVOICE_APP_SECRET';
const accessToken = 'SYNTHETIC_INVOICE_ACCESS', refreshToken = 'SYNTHETIC_INVOICE_REFRESH', authorizationCode = 'SYNTHETIC_INVOICE_CODE';
const canary = 'PRIVATE_INVOICE_UPSTREAM_CANARY', buyer = '合成票据购买方';
const operatorId = '9007199254740993123', workflowId = '9007199254740993130', targetRequestId = '9007199254740993132';
const bindingRequestId = '9007199254740993131', infoId = '9007199254740993191', secondInfoId = '9007199254740993192';
const number = '12345678901234567890', date = '2026-05-18', totalAmount = '123.45';
const prefix = '/papi/openapi';
const routes = { authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`, detail: `${prefix}/api/fna/workflow/core/paService/v1/getWorkflowRequest`,
  upload: `${prefix}/api/inc/file/v1/uploadFileSpilit`, recognize: `${prefix}/api/inc/biz/v1/ocr`,
  query: `${prefix}/api/inc/biz/v1/sync`, get: `${prefix}/api/inc/biz/v1/get` };
interface CommandResult { code: number; stdout: string; stderr: string }
interface WireRequest { path: string; method: string | undefined; url: URL; body: string; headers: Record<string, string | string[] | undefined> }
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
function envelope(result: CommandResult, expectedCode = 0, expectFacts = false) {
  const privateValues = [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, canary];
  if (!expectFacts) privateValues.push(buyer, number);
  for (const secret of privateValues) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Invoice output leaked private inputs or upstream content');
  }
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, `${value.error?.code}: ${value.error?.message}`);
  assert.equal(value.ok, expectedCode === 0);
  return value;
}
function invoice(id: string, override: Record<string, unknown> = {}) {
  return { id: id === '0' ? 0 : rawNumber(id), number, modify_info: { del: 0 }, comm_info: { pro: { date, sreim: '0' },
    buyer: { company: buyer }, price: { total: rawNumber(totalAmount), treim: '0', zreim: '0.00' } }, private: canary, ...override };
}
async function setup(t: TestContext, requestId = targetRequestId, template?: ExpenseInvoiceInput['expenseType']) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-invoice-save-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'invoice.pdf'), bytes = '%PDF-1.7\nSynthetic invoice original\n%%EOF\n';
  await writeFile(file, bytes, { mode: 0o600 });
  const fact = (value: string) => ({ value, evidence: [{ page: 1, quote: value }] });
  const configured = template === 'home-travel' ? { workflowId: '1290510326722355255', formId: '1253331513746121491', bindingRequestId }
    : { workflowId, formId: expenseFormId, bindingRequestId };
  const binding = template === 'business-reception' ? { workflowId: receptionExpenseWorkflowId, formId: receptionExpenseFormId } : configured;
  const input: ExpenseInvoiceInput = { ...(template ? { expenseType: template } : {}), targetRequestId: requestId, material: { path: file,
    sha256: createHash('sha256').update(bytes).digest('hex'), kind: 'invoice', invoice: {
      format: 'cn-20-digit', currency: 'CNY', number: fact(number), date: fact(date), buyer: fact(buyer), totalAmount: fact(totalAmount),
    } } };
  const history: WireRequest[] = [];
  const controls = { canEdit: true, status: '待提交', submitted: false, wrongOwner: false, wrongForm: false, wrongWorkflow: false,
    existing: false, queryIncomplete: false, savedMismatch: false, nestedRejection: 0, outerRejection: 0,
    multiUpload: false, multiSave: false, loseUpload: false, loseSave: false, getFailure: false, getMismatch: false, holdSave: false };
  let savedIds: string[] = [], releaseSave: (() => void) | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost'), body = Buffer.concat(chunks).toString('utf8');
      history.push({ path: url.pathname, method: request.method, url, body, headers: request.headers });
      response.setHeader('Content-Type', 'application/json');
      const send = (payload: unknown) => response.end(JSON.stringify(payload));
      const data = (payload: unknown) => send({ message: { errcode: 0 }, data: payload, private: canary });
      if (url.pathname === routes.authorize) send({ errcode: 0, code: authorizationCode });
      else if (url.pathname === routes.token) send({ errcode: 0, accessToken, refreshToken, expires_in: 7200 });
      else {
        const authorized = url.pathname === routes.upload ? body.includes(accessToken)
          : url.pathname === routes.recognize ? JSON.parse(body).access_token === accessToken : url.searchParams.get('access_token') === accessToken;
        if (!authorized) { response.statusCode = 401; send({ errcode: 1, private: canary }); return; }
        if (url.pathname === routes.person) data({ current: 1, pageSize: 100, total: 1,
          data: [{ id: operatorId, username: '合成操作者', private: canary }] });
        else if (url.pathname === routes.detail) data({ workflowBaseInfo: { requestId: rawNumber(requestId),
          workflowId: rawNumber(controls.wrongWorkflow ? '9007199254740993198' : binding.workflowId),
          userId: controls.wrongOwner ? secondInfoId : operatorId, canEdit: controls.canEdit, flowStatus: { desc: controls.status } },
          formData: { formId: controls.wrongForm ? '9007199254740993199' : binding.formId }, workflowRequestLogs: controls.submitted ? [{ logType: 'SUBMIT' }] : [] });
        else if (url.pathname === routes.query) {
          const ids = controls.existing ? [infoId] : savedIds;
          data({ total: controls.queryIncomplete ? 2 : ids.length, infos: ids.map(id => invoice(id)) });
        } else if (url.pathname === routes.upload) {
          if (controls.loseUpload) response.destroy();
          else data({ id: 'upload:one', ids: controls.multiUpload ? ['upload:one', 'upload:two'] : ['upload:one'], fileType: 'pdf', ocrMap: '{"synthetic":true}', private: canary });
        } else if (url.pathname === routes.recognize) {
          const parsed = JSON.parse(body) as { is_save: number };
          if (template === 'business-reception' && parsed.is_save === 1) {
            data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: invoice('0') }] });
            return;
          }
          assert.equal(parsed.is_save, 0); assert.equal(Object.hasOwn(parsed, 'is_sync'), false);
          {
            const reply = () => {
              if (controls.loseSave) { savedIds = [infoId]; response.destroy(); }
              else if (controls.outerRejection) send({ message: { errcode: controls.outerRejection, detail: canary },
                data: { infos: [{ ret: { ret: controls.outerRejection }, info: invoice(infoId) }] } });
              else if (controls.nestedRejection) data({ res_base: { ret: 0 }, infos: [{ ret: { ret: controls.nestedRejection }, info: invoice(infoId) }] });
              else { savedIds = controls.multiSave ? [infoId, secondInfoId] : [infoId]; data({ res_base: { ret: 0 }, infos: savedIds.map(id => ({ ret: { ret: 0 }, info: invoice(id, controls.savedMismatch ? { number: '99999999999999999999' } : {}) })) }); }
            };
            if (controls.holdSave) releaseSave = reply;
            else reply();
          }
        } else if (url.pathname === routes.get) {
          if (controls.getFailure) { response.statusCode = 503; send({ errcode: 1, private: canary }); }
          else data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: invoice(infoId, controls.getMismatch ? { number: '99999999999999999999' } : {}) }] });
        } else { response.statusCode = 404; send({ errcode: 1, private: canary }); }
      }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); server.closeAllConnections(); await closed; });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  await writeFile(join(home, 'config.json'), JSON.stringify({ schemaVersion: 1, defaultProfile: 'invoice', connections: { oa: {
    provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`, tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_INVOICE_APP_KEY', appSecretRef: 'env:OA_INVOICE_APP_SECRET',
    [template === 'home-travel' ? 'homeTravelExpense' : 'travelExpense']: configured,
  } }, profiles: { invoice: { connections: { oa: 'oa' } } } }), { mode: 0o600 });
  function run(args: string[], withoutCredentials = false): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, HOME: home, USERPROFILE: home,
          HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'), ...(withoutCredentials ? {} : {
            HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey, OA_INVOICE_APP_KEY: appKey, OA_INVOICE_APP_SECRET: appSecret }) },
        timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      }, (error, stdout, stderr) => { if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }); });
      child.stdin?.end();
    });
  }
  const direct = (key: string) => ['oa', 'expense', 'invoice', 'save', '--json', JSON.stringify(input), '--yes', '--idempotency-key', key];
  const prepare = async (key: string) => envelope(await run(['operations', 'prepare', 'oa.expense.invoice.save', '--json', JSON.stringify(input), '--idempotency-key', key]));
  const apply = (id: string) => ['operations', 'apply', id, '--json', JSON.stringify(input), '--yes'];
  const reconcile = (id: string) => ['operations', 'reconcile', id, '--json', JSON.stringify(input)];
  return { home, file, input, history, controls, run, direct, prepare, apply, reconcile,
    releaseSave: () => { assert.ok(releaseSave); releaseSave(); }, login: async () => { envelope(await run(['auth', 'login'])); } };
}
function writes(history: WireRequest[]) { return history.filter(request => [routes.upload, routes.recognize].includes(request.path)); }
function saves(history: WireRequest[]) { return history.filter(request => request.path === routes.recognize && JSON.parse(request.body).is_save === 0); }

/** Frozen dev.26 v1 format: compatibility fixtures must not use the new runner's protocol hash. */
async function legacyInvoice(f: Awaited<ReturnType<typeof setup>>, key: string, outcome: 'prepared' | 'succeeded' | 'unknown-save' | 'known-id') {
  const snapshot = (await snapshotOaAttachments([f.file]))[0]!;
  const context = { config: { configPath: join(f.home, 'config.json'), env: { HUAQING_STATE_HOME: join(f.home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey, OA_INVOICE_APP_KEY: appKey, OA_INVOICE_APP_SECRET: appSecret } },
    profile: 'invoice', signal: new AbortController().signal };
  return withOaClient(context, async client => {
    const scope = deriveWriteScope({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash,
      applicationScope: client.scope, operatorId });
    const contract = 'travel-invoice-personal-file-v1', protocolHash = 'de698a1fda47d6fda3dcd0cd28c2e48a3be367cd17bb7852c7205940a56b22c3';
    const target = client.profile.connection.travelExpense!;
    const fingerprint = hashWriteInput({ contract, protocolHash, sourceFlag: 13, target, targetRequestId, operatorId });
    const inputHash = hashWriteInput({ contract, protocolHash, sourceFlag: 13, value: f.input,
      facts: { number, date, buyer, totalAmount }, target, fingerprint,
      file: { path: snapshot.path, name: snapshot.name, byteLength: snapshot.byteLength, sha256: snapshot.sha256 } });
    const prepared = TrackedExecution.prepare(client.state, scope, { operation: 'oa.expense.invoice.save', operationVersion: fingerprint,
      inputHash, idempotencyKey: key, recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding,
        contextHash: client.profile.contextHash, operatorId }) }).execution;
    if (outcome === 'prepared') return prepared;
    try { return await TrackedExecution.apply(client.state, scope, { executionId: prepared.executionId, operation: prepared.operation,
      operationVersion: fingerprint, inputHash }, async tracker => {
      await tracker.stepReceipts('invoice-upload', async () => ['legacy-upload']);
      await tracker.step('invoice-preview', async () => 'legacy-upload');
      await tracker.stepReceipts('invoice-save', async () => {
        if (outcome === 'unknown-save') throw new CliError('OA_HTTP_ERROR', 'Synthetic old lost save.', { exitCode: 5 });
        return [infoId];
      }, { primary: true });
      if (outcome === 'known-id') throw new CliError('OA_HTTP_ERROR', 'Synthetic old failed readback.', { exitCode: 5 });
      return infoId;
    }); } catch (error) { assert.ok(error instanceof RecoveryError);return error.summary; }
  });
}

test('legacy v1 successful invoice executions retain offline cache and status with their original digest', async t => {
  const f = await setup(t); await f.login();const old = await legacyInvoice(f, 'legacy-success', 'succeeded'), before = f.history.length;
  const cached = envelope(await f.run(f.direct('legacy-success')));
  assert.equal(cached.data.readback, 'cached');assert.equal(cached.data.infoId, infoId);assert.deepEqual(cached.data.execution, old);
  assert.deepEqual(envelope(await f.run(['operations', 'status', old.executionId], true)).data, old);
  assert.equal(f.history.length, before);
});

test('legacy v1 prepared invoice executions cannot dispatch using the new save protocol', async t => {
  const f = await setup(t);await f.login();const old = await legacyInvoice(f, 'legacy-prepared', 'prepared'), before = f.history.length;
  assert.equal(envelope(await f.run(f.apply(old.executionId)), 6).error.code, 'OA_EXPENSE_INVOICE_PLAN_CHANGED');
  assert.equal(envelope(await f.run(f.direct('legacy-prepared')), 6).error.code, 'OA_EXPENSE_INVOICE_PLAN_CHANGED');
  assert.equal(f.history.length, before);assert.equal(writes(f.history).length, 0);
});

test('legacy v1 unknown saves never replay and known saved IDs remain readable through reconcile', async t => {
  const f = await setup(t);await f.login();const unknown = await legacyInvoice(f, 'legacy-unknown', 'unknown-save'), before = f.history.length;
  assert.equal(envelope(await f.run(f.direct('legacy-unknown')), 11).data.executionId, unknown.executionId);
  envelope(await f.run(f.reconcile(unknown.executionId)), 11);assert.equal(f.history.length, before);
  const known = await legacyInvoice(f, 'legacy-known-id', 'known-id');f.controls.existing = true;
  const observed = envelope(await f.run(f.reconcile(known.executionId)));
  assert.equal(observed.data.readback, 'live');assert.equal(observed.data.infoId, infoId);
  assert.equal(observed.data.execution.status, 'uncertain');assert.equal(writes(f.history).length, 0);
});

test('invoice admission requires confirmation and key; dry-run remains offline without claiming byte verification', async t => {
  const f = await setup(t);
  const args = ['oa', 'expense', 'invoice', 'save', '--json', JSON.stringify(f.input)];
  assert.equal(envelope(await f.run([...args, '--idempotency-key', 'no-confirm']), 10).error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(envelope(await f.run([...args, '--yes']), 2).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  f.input.material.path = join(f.home, 'not-present.pdf');
  const preview = envelope(await f.run(['oa', 'expense', 'invoice', 'save', '--json', JSON.stringify(f.input), '--dry-run']));
  assert.deepEqual({ saved: preview.data.invoiceSaved, linked: preview.data.linkedToDraft, facts: preview.data.factsMatched,
    readback: preview.data.readback, dryRun: preview.data.dryRun, execution: preview.data.execution },
  { saved: false, linked: false, facts: null, readback: 'not-run', dryRun: true, execution: null });
  assert.equal(f.history.length, 0);
});

test('invoice admission rejects an editable template reference before any OA request', async t => {
  const f = await setup(t, bindingRequestId); await f.login();
  const before = f.history.length;
  const prepare = ['operations', 'prepare', 'oa.expense.invoice.save', '--json', JSON.stringify(f.input), '--idempotency-key', 'reference-prepare'];
  for (const args of [prepare, f.direct('reference-direct')]) {
    assert.equal(envelope(await f.run(args), 6).error.code, 'OA_WORKFLOW_REFERENCE_TARGET');
  }
  assert.equal(f.history.length, before);
  assert.equal(writes(f.history).length, 0);
});

test('home admission prepares and recovers one saved entity without a travel binding or form update', async t => {
  const f = await setup(t, targetRequestId, 'home-travel'); await f.login();
  const prepared = await f.prepare('home-admission');
  const id = prepared.data.execution.executionId;
  const saved = envelope(await f.run(f.apply(id))).data;
  assert.equal(saved.infoId, infoId); assert.equal(saved.linkedToDraft, false);
  assert.equal(envelope(await f.run(f.reconcile(id))).data.readback, 'live');
  assert.equal(saves(f.history).length, 1);
});

test('business reception admission saves the original PDF only for the explicitly selected editable owned draft', async t => {
  const f = await setup(t, targetRequestId, 'business-reception'); await f.login();
  const { path, sha256 } = f.input.material;
  const reception = { expenseType: 'business-reception', targetRequestId, material: { kind: 'invoice', source: 'oa-ocr', path, sha256 } };
  const run = (value: unknown, key: string) => f.run(['oa', 'expense', 'invoice', 'save', '--json', JSON.stringify(value),
    '--yes', '--idempotency-key', key]);
  assert.equal(envelope(await run({ targetRequestId, material: f.input.material }, 'reception-untagged'), 6).error.code,
    'OA_EXPENSE_INVOICE_TARGET_INVALID');
  for (const control of ['wrongWorkflow', 'wrongForm', 'wrongOwner'] as const) {
    f.controls[control] = true;
    assert.equal(envelope(await run(reception, 'reception-' + control), 6).error.code, 'OA_EXPENSE_INVOICE_TARGET_INVALID');
    f.controls[control] = false;
  }
  f.controls.canEdit = false;
  assert.equal(envelope(await run(reception, 'reception-readonly'), 6).error.code, 'OA_EXPENSE_INVOICE_TARGET_INVALID');
  f.controls.canEdit = true;
  assert.equal(writes(f.history).length, 0);

  const saved = envelope(await run(reception, 'reception-original'), 0, true).data;
  assert.equal(saved.infoId, infoId);
  assert.equal(saved.readback, 'live');
  assert.equal(saved.linkedToDraft, false);
  assert.deepEqual(saved.facts, { number, date, buyer, totalAmount });
  assert.equal(f.history.filter(request => request.path === routes.upload).length, 1);
  assert.deepEqual(f.history.filter(request => request.path === routes.recognize).map(request => JSON.parse(request.body).is_save), [1, 0]);
});

test('prepare is read-only; apply admits one entity with exact protocol and never modifies its target draft', async t => {
  const f = await setup(t); await f.login();
  const prepared = await f.prepare('prepared'), executionId = prepared.data.execution.executionId as string;
  assert.equal(prepared.data.execution.operation, 'oa.expense.invoice.save');
  assert.equal(prepared.data.execution.status, 'prepared');
  assert.equal(prepared.data.invoiceSaved, false); assert.equal(writes(f.history).length, 0);
  const before = f.history.length;
  assert.equal(envelope(await f.run(['operations', 'status', executionId], true)).data.status, 'prepared');
  envelope(await f.run(['operations', 'apply', executionId, '--json', JSON.stringify(f.input)]), 10);
  assert.equal(f.history.length, before);
  const applied = envelope(await f.run(f.apply(executionId)));
  assert.equal(applied.data.infoId, infoId); assert.equal(applied.data.targetRequestId, targetRequestId);
  assert.equal(applied.data.execution.status, 'succeeded'); assert.equal(applied.data.invoiceSaved, true);
  assert.equal(applied.data.linkedToDraft, false); assert.equal(applied.data.readback, 'live'); assert.equal(applied.data.factsMatched, true);
  assert.equal(applied.data.eligibility, 'unknown'); assert.equal(applied.data.authenticityVerified, false);
  assert.deepEqual(f.history.slice(before).map(request => request.path), [routes.person, routes.detail, routes.query,
    routes.upload, routes.recognize, routes.get, routes.query]);
  const upload = f.history.find(request => request.path === routes.upload)!;
  assert.equal(upload.url.search, ''); assert.match(upload.body, /name="access_token"\r\n\r\nSYNTHETIC_INVOICE_ACCESS/);
  assert.match(upload.body, new RegExp(`name="userid"\\r\\n\\r\\n${operatorId}`)); assert.ok(upload.body.includes('%PDF-1.7'));
  const recognized = f.history.filter(request => request.path === routes.recognize);
  assert.equal(recognized.length, 1);
  recognized.forEach(request => {
    assert.equal(request.method, 'POST'); assert.equal(request.url.search, '');
    assert.equal(request.headers.tenantkey, 'fixture-tenant');
    assert.deepEqual(JSON.parse(request.body), { access_token: accessToken, userid: operatorId, image_index: 'upload:one',
      fileTypeStr: 'pdf', ocrMap: '{"synthetic":true}', operate_type: 0, is_save: 0, flag: 13 });
  });
  for (const request of f.history.filter(request => [routes.query, routes.get].includes(request.path))) {
    assert.equal(request.url.searchParams.get('userid'), operatorId); assert.equal(JSON.parse(request.body).userid, operatorId);
    assert.equal(request.headers.tenantkey, 'fixture-tenant');
  }
  assert.equal(saves(f.history).length, 1);
  assert.equal(f.history.some(request => /doCreateRequest|doSubmit|updateWorkflowRequest/u.test(request.path)), false);
});

test('successful direct/API duplicates and changed facts or source bytes make zero remote requests', async t => {
  const f = await setup(t); await f.login();
  const first = envelope(await f.run(f.direct('cached'))), before = f.history.length;
  const duplicate = envelope(await f.run(['api', 'call', 'oa.expense.invoice.save', '--json', JSON.stringify(f.input), '--yes', '--idempotency-key', 'cached']));
  assert.equal(duplicate.data.readback, 'cached'); assert.equal(duplicate.data.factsMatched, null);
  assert.deepEqual(duplicate.data.execution, first.data.execution); assert.equal(f.history.length, before);
  f.input.material.invoice!.date = { value: '2026-05-19', evidence: [{ page: 1, quote: '2026-05-19' }] };
  assert.equal(envelope(await f.run(f.direct('cached')), 6).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.history.length, before);
  f.input.material.invoice!.date = { value: date, evidence: [{ page: 1, quote: date }] };
  await writeFile(f.file, '%PDF-1.7\nChanged original\n%%EOF\n');
  assert.equal(envelope(await f.run(f.direct('cached')), 6).error.code, 'OA_MATERIAL_SOURCE_MISMATCH');
  assert.equal(f.history.length, before);
});

for (const condition of ['canEdit', 'status', 'submitted', 'wrongOwner', 'wrongForm', 'existing', 'queryIncomplete'] as const) {
  test(`invoice preflight refuses ${condition} without uploading or recognizing`, async t => {
    const f = await setup(t); await f.login();
    if (condition === 'canEdit') f.controls.canEdit = false;
    else if (condition === 'status') f.controls.status = '审批中';
    else f.controls[condition] = true;
    envelope(await f.run(f.direct(`reject-${condition}`)), 6);
    assert.equal(writes(f.history).length, 0);
  });
}

test('apply rechecks target editability after preparation and fails before dispatch', async t => {
  const f = await setup(t); await f.login();
  const prepared = await f.prepare('changed-target'); f.controls.canEdit = false;
  assert.equal(envelope(await f.run(f.apply(prepared.data.execution.executionId)), 6).error.code, 'OA_EXPENSE_INVOICE_TARGET_INVALID');
  assert.equal(writes(f.history).length, 0);
  assert.equal(envelope(await f.run(['operations', 'status', prepared.data.execution.executionId], true)).data.status, 'failed');
});

test('post-save fact mismatch keeps its real receipt unresolved and cannot be replayed', async t => {
  const f = await setup(t); await f.login(); f.controls.savedMismatch = true;
  const failed = envelope(await f.run(f.direct('saved-mismatch')), 11), before = f.history.length;
  assert.equal(failed.data.objectId, infoId); assert.equal(saves(f.history).length, 1);
  assert.equal(failed.data.failureCode, 'OA_INVOICE_FACT_MISMATCH');
  assert.ok(failed.data.steps.some((step: { objectId: string }) => step.objectId === 'upload:one'));
  assert.equal(envelope(await f.run(f.direct('saved-mismatch')), 11).data.executionId, failed.data.executionId);
  assert.equal(f.history.length, before);
});

for (const nestedRejection of [1686, 1705, 2059]) {
  test(`nested admission failure ${nestedRejection} does not claim the included entity ID`, async t => {
    const f = await setup(t); await f.login(); f.controls.nestedRejection = nestedRejection;
    const failed = envelope(await f.run(f.direct(`reject-${nestedRejection}`)), 11);
    assert.equal(failed.data.failureCode, nestedRejection === 1686 ? 'OA_INVOICE_ALREADY_ADDED' : nestedRejection === 1705 ? 'OA_INVOICE_DUPLICATE' : 'OA_INVOICE_POLICY_REJECTED');
    assert.equal(failed.data.objectId, null);
    assert.equal(failed.data.steps.some((step: { objectId: string }) => step.objectId === infoId), false);
    assert.equal(f.history.some(request => request.path === routes.get), false); assert.equal(saves(f.history).length, 1);
  });
}

test('2069 with only an upload receipt directs the caller to stop and preserves the original execution', async t => {
  const f = await setup(t); await f.login(); f.controls.nestedRejection = 2069;
  const failed = envelope(await f.run(f.direct('policy-2069')), 11), before = f.history.length;
  assert.equal(failed.error.retryable, false);
  assert.match(failed.error.hint, /operations status/u);
  assert.match(failed.error.hint, /oa invoice \+match/u);
  assert.match(failed.error.hint, /不要重传/u);
  assert.deepEqual(failed.data.upstreamError, { code: '2069', stage: 'invoice-save' });
  assert.equal(failed.data.objectId, null);
  assert.ok(failed.data.steps.some((step: { stepId: string; objectId: string }) => step.stepId === 'invoice-upload.receipt.0' && step.objectId === 'upload:one'));
  const executionId = failed.data.executionId;
  assert.deepEqual(envelope(await f.run(['operations', 'status', executionId], true)).data, failed.data);
  assert.equal(envelope(await f.run(f.reconcile(executionId)), 11).data.executionId, executionId);
  assert.equal(envelope(await f.run(f.direct('other-key')), 6).error.code, 'OA_EXPENSE_RESOURCE_CONFLICT');
  assert.equal(f.history.length, before);
});

test('production-shaped 1686 outer and item rejection is durable and never adopts or replays the returned ID', async t => {
  const f = await setup(t); await f.login(); f.controls.outerRejection = 1686;
  const failed = envelope(await f.run(f.direct('outer-1686')), 11), before = f.history.length;
  assert.equal(failed.data.failureCode, 'OA_INVOICE_ALREADY_ADDED'); assert.equal(failed.data.objectId, null);
  assert.equal(failed.data.steps.some((step: { objectId: string }) => step.objectId === infoId), false);
  const status = envelope(await f.run(['operations', 'status', failed.data.executionId], true));
  assert.equal(status.data.failureCode, 'OA_INVOICE_ALREADY_ADDED');
  assert.equal(envelope(await f.run(f.direct('outer-1686')), 11).data.executionId, failed.data.executionId);
  assert.equal(f.history.length, before); assert.equal(saves(f.history).length, 1);
});

for (const multiple of ['multiUpload', 'multiSave'] as const) {
  test(`${multiple} preserves every known receipt and refuses ambiguous single-invoice success`, async t => {
    const f = await setup(t); await f.login(); f.controls[multiple] = true;
    const failed = envelope(await f.run(f.direct(multiple)), 11), before = f.history.length;
    assert.equal(failed.data.objectId, null);
    const ids = new Set(failed.data.steps.map((step: { objectId: string | null }) => step.objectId));
    for (const id of multiple === 'multiUpload' ? ['upload:one', 'upload:two'] : [infoId, secondInfoId]) assert.ok(ids.has(id));
    assert.equal(saves(f.history).length, multiple === 'multiUpload' ? 0 : 1);
    envelope(await f.run(f.direct(multiple)), 11); assert.equal(f.history.length, before);
    const status = envelope(await f.run(['operations', 'status', failed.data.executionId], true));
    assert.deepEqual(status.data.steps, failed.data.steps); assert.equal(status.data.objectId, null);
  });
}

for (const condition of ['getFailure', 'getMismatch'] as const) {
  test(`${condition} retains the saved ID; reconcile reads only even after the target was submitted`, async t => {
    const f = await setup(t); await f.login(); f.controls[condition] = true;
    const failed = envelope(await f.run(f.direct(condition)), 11), executionId = failed.data.executionId as string;
    assert.equal(failed.data.objectId, infoId); assert.equal(saves(f.history).length, 1);
    const before = f.history.length; envelope(await f.run(f.direct(condition)), 11); assert.equal(f.history.length, before);
    const failedRead = envelope(await f.run(f.reconcile(executionId)), 11);
    assert.equal(failedRead.data.objectId, infoId); assert.equal(failedRead.data.status, 'uncertain');
    f.controls[condition] = false; f.controls.canEdit = false; f.controls.status = '审批中'; f.controls.submitted = true;
    const beforeReconcile = f.history.length;
    const observed = envelope(await f.run(f.reconcile(executionId)));
    assert.equal(observed.data.invoiceSaved, true); assert.equal(observed.data.infoId, infoId);
    assert.equal(observed.data.readback, 'live'); assert.equal(observed.data.execution.status, 'uncertain'); assert.equal(observed.data.linkedToDraft, false);
    assert.deepEqual(f.history.slice(beforeReconcile).map(request => request.path), [routes.person, routes.get, routes.query]);
    assert.equal(saves(f.history).length, 1);
    assert.equal(envelope(await f.run(['operations', 'status', executionId], true)).data.status, 'uncertain');
  });
}

for (const condition of ['loseUpload', 'loseSave'] as const) {
  test(`${condition} returns uncertain without replay or guessing a lost entity ID`, async t => {
    const f = await setup(t); await f.login(); f.controls[condition] = true;
    const failed = envelope(await f.run(f.direct(condition)), 11), before = f.history.length;
    assert.equal(failed.data.objectId, null); assert.equal(failed.error.retryable, false);
    envelope(await f.run(f.direct(condition)), 11); envelope(await f.run(f.reconcile(failed.data.executionId)), 11);
    assert.equal(f.history.length, before); assert.equal(saves(f.history).length, condition === 'loseSave' ? 1 : 0);
  });
}

async function waitFor(check: () => boolean) { const end = performance.now() + 5000; while (!check()) {
  if (performance.now() > end) assert.fail('Synthetic request did not arrive within the bounded deadline');
  await new Promise(resolve => setTimeout(resolve, 10));
} }
test('concurrent apply claims once and the losing caller makes no extra remote request', { timeout: 20_000 }, async t => {
  const f = await setup(t); await f.login(); const prepared = await f.prepare('concurrent');
  const executionId = prepared.data.execution.executionId as string; f.controls.holdSave = true;
  const first = f.run(f.apply(executionId)); await waitFor(() => saves(f.history).length === 1);
  const before = f.history.length;
  const losing = envelope(await f.run(f.apply(executionId)), 11); assert.equal(losing.data.executionId, executionId);
  assert.equal(f.history.length, before); f.releaseSave();
  assert.equal(envelope(await first).data.execution.status, 'succeeded');
  assert.equal(saves(f.history).length, 1); assert.equal(f.history.filter(request => request.path === routes.upload).length, 1);
});
