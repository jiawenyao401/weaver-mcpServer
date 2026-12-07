import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expenseFormId, expenseFieldMappings, expenseApplicantOrganizationFields, buildExpenseForm, buildLegacyExpenseForm, validateExpenseInput, validateExpenseMetadata,
  type ExpenseForm, type ExpenseInput } from '../src/compat/oa-expense/expense-form.js';
import { OaBudget, loadOaProfile } from '../src/providers/oa/session.js';
import { snapshotOaAttachments } from '../src/providers/oa/attachments.js';
import { LocalState } from '../src/runtime/state.js';
import { deriveWriteScope, deriveRecoveryBinding, hashWriteInput } from '../src/runtime/write-execution.js';
import { syntheticDocx } from './fixtures/oa/word.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 119).toString('base64');
const appKey = 'SYNTHETIC_EXPENSE_APP_KEY';
const appSecret = 'SYNTHETIC_EXPENSE_APP_SECRET';
const accessToken = 'SYNTHETIC_EXPENSE_ACCESS';
const refreshToken = 'SYNTHETIC_EXPENSE_REFRESH';
const authorizationCode = 'SYNTHETIC_EXPENSE_CODE';
const canary = 'PRIVATE_EXPENSE_UPSTREAM_CANARY';
const operatorId = '9007199254740993123';
const travelerId = '9007199254740993124';
const departmentId = '9007199254740993125';
const subcompanyId = '9007199254740993126';
const travelerName = '合成被报销人';
const workflowId = '9007199254740993130';
const bindingRequestId = '9007199254740993131';
const createdRequestId = '9007199254740993132';
const prefix = '/papi/openapi';
const routes = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`, fields: `${prefix}/workflow/v2/getFieldById`,
  organization: `${prefix}/api/hrm/restful/queryOrg`,
  upload: `${prefix}/api/file/v2/common/upload`, create: `${prefix}/api/workflow/core/paService/v1/doCreateRequest`,
  detail: `${prefix}/api/fna/workflow/core/paService/v1/getWorkflowRequest`,
  creatable: `${prefix}/api/workflow/list/paService/v1/getCreateWorkflowList`,
};
interface CommandResult { code: number; stdout: string; stderr: string }
interface WireRequest { path: string; method: string | undefined; url: URL; body: string; headers: Record<string, string | string[] | undefined> }
function envelope(result: CommandResult, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, canary]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Expense output leaked an upstream secret or body');
  }
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, value.error?.code);
  assert.equal(value.ok, expectedCode === 0);
  return value;
}
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);

async function setup(t: TestContext, bindingVerification?: 'creatable-workflow', withReference = true) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-expense-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const files = [join(home, 'support.pdf'), join(home, 'application.pdf')];
  await Promise.all(files.map((path, index) => writeFile(path, `%PDF-1.7\nSynthetic material ${index}\n%%EOF\n`, { mode: 0o600 })));
  const input: ExpenseInput = { mode: 'incomplete', travelerName, applicationDate: '2026-11-07', reason: '合成客户拜访',
    destination: '合成目的地', travelDates: { start: '2026-05-18', end: '2026-05-21' },
    materials: [{ path: files[0]!, kind: 'support' }, { path: files[1]!, kind: 'support' }] };
  const history: WireRequest[] = [];
  const controls = { loseUpload: false, loseCreate: false, readbackFailure: false, holdCreate: false, travelerId, metadataRequired: false,
    departmentId: departmentId as string | null, subcompanyId,
    referenceRejected: false, creatableRejected: false, creatableWorkflows: [{ id: rawNumber(workflowId) }] as unknown[] };
  const metadata = { formId: expenseFormId, fields: [
    ...Object.values(expenseFieldMappings).map(field => ({ ...field, required: false, deleted: false })),
    ...Object.values(expenseApplicantOrganizationFields).map(field => ({ ...field, required: false, deleted: false })),
    { fieldId: '9007199254740993150', dataKey: 'syntheticMoney', componentKey: 'Money', subFormId: '-1', required: false, deleted: false },
  ] };
  let uploaded = 0;
  let saved: Record<string, unknown> | undefined;
  let releaseCreate: (() => void) | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const body = Buffer.concat(chunks).toString('utf8');
      history.push({ path: url.pathname, method: request.method, url, body, headers: request.headers });
      response.setHeader('Content-Type', 'application/json');
      const send = (payload: unknown) => response.end(JSON.stringify(payload));
      const data = (payload: unknown) => send({ message: { errcode: 0 }, data: payload, private: canary });
      if (url.pathname === routes.authorize) send({ errcode: 0, code: authorizationCode });
      else if (url.pathname === routes.token) send({ errcode: 0, accessToken, refreshToken, expires_in: 7200 });
      else if (url.searchParams.get('access_token') !== accessToken) { response.statusCode = 401; send({ errcode: 1, private: canary }); }
      else if (url.pathname === routes.person) {
        const query = JSON.parse(body) as { ids?: string[] };
        const resolvingOperator = query.ids !== undefined;
        data({ current: 1, pageSize: 100, total: 1, data: [{ id: resolvingOperator ? operatorId : controls.travelerId,
          username: resolvingOperator ? '合成操作者' : travelerName, private: canary,
          department: resolvingOperator ? controls.departmentId : '9007199254740993129' }] });
      } else if (url.pathname === routes.organization) {
        const requestedId = /"ids":\[([1-9][0-9]*)\]/u.exec(body)?.[1];
        const item = requestedId === controls.departmentId
          ? { id: controls.departmentId, type: 'department', subcompanyid: controls.subcompanyId }
          : requestedId === controls.subcompanyId ? { id: controls.subcompanyId, type: 'subcompany' } : null;
        data({ current: 1, pageSize: 2, total: item ? 1 : 0, data: item ? [item] : [] });
      } else if (url.pathname === routes.creatable) {
        if (controls.creatableRejected) send({ message: { errcode: 1200311, errmsg: canary } });
        else data(controls.creatableWorkflows);
      } else if (url.pathname === routes.fields) {
        send({ message: { errcode: 0 }, formFields: metadata.fields.map(field => ({ id: rawNumber(field.fieldId), dataKey: field.dataKey,
          componentKey: field.componentKey, subFormId: field.subFormId === '-1' ? -1 : rawNumber(field.subFormId),
          required: field.fieldId === '9007199254740993150' ? controls.metadataRequired : field.required, delete: field.deleted })), private: canary });
      } else if (url.pathname === routes.upload) {
        uploaded++;
        if (controls.loseUpload) response.destroy();
        else {
          const ext = /filename="[^"\r\n]+\.docx"/iu.test(body) ? 'docx' : 'pdf';
          data({ fileid: `fixture-file:${uploaded}`, name: `material-${uploaded}.${ext}`, extName: ext, private: canary });
        }
      } else if (url.pathname === routes.create) {
        saved = JSON.parse(body) as Record<string, unknown>;
        const reply = () => controls.loseCreate ? response.destroy() : send({ message: { errcode: 0, requestId: rawNumber(createdRequestId) }, private: canary });
        if (controls.holdCreate) releaseCreate = reply;
        else reply();
      } else if (url.pathname === routes.detail) {
        if (url.searchParams.get('requestId') === bindingRequestId) {
          if (controls.referenceRejected) send({ message: { errcode: 1200311, errmsg: canary } });
          else data({ workflowBaseInfo: { requestId: rawNumber(bindingRequestId), workflowId: rawNumber(workflowId) }, formData: { formId: expenseFormId } });
        }
        else if (controls.readbackFailure) { response.statusCode = 503; send({ errcode: 1, private: canary }); }
        else data({ workflowBaseInfo: { requestId: rawNumber(createdRequestId), workflowId: rawNumber(workflowId), flowStatus: { desc: '待提交' }, userId: operatorId },
          formData: saved?.formData, workflowRequestLogs: [] });
      } else { response.statusCode = 404; send({ errcode: 1, private: canary }); }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections(); await closed;
  });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const connection = { provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_EXPENSE_APP_KEY', appSecretRef: 'env:OA_EXPENSE_APP_SECRET',
    travelExpense: { workflowId, formId: expenseFormId, ...(withReference ? { bindingRequestId } : {}),
      ...(bindingVerification ? { bindingVerification } : {}) } };
  const saveConfig = (travelExpense = connection.travelExpense) => writeFile(join(home, 'config.json'), JSON.stringify({ schemaVersion: 1, defaultProfile: 'expense',
    connections: { oa: { ...connection, travelExpense } }, profiles: { expense: { connections: { oa: 'oa' } }, other: { connections: { oa: 'oa' } } } }), { mode: 0o600 });
  await saveConfig();
  function run(args: string[], withoutCredentials = false): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
          HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
          ...(withoutCredentials ? {} : { HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey,
            OA_EXPENSE_APP_KEY: appKey, OA_EXPENSE_APP_SECRET: appSecret }) },
        timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  }
  const direct = (key: string) => ['oa', 'expense', 'draft', '--json', JSON.stringify(input), '--yes', '--idempotency-key', key];
  const prepare = async (key: string) => envelope(await run(['operations', 'prepare', 'oa.expense.draft', '--json', JSON.stringify(input), '--idempotency-key', key]));
  const apply = (id: string) => ['operations', 'apply', id, '--json', JSON.stringify(input), '--yes'];
  const reconcile = (id: string) => ['operations', 'reconcile', id, '--json', JSON.stringify(input)];
  async function seedV1(key: string, status: 'prepared' | 'uncertain' | 'succeeded', version: 1 | 2 = 1) {
    const budget = new OaBudget(5000);
    let state: LocalState | undefined;
    try {
      const profile = await loadOaProfile({ config: { configPath: join(home, 'config.json'),
        env: { HUAQING_STATE_HOME: join(home, 'state') } }, signal: budget.signal }, budget);
      state = new LocalState(profile.stateHome);
      const applicationScope = state.getAuthBinding(profile.binding);
      assert.ok(applicationScope, 'The fixture must log in through the CLI before seeding an old execution.');
      const identity = { profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash, operatorId };
      const writeScope = deriveWriteScope({ ...identity, applicationScope });
      const files = await snapshotOaAttachments(input.materials.map(material => material.path));
      const contract = version === 1 ? 'travel-incomplete-v1' : 'travel-incomplete-v2';
      const target = connection.travelExpense;
      const planFingerprint = hashWriteInput({ contract, metadataFingerprint: validateExpenseMetadata(metadata), target, travelerId });
      const inputHash = hashWriteInput({ contract, input: validateExpenseInput(input),
        files: files.map(({ path, name, byteLength, sha256 }) => ({ path, name, byteLength, sha256 })), target, planFingerprint });
      const prepared = state.prepareExecution({ scope: writeScope, recoveryBinding: deriveRecoveryBinding(identity), operation: 'oa.expense.draft',
        operationVersion: planFingerprint, inputHash, idempotencyKey: key }).execution;
      const fileIds = files.map((_, index) => `v${version}-file:${index + 1}`);
      const form = (version === 1 ? buildLegacyExpenseForm : buildExpenseForm)(input, { operatorId, travelerId }, fileIds);
      if (status !== 'prepared') {
        const claim = state.claimExecution(writeScope, prepared.executionId, inputHash, planFingerprint);
        assert.ok(claim);
        files.forEach((file, index) => {
          const stepId = `attachment.${index}.${file.sha256}`;
          state!.startStep(claim, stepId);
          state!.finishStep(claim, stepId, { status: 'succeeded', objectId: fileIds[index]! });
        });
        state.startStep(claim, 'create-draft');
        state.finishStep(claim, 'create-draft', { status: 'succeeded', objectId: createdRequestId });
        state.finishExecution(claim, { status, objectId: createdRequestId, ...(status === 'uncertain' ? { errorCode: 'WRITE_EXECUTION_UNCERTAIN' } : {}) });
      }
      return { executionId: prepared.executionId, operationVersion: planFingerprint, form };
    } finally { state?.close(); budget.dispose(); }
  }
  return { home, files, input, history, controls, connection, saveConfig, run, direct, prepare, apply, reconcile,
    seedV1, setSavedForm: (form: ExpenseForm) => { saved = { formData: structuredClone(form) }; },
    releaseCreate: () => { assert.ok(releaseCreate); releaseCreate(); },
    login: async () => { envelope(await run(['auth', 'login'])); } };
}

test('expense confirmation and offline dry-run happen before any OA request', async (t) => {
  const f = await setup(t);
  const missing = envelope(await f.run(['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--idempotency-key', 'no-confirm']), 10);
  assert.equal(missing.error.code, 'CONFIRMATION_REQUIRED');
  const preview = envelope(await f.run(['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--dry-run']));
  assert.equal(preview.data.dryRun, true);
  assert.equal(preview.data.execution, null);
  assert.equal(preview.data.repeatedNoticeTruncated, null);
  assert.equal(preview.data.draftSaved, false);
  assert.equal(preview.data.oaContext, null, 'Offline preview cannot invent a selected OA environment or browser visibility.');
  assert.equal(f.history.length, 0);
});

test('expense CLI saves and reads back Word as an ordinary attachment', async t => {
  const f = await setup(t);
  const path = join(f.home, 'trip-report.docx');
  await writeFile(path, syntheticDocx());
  f.input.materials = [{ path, kind: 'support' }];
  await f.login();
  const saved = envelope(await f.run(f.direct('word-support-draft')));
  assert.equal(saved.data.draftSaved, true);
  assert.equal(saved.data.readback, 'live');
  assert.equal(saved.data.materialCount, 1);
  const uploads = f.history.filter(request => request.path === routes.upload);
  assert.equal(uploads.length, 1);
  assert.match(uploads[0]!.body, /filename="trip-report\.docx"/u);
  assert.match(uploads[0]!.body, /Content-Type: application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/iu);
  const create = f.history.find(request => request.path === routes.create)!;
  const rows = JSON.parse(create.body).formData.dataDetails as { fieldId: string; dataOptions: unknown[] }[];
  assert.deepEqual(rows.find(row => row.fieldId === expenseFieldMappings.attachments.fieldId)?.dataOptions,
    [{ optionId: 'fixture-file:1' }]);
  assert.equal(f.history.filter(request => request.path === routes.detail && request.url.searchParams.get('requestId') === createdRequestId).length, 1);
});

test('a rejected travel template reference stops draft preparation and dispatch', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.referenceRejected = true;
  const key = 'rejected-reference';
  for (const args of [
    ['operations', 'prepare', 'oa.expense.draft', '--json', JSON.stringify(f.input), '--idempotency-key', key],
    f.direct(key),
  ]) {
    const refused = envelope(await f.run(args), 6);
    assert.equal(refused.error.code, 'OA_EXPENSE_BINDING_UNREADABLE');
    assert.equal(refused.error.retryable, false);
    assert.deepEqual(refused.error.upstreamError, { code: '1200311', stage: 'workflow-detail' });
    assert.match(refused.error.hint, /configuration maintainer/u);
  }
  const status = envelope(await f.run(['operations', 'status', '--operation', 'oa.expense.draft', '--idempotency-key', key]), 6);
  assert.equal(status.error.code, 'EXECUTION_NOT_FOUND');
  assert.equal(f.history.filter(request => request.path === routes.detail).length, 2);
  assert.equal(f.history.some(request => request.path === routes.creatable), false);
  assert.equal(f.history.some(request => request.path === routes.fields ||
    (request.path === routes.person && !Object.hasOwn(JSON.parse(request.body), 'ids'))), false,
  'A rejected template must stop before form metadata and traveler resolution.');
  assert.equal(f.history.some(request => request.path === routes.upload || request.path === routes.create), false);
  f.controls.referenceRejected = false;
  const repaired = envelope(await f.run(f.direct(key)));
  assert.equal(repaired.data.requestId, createdRequestId);
  assert.equal(repaired.data.readback, 'live');
  assert.equal(f.history.filter(request => request.path === routes.create).length, 1);
});

test('a pair-only test travel binding verifies the exact creatable workflow and live form before saving and reading back a fresh draft', async t => {
  const f = await setup(t, 'creatable-workflow', false);
  const profile = envelope(await f.run(['profile', 'show']));
  assert.deepEqual(profile.data.connections.oa.config.travelExpense, { workflowId, formId: expenseFormId, bindingVerification: 'creatable-workflow' });
  f.controls.referenceRejected = true;
  await f.login();
  const key = 'verified-creatable-binding';
  const exact = { id: rawNumber(workflowId) };
  f.controls.creatableRejected = true;
  const refused = envelope(await f.run(f.direct(key)), 6);
  assert.equal(refused.error.code, 'OA_EXPENSE_BINDING_UNREADABLE');
  assert.deepEqual(refused.error.upstreamError, { code: '1200311', stage: 'oa-business' });
  f.controls.creatableRejected = false;
  for (const entries of [[], [{ id: rawNumber('9007199254740993139') }], [exact, exact],
    [{ ...exact, curAccountCreateAble: false }], [{ ...exact, formId: '9007199254740993139' }]]) {
    f.controls.creatableWorkflows = entries;
    assert.equal(envelope(await f.run(f.direct(key)), 6).error.code, 'OA_EXPENSE_BINDING_MISMATCH');
  }
  const status = envelope(await f.run(['operations', 'status', '--operation', 'oa.expense.draft', '--idempotency-key', key]), 6);
  assert.equal(status.error.code, 'EXECUTION_NOT_FOUND');
  assert.equal(f.history.some(request => [routes.detail, routes.fields, routes.upload, routes.create].includes(request.path)), false);

  f.controls.creatableWorkflows = [exact];
  const prepared = await f.prepare(key);
  assert.equal(prepared.data.execution.status, 'prepared');
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
  const saved = envelope(await f.run(f.apply(prepared.data.execution.executionId)));
  assert.equal(saved.data.draftSaved, true);
  assert.equal(saved.data.requestId, createdRequestId);
  assert.equal(saved.data.readback, 'live');
  const probes = f.history.filter(request => request.path === routes.creatable);
  assert.equal(probes.length, 8, 'Every prepare or apply performs a fresh read-only initiation check.');
  for (const request of probes) {
    assert.equal(request.method, 'POST');
    assert.equal(request.body, `{"wfpCode":1,"loadOfsFlow":0,"userid":${operatorId}}`);
  }
  assert.equal(f.history.filter(request => request.path === routes.fields).length, 2);
  const creates = f.history.filter(request => request.path === routes.create);
  assert.equal(creates.length, 1);
  assert.equal(JSON.parse(creates[0]!.body).isnextflow, 0);
  assert.deepEqual(f.history.filter(request => request.path === routes.detail).map(request => request.url.searchParams.get('requestId')), [createdRequestId]);
  const beforeCached = f.history.length;
  assert.equal(envelope(await f.run(f.direct(key))).data.readback, 'cached');
  assert.equal(f.history.length, beforeCached);
});

test('explicit test travel verification preserves legacy prepared hashes and recovery when the protected reference is kept', async t => {
  const f = await setup(t);
  await f.login();
  const key = 'legacy-reference-kept';
  const prior = await f.seedV1(key, 'prepared', 2);
  await f.saveConfig({ ...f.connection.travelExpense, bindingVerification: 'creatable-workflow' });
  f.controls.referenceRejected = true;
  const beforeGuard = f.history.length;
  const protectedTarget = { targetRequestId: bindingRequestId, updates: { reason: { expected: '旧事由', value: '新事由' } } };
  const blocked = envelope(await f.run(['oa', 'expense', 'amend', '--json', JSON.stringify(protectedTarget),
    '--yes', '--idempotency-key', 'blocked-template-amendment']), 6);
  assert.equal(blocked.error.code, 'OA_WORKFLOW_REFERENCE_TARGET');
  assert.equal(f.history.length, beforeGuard);
  const saved = envelope(await f.run(f.apply(prior.executionId)));
  assert.equal(saved.data.requestId, createdRequestId);
  assert.equal(saved.data.readback, 'live');
  assert.equal(saved.data.execution.operationVersion, prior.operationVersion);
  const beforeCached = f.history.length;
  assert.equal(envelope(await f.run(f.direct(key))).data.readback, 'cached');
  assert.equal(f.history.length, beforeCached);
  const recovered = envelope(await f.run(f.reconcile(prior.executionId)));
  assert.equal(recovered.data.readback, 'live');
  assert.equal(recovered.data.requestId, createdRequestId);
  assert.equal(f.history.filter(request => request.path === routes.creatable).length, 2);
  assert.equal(f.history.filter(request => request.path === routes.create).length, 1);
  assert.deepEqual(f.history.filter(request => request.path === routes.detail).map(request => request.url.searchParams.get('requestId')),
    [createdRequestId, createdRequestId]);
});

test('new invoice-classified originals cannot be routed into ordinary draft attachments', async (t) => {
  const f = await setup(t); await f.login(); f.input.materials[0]!.kind = 'invoice';
  const before = f.history.length;
  for (const args of [f.direct('wrong-invoice-route'),
    ['operations', 'prepare', 'oa.expense.draft', '--json', JSON.stringify(f.input), '--idempotency-key', 'wrong-invoice-route'],
    ['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--dry-run']]) {
    const refused = envelope(await f.run(args), 2);
    assert.equal(refused.error.code, 'OA_EXPENSE_INVOICE_ROUTE_REQUIRED');
    assert.match(refused.error.hint, /oa expense draft/u); assert.match(refused.error.hint, /structured invoice facts/u);
  }
  assert.equal(f.history.length, before, 'Routing fails before any business HTTP, ordinary upload or draft creation.');
});

test('standalone confirmed notes and unknown trip dates read back exactly and bind the original task key', async t => {
  const f = await setup(t);
  f.input.confirmedNotes = '😀'.repeat(39);
  const tooLong = envelope(await f.run(['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--dry-run']), 2);
  assert.equal(tooLong.error.code, 'OA_EXPENSE_INPUT_INVALID');
  assert.equal(f.history.length, 0);
  const confirmedNotes = '餐补周一50元、周二100元、周三50元；机票和住宿本人报销，用车归指定人员';
  f.input.confirmedNotes = confirmedNotes;
  f.input.materials = [];
  delete f.input.travelDates;
  await f.login();
  const key = 'confirmed-trip-notes';
  const saved = envelope(await f.run(f.direct(key)));
  assert.equal(saved.data.draftSaved, true);
  assert.equal(saved.data.businessComplete, false);
  assert.equal(saved.data.readback, 'live');
  const create = f.history.filter(request => request.path === routes.create);
  assert.equal(create.length, 1);
  const rows = (JSON.parse(create[0]!.body).formData as ExpenseForm).dataDetails;
  assert.deepEqual(rows.find(row => row.fieldId === expenseFieldMappings.pending.fieldId), {
    fieldId: expenseFieldMappings.pending.fieldId, dataIndex: 1,
    content: `${confirmedNotes}；本单为不完整草稿，尚未完成报销，不得据此提交`,
  });
  assert.equal(rows.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)?.content, f.input.reason);
  assert.equal(rows.length, 8);
  const beforeConflict = f.history.length;
  f.input.confirmedNotes = '变更餐补安排';
  assert.equal(envelope(await f.run(f.direct(key)), 6).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.history.length, beforeConflict);
});

test('travel draft fills and reads back the applicant organization, independent of the traveler', async t => {
  const f = await setup(t);
  f.input.materials = [];
  f.input.fillApplicantOrganization = true;
  await f.login();
  f.controls.departmentId = null;
  assert.equal(envelope(await f.run(f.direct('missing-org')), 6).error.code, 'OA_EXPENSE_APPLICANT_ORG_UNRESOLVED');
  assert.equal(f.history.some(request => [routes.organization, routes.create, routes.upload].includes(request.path)), false);
  f.controls.departmentId = departmentId;
  const saved = envelope(await f.run(f.direct('verified-applicant-org')));
  assert.equal(saved.data.readback, 'live');
  const queries = f.history.filter(request => request.path === routes.organization).map(request => request.body);
  assert.deepEqual(queries.map(body => /"ids":\[([1-9][0-9]*)\]/u.exec(body)?.[1]), [departmentId, subcompanyId]);
  const creates = f.history.filter(request => request.path === routes.create);
  assert.equal(creates.length, 1);
  const rows = (JSON.parse(creates[0]!.body).formData as ExpenseForm).dataDetails;
  assert.deepEqual(rows.find(row => row.fieldId === expenseApplicantOrganizationFields.department.fieldId), {
    fieldId: expenseApplicantOrganizationFields.department.fieldId, dataOptions: [{ optionId: departmentId, type: 'department' }],
  });
  assert.deepEqual(rows.find(row => row.fieldId === expenseApplicantOrganizationFields.subcompany.fieldId), {
    fieldId: expenseApplicantOrganizationFields.subcompany.fieldId, dataOptions: [{ optionId: subcompanyId, type: 'subcompany' }],
  });
  assert.deepEqual(rows.find(row => row.fieldId === expenseFieldMappings.traveler.fieldId)?.dataOptions, [{ optionId: travelerId }]);
  const beforeReplay = f.history.length;
  assert.equal(envelope(await f.run(f.direct('verified-applicant-org'))).data.readback, 'cached');
  assert.equal(f.history.length, beforeReplay);
});

test('an invoice-only task creates a tracked empty-material draft without ordinary uploads or an attachment field', async (t) => {
  const f = await setup(t); f.input.materials = [];
  const preview = envelope(await f.run(['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--dry-run']));
  assert.equal(preview.data.materialCount, 0); assert.equal(preview.data.invoiceMaterialCount, 0); assert.equal(f.history.length, 0);
  await f.login(); const prepared = await f.prepare('invoice-only-draft');
  const completed = envelope(await f.run(f.apply(prepared.data.execution.executionId)));
  assert.equal(completed.data.draftSaved, true); assert.equal(completed.data.materialCount, 0);
  assert.equal(completed.data.invoicesLinkedToDraft, false);
  assert.deepEqual(completed.data.execution.steps.map((step: { stepId: string }) => step.stepId), ['create-draft']);
  assert.equal(f.history.filter(request => request.path === routes.upload).length, 0);
  const create = f.history.find(request => request.path === routes.create)!;
  const fields = JSON.parse(create.body).formData.dataDetails as { fieldId: string }[];
  assert.equal(fields.length, 8); assert.equal(fields.some(field => field.fieldId === expenseFieldMappings.attachments.fieldId), false);
  const before = f.history.length;
  const cached = envelope(await f.run(f.direct('invoice-only-draft'))); assert.equal(cached.data.readback, 'cached');
  assert.equal(f.history.length, before);
  const observed = envelope(await f.run(f.reconcile(completed.data.execution.executionId)));
  assert.equal(observed.data.readback, 'live'); assert.equal(observed.data.requestId, createdRequestId);
  assert.equal(f.history.filter(request => request.path === routes.create).length, 1);
  assert.equal(f.history.filter(request => request.path === routes.upload).length, 0);
});

test('old prepared v2 invoice-material drafts remain inspectable but cannot dispatch the old attachment route', async (t) => {
  const f = await setup(t); await f.login(); f.input.materials[0]!.kind = 'invoice';
  const seeded = await f.seedV1('historical-v2-prepared', 'prepared', 2), before = f.history.length;
  const status = envelope(await f.run(['operations', 'status', seeded.executionId], true));
  const inspected = await f.prepare('historical-v2-prepared'); assert.deepEqual(inspected.data.execution, status.data);
  for (const args of [f.apply(seeded.executionId), f.direct('historical-v2-prepared')]) {
    assert.equal(envelope(await f.run(args), 2).error.code, 'OA_EXPENSE_INVOICE_ROUTE_REQUIRED');
  }
  assert.equal(f.history.length, before);
  assert.deepEqual(envelope(await f.run(['operations', 'status', seeded.executionId], true)).data, status.data);
});

for (const version of [1, 2] as const) for (const status of ['succeeded', 'uncertain'] as const) {
  test(`historical v${version} ${status} invoice-material drafts keep their exact cached and read-only recovery contract`, async (t) => {
    const f = await setup(t); await f.login(); f.input.materials[0]!.kind = 'invoice';
    const key = `historical-v${version}-${status}`, seeded = await f.seedV1(key, status, version);
    f.setSavedForm(seeded.form); const before = f.history.length;
    const stored = envelope(await f.run(['operations', 'status', seeded.executionId], true));
    const repeated = envelope(await f.run(f.direct(key)), status === 'succeeded' ? 0 : 11);
    if (status === 'succeeded') {
      assert.equal(repeated.data.readback, 'cached'); assert.equal(repeated.data.invoiceMaterialCount, 1);
    } else assert.equal(repeated.data.executionId, seeded.executionId);
    assert.equal(f.history.length, before);
    const observed = envelope(await f.run(f.reconcile(seeded.executionId)));
    assert.equal(observed.data.readback, 'live'); assert.equal(observed.data.draftSaved, true);
    assert.equal(observed.data.invoiceMaterialCount, 1); assert.equal(observed.data.invoicesLinkedToDraft, false);
    assert.deepEqual(observed.data.execution, stored.data);
    assert.deepEqual(f.history.slice(before).map(request => request.path), [routes.person, routes.detail, routes.person, routes.fields, routes.detail]);
    assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
  });
}

test('prepare reads only and status needs neither credentials nor network; apply preserves separate people and never submits', async (t) => {
  const f = await setup(t);
  await f.login();
  const prepared = await f.prepare('prepared');
  const executionId = prepared.data.execution.executionId as string;
  assert.equal(prepared.data.execution.status, 'prepared');
  assert.equal(prepared.data.draftSaved, false);
  assert.match(prepared.data.execution.operationVersion, /^[a-f0-9]{64}$/);
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
  const before = f.history.length;
  const status = envelope(await f.run(['operations', 'status', executionId], true));
  assert.equal(status.data.status, 'prepared');
  envelope(await f.run(['operations', 'apply', executionId, '--json', JSON.stringify(f.input)]), 10);
  envelope(await f.run(['operations', 'status', executionId, '--profile', 'other'], true), 6);
  assert.equal(f.history.length, before);
  const completed = envelope(await f.run(f.apply(executionId)));
  assert.equal(completed.operation, 'operations.apply');
  assert.equal(completed.data.execution.executionId, executionId);
  assert.equal(completed.data.execution.status, 'succeeded');
  assert.equal(completed.data.requestId, createdRequestId);
  assert.equal(completed.data.mode, 'incomplete');
  assert.equal(completed.data.businessComplete, false);
  assert.equal(completed.data.readback, 'live');
  assert.equal(completed.data.oaContext.environment, 'test');
  assert.equal(completed.data.oaContext.operatorId, operatorId);
  assert.match(completed.data.oaContext.origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  assert.equal(completed.data.oaContext.uiVisibilityVerified, false, 'An API draft readback is distinct from browser draft-list visibility.');
  assert.equal(completed.data.repeatedNoticeTruncated, false);
  assert.equal(completed.data.materialCount, 2);
  assert.equal(completed.data.invoiceMaterialCount, 0);
  assert.ok(completed.data.missingFacts.length > 0);
  const creates = f.history.filter(request => request.path === routes.create);
  assert.equal(creates.length, 1);
  const create = JSON.parse(creates[0]!.body);
  assert.equal(create.isnextflow, 0);
  assert.equal(create.isNewFormData, true);
  assert.equal(create.workflowId, workflowId);
  assert.equal(creates[0]!.body.includes(`"userid":${operatorId}`), true);
  assert.equal(create.formData.formId, expenseFormId);
  const fields = create.formData.dataDetails as { fieldId: string; dataOptions?: { optionId: string }[] }[];
  assert.equal(fields.length, 9);
  assert.deepEqual(fields.find(field => field.fieldId === expenseFieldMappings.applicant.fieldId)?.dataOptions, [{ optionId: operatorId }]);
  assert.deepEqual(fields.find(field => field.fieldId === expenseApplicantOrganizationFields.department.fieldId)?.dataOptions,
    [{ optionId: departmentId, type: 'department' }]);
  assert.deepEqual(fields.find(field => field.fieldId === expenseApplicantOrganizationFields.subcompany.fieldId)?.dataOptions,
    [{ optionId: subcompanyId, type: 'subcompany' }]);
  assert.deepEqual(fields.find(field => field.fieldId === expenseFieldMappings.traveler.fieldId)?.dataOptions, [{ optionId: travelerId }]);
  assert.deepEqual(fields.find(field => field.fieldId === expenseFieldMappings.attachments.fieldId)?.dataOptions, [{ optionId: 'fixture-file:1' }, { optionId: 'fixture-file:2' }]);
  assert.equal(fields.some(field => field.fieldId === '9007199254740993150'), false);
  for (const request of f.history.filter(item => item.path === routes.upload)) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url.searchParams.get('access_token'), accessToken);
    assert.match(request.body, new RegExp(`name="userid"\r\n\r\n${operatorId}`));
    assert.ok(request.body.includes('%PDF-'));
  }
  assert.equal(f.history.filter(request => request.path === routes.upload).length, 2);
  assert.deepEqual(f.history.slice(before).map(request => request.path), [routes.person, routes.detail, routes.person, routes.fields,
    routes.organization, routes.organization, routes.upload, routes.upload, routes.create, routes.detail]);
  const beforeLogout = f.history.length;
  envelope(await f.run(['auth', 'logout']));
  const afterLogout = envelope(await f.run(['operations', 'status', executionId], true));
  assert.equal(afterLogout.data.status, 'succeeded');
  assert.equal(afterLogout.data.objectId, createdRequestId);
  assert.equal(f.history.length, beforeLogout);
});

test('a successful direct key and API duplicate are cached with zero HTTP; changed attachment conflicts offline', async (t) => {
  const f = await setup(t);
  await f.login();
  const first = envelope(await f.run(f.direct('same-key')));
  const before = f.history.length;
  const duplicate = envelope(await f.run(['api', 'call', 'oa.expense.draft', '--json', JSON.stringify(f.input), '--yes', '--idempotency-key', 'same-key']));
  assert.equal(duplicate.data.readback, 'cached');
  assert.equal(duplicate.data.repeatedNoticeTruncated, null);
  assert.equal(duplicate.data.businessComplete, false);
  assert.equal(duplicate.data.requestId, first.data.requestId);
  assert.deepEqual(duplicate.data.execution, first.data.execution);
  assert.equal(f.history.length, before);
  await writeFile(f.files[0]!, '%PDF-1.7\nChanged material\n%%EOF\n');
  assert.equal(envelope(await f.run(f.direct('same-key')), 6).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.history.length, before);
});

async function waitFor(check: () => boolean): Promise<void> {
  const end = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > end) assert.fail('Synthetic request did not arrive before its bounded deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('concurrent apply claims once, and its losing caller does not query or create again', { timeout: 20_000 }, async (t) => {
  const f = await setup(t);
  await f.login();
  const prepared = await f.prepare('concurrent');
  const executionId = prepared.data.execution.executionId as string;
  f.controls.holdCreate = true;
  const first = f.run(f.apply(executionId));
  await waitFor(() => f.history.some(request => request.path === routes.create));
  const before = f.history.length;
  const second = envelope(await f.run(f.apply(executionId)), 11);
  assert.equal(second.data.executionId, executionId);
  assert.equal(second.meta.status, 'uncertain');
  assert.equal(f.history.length, before);
  f.releaseCreate();
  assert.equal(envelope(await first).data.execution.status, 'succeeded');
  assert.equal(f.history.filter(request => request.path === routes.create).length, 1);
  assert.equal(f.history.filter(request => request.path === routes.upload).length, 2);
});

for (const failure of ['loseUpload', 'loseCreate'] as const) {
  test(`a lost ${failure === 'loseUpload' ? 'upload' : 'create'} response returns 11 and is never replayed`, async (t) => {
    const f = await setup(t);
    await f.login();
    f.controls[failure] = true;
    const failed = envelope(await f.run(f.direct(failure)), 11);
    assert.equal(failed.error.code, 'WRITE_EXECUTION_UNCERTAIN');
    assert.equal(failed.error.retryable, false);
    assert.equal(failed.data.status, 'uncertain');
    const executionId = failed.data.executionId as string;
    assert.ok(executionId);
    if (failure === 'loseUpload') {
      assert.equal(failed.data.steps.length, 1);
      assert.equal(f.history.filter(request => request.path === routes.upload).length, 1);
      assert.equal(f.history.filter(request => request.path === routes.create).length, 0);
    } else {
      assert.equal(failed.data.steps.filter((step: { status: string }) => step.status === 'succeeded').length, 2);
      assert.equal(failed.data.objectId, null);
      assert.equal(f.history.filter(request => request.path === routes.create).length, 1);
    }
    const before = f.history.length;
    const duplicate = envelope(await f.run(f.direct(failure)), 11);
    assert.equal(duplicate.data.executionId, executionId);
    const status = envelope(await f.run(['operations', 'status', executionId], true));
    assert.equal(status.data.status, 'uncertain');
    envelope(await f.run(f.reconcile(executionId)), 11);
    assert.equal(f.history.length, before);
  });
}

test('failed draft readback retains its exact request ID and reconcile is read-only observation', async (t) => {
  const f = await setup(t);
  await f.login();
  f.controls.readbackFailure = true;
  const failed = envelope(await f.run(f.direct('readback')), 11);
  const executionId = failed.data.executionId as string;
  assert.equal(failed.data.objectId, createdRequestId);
  assert.equal(failed.data.steps.at(-1).status, 'succeeded');
  const before = f.history.length;
  envelope(await f.run(f.direct('readback')), 11);
  assert.equal(f.history.length, before);
  const failedObservation = envelope(await f.run(f.reconcile(executionId)), 11);
  assert.equal(failedObservation.operation, 'operations.reconcile');
  assert.equal(failedObservation.data.executionId, executionId);
  assert.equal(failedObservation.data.objectId, createdRequestId);
  assert.equal(failedObservation.data.status, 'uncertain');
  assert.equal(failedObservation.error.retryable, false);
  assert.deepEqual(f.history.slice(before).map(request => request.path),
    [routes.person, routes.detail, routes.person, routes.fields, routes.organization, routes.organization, routes.detail]);
  const beforeSuccess = f.history.length;
  f.controls.readbackFailure = false;
  const observed = envelope(await f.run(f.reconcile(executionId)));
  assert.equal(observed.data.requestId, createdRequestId);
  assert.equal(observed.data.readback, 'live');
  assert.equal(observed.data.draftSaved, true);
  assert.equal(observed.data.businessComplete, false);
  assert.equal(observed.data.execution.status, 'uncertain');
  assert.deepEqual(f.history.slice(beforeSuccess).map(request => request.path),
    [routes.person, routes.detail, routes.person, routes.fields, routes.organization, routes.organization, routes.detail]);
  const after = f.history.length;
  assert.equal(envelope(await f.run(['operations', 'status', executionId], true)).data.status, 'uncertain');
  assert.equal(f.history.length, after);
});

test('apply rejects a changed traveler identity or required financial metadata before upload', async (t) => {
  const f = await setup(t);
  await f.login();
  const prepared = await f.prepare('person-change');
  f.controls.travelerId = '9007199254740993199';
  const failed = envelope(await f.run(f.apply(prepared.data.execution.executionId as string)), 6);
  assert.equal(failed.error.code, 'OA_EXPENSE_PLAN_CHANGED');
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
  f.controls.travelerId = travelerId;
  f.controls.metadataRequired = true;
  assert.equal(envelope(await f.run(f.direct('metadata-change')), 6).error.code, 'OA_EXPENSE_METADATA_INVALID');
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
});

test('v1 prepared plans remain inspectable but v2 cannot claim or dispatch them', async (t) => {
  const f = await setup(t);
  await f.login();
  f.input.materials[0]!.kind = 'invoice';
  const seeded = await f.seedV1('v1-prepared', 'prepared');
  const before = f.history.length;
  const status = envelope(await f.run(['operations', 'status', seeded.executionId], true));
  assert.equal(status.data.status, 'prepared');
  assert.equal(status.data.operationVersion, seeded.operationVersion);
  const reused = await f.prepare('v1-prepared');
  assert.deepEqual(reused.data.execution, status.data);
  assert.equal(reused.data.repeatedNoticeTruncated, null);
  for (const args of [f.apply(seeded.executionId), f.direct('v1-prepared')]) {
    assert.equal(envelope(await f.run(args), 6).error.code, 'OA_EXPENSE_PLAN_CHANGED');
  }
  const after = envelope(await f.run(['operations', 'status', seeded.executionId], true));
  assert.deepEqual(after.data, status.data, 'A rejected v1 apply must not claim or rewrite its prepared record.');
  assert.equal(f.history.length, before);
});

test('v1 uncertain drafts reconcile only the exact repeated-notice prefix and keep historical uncertainty', async (t) => {
  const f = await setup(t);
  await f.login();
  f.input.materials[0]!.kind = 'invoice';
  const seeded = await f.seedV1('v1-uncertain', 'uncertain');
  const reason = seeded.form.dataDetails.find(field => field.fieldId === expenseFieldMappings.reason.fieldId)!;
  assert.ok(reason.content && reason.content.length > 100);
  const truncated: ExpenseForm = { ...seeded.form, dataDetails: seeded.form.dataDetails.map(field => field === reason
    ? { ...field, content: reason.content!.slice(0, 100) } : field) };
  f.setSavedForm(truncated);
  const before = f.history.length;
  const prior = envelope(await f.run(['operations', 'status', seeded.executionId], true));
  assert.equal(prior.data.status, 'uncertain');
  const duplicate = envelope(await f.run(f.direct('v1-uncertain')), 11);
  assert.equal(duplicate.data.executionId, seeded.executionId);
  assert.equal(f.history.length, before);
  const reconciled = envelope(await f.run(f.reconcile(seeded.executionId)));
  assert.equal(reconciled.data.repeatedNoticeTruncated, true);
  assert.equal(reconciled.data.readback, 'live');
  assert.equal(reconciled.data.requestId, createdRequestId);
  assert.equal(reconciled.data.businessComplete, false);
  assert.deepEqual(reconciled.data.execution, prior.data);
  assert.deepEqual(f.history.slice(before).map(request => request.path), [routes.person, routes.detail, routes.person, routes.fields, routes.detail]);
  const after = f.history.length;
  f.setSavedForm({ ...truncated, dataDetails: truncated.dataDetails.map(field => field.fieldId === expenseFieldMappings.reason.fieldId
    ? { ...field, content: '错' + field.content!.slice(1) } : field) });
  const mismatch = envelope(await f.run(f.reconcile(seeded.executionId)), 11);
  assert.equal(mismatch.data.executionId, seeded.executionId);
  assert.equal(mismatch.data.objectId, createdRequestId);
  assert.deepEqual(f.history.slice(after).map(request => request.path), [routes.person, routes.detail, routes.person, routes.fields, routes.detail]);
  assert.deepEqual(envelope(await f.run(['operations', 'status', seeded.executionId], true)).data, prior.data);
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
});

test('new overlong expense reasons are rejected before HTTP or upload instead of being truncated', async (t) => {
  const f = await setup(t);
  await f.login();
  f.input.reason = '长'.repeat(101);
  const before = f.history.length;
  for (const args of [f.direct('new-overlong'), ['operations', 'prepare', 'oa.expense.draft', '--json', JSON.stringify(f.input), '--idempotency-key', 'new-overlong'],
    ['oa', 'expense', 'draft', '--json', JSON.stringify(f.input), '--dry-run']]) {
    assert.equal(envelope(await f.run(args), 2).error.code, 'OA_EXPENSE_INPUT_INVALID');
  }
  assert.equal(f.history.length, before);
  assert.equal(f.history.some(request => [routes.upload, routes.create].includes(request.path)), false);
});
