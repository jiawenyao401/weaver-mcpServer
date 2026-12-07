import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { createToolExecutor, type CallToolResult } from '../src/mcp-server/operations.js';
import type { Envelope } from '../src/runtime/envelope.js';
import type { PublicExecutionSummary } from '../src/runtime/write-execution.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const operation = 'oa.workflow.travel.application.draft';
const toolName = 'huaqing_oa_workflow_travel_application_draft';
const command = ['oa', 'workflow', 'travel-application', 'draft'];
const actor = { id: '9007199254740993101', name: '合成申请人' };
const other = { id: '9007199254740993102', name: '合成其他人员' };
const department = { id: '9007199254740993110', name: '合成部门' };
const subcompany = { id: '9007199254740993120', name: '合成单位' };
const optionLabels = new Map([actor, other, department, subcompany].map(({ id, name }) => [id, name]));
const requestId = '9007199254740993201';
const attachmentId = '9007199254740993202';
const extraAttachmentId = '9007199254740993203';
const binding = { workflowId: '1252645225185501195', formId: '1252645220705984513', bindingRequestId: '9007199254740993200' };
const subFormId = '1252645762056413187';
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
const fieldIds = {
  applicant: '1252645396858363906', department: '1252645396858363907', applyDate: '1252645396858363908',
  reason: '1252645396858363909', companions: '1252645396858363910', itinerary: '1252645762056413185',
  materials: '1252645762056413186', tripDays: '1253024672692559872', subcompany: '1261100413650616321',
  security: '1270825662753775617', startDate: '1252645762056413189', headcount: '1252646071193395201',
  city: '1252646071193395202', endDate: '1253024578069061633', rowCompanions: '1260349108023508993',
};
const metadata = [
  [fieldIds.applicant, 'sqr', 'Employee', '-1'],
  [fieldIds.department, 'sqbm', 'Department', '-1'],
  [fieldIds.applyDate, 'sqsj', 'DateComponent', '-1'],
  [fieldIds.reason, 'ccsy', 'Text', '-1'],
  [fieldIds.companions, 'txry', 'Employee', '-1'],
  [fieldIds.itinerary, 'xcap', 'Text', '-1'],
  [fieldIds.materials, 'fj', 'FileComponent', '-1'],
  [fieldIds.tripDays, 'ccts', 'NumberComponent', '-1'],
  [fieldIds.subcompany, 'sqdw', 'Subcompany', '-1'],
  [fieldIds.security, 'aqjb', 'NumberComponent', '-1'],
  [fieldIds.startDate, 'qzsj', 'DateComponent', subFormId],
  [fieldIds.headcount, 'rs', 'Text', subFormId],
  [fieldIds.city, 'ccdd', 'City', subFormId],
  [fieldIds.endDate, 'jssj', 'DateComponent', subFormId],
  [fieldIds.rowCompanions, 'txry', 'Employee', subFormId],
].map(([id, dataKey, componentKey, table]) => ({ id: id!, dataKey: dataKey!, componentKey: componentKey!, table: table! }));
const validInput = {
  applicantName: actor.name, applyDate: '2026-11-12', reason: '项目沟通', itinerary: '按实际行程填写',
  entries: [
    { startDate: '2026-11-13', endDate: '2026-11-13', headcount: 1, destination: '北京' },
    { startDate: '2026-11-15', endDate: '2026-11-15', headcount: 2, destination: '上海市' },
  ],
};
const prefix = '/papi/openapi';
const routes = {
  authorize: '/oauth2/authorize', token: '/oauth2/access_token', person: '/api/hrm/restful/queryEmployee',
  organization: '/api/hrm/restful/queryOrg', fields: '/workflow/v2/getFieldById',
  create: '/api/workflow/core/paService/v1/doCreateRequest', detail: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
  upload: '/api/file/v2/common/upload', fileInfo: '/api/file/v2/common/file/queryFileInfo',
  save: '/api/workflow/core/paService/v1/saveFormData',
};
const appKey = 'TRAVEL_APPLICATION_TEST_KEY', appSecret = 'TRAVEL_APPLICATION_TEST_SECRET';
const accessToken = 'TRAVEL_APPLICATION_TEST_ACCESS', refreshToken = 'TRAVEL_APPLICATION_TEST_REFRESH';
const privateField = 'TRAVEL_APPLICATION_PRIVATE_FIELD';
type WireOption = { optionId: string; content?: string; type?: string };
type WireField = { fieldId: string; content?: string; dataOptions?: WireOption[]; dataIndex?: number };
type WireForm = { formId: string; module: 'workflow'; dataDetails: WireField[] };
type WireCreate = { workflowId: string; isnextflow: number; isNewFormData: boolean; isVerifyPer: number; formData: WireForm };
type Draft = { requestId: string; draftSaved: boolean; readback: string; execution: PublicExecutionSummary };

function checkOutput(output: unknown) {
  const serialized = JSON.stringify(output);
  for (const value of [appKey, appSecret, accessToken, refreshToken, privateField]) assert.equal(serialized.includes(value), false);
}

function cliEnvelope(result: { code: number; stdout: string; stderr: string }, expectedCode = 0): Envelope {
  checkOutput(result);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const envelope = JSON.parse(result.stdout) as Envelope;
  assert.equal(result.code, expectedCode, envelope.error?.code);
  return envelope;
}

function mcpEnvelope(result: CallToolResult, expectedCode = 0): Envelope {
  checkOutput(result);
  const envelope = result.structuredContent as Envelope;
  assert.equal(result._meta?.['huaqing/exitCode'], expectedCode, envelope.error?.code);
  assert.equal(result.isError, expectedCode !== 0);
  return envelope;
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-travel-application-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests: { route: string; method: string | undefined; url: URL; body: string }[] = [];
  const creates: WireCreate[] = [];
  const saves: WireForm[] = [];
  let storedForm: WireForm | undefined;
  const controls = { wrongForm: false, cityComponentChanged: false, wrongCityReadback: false, wrongOwner: false,
    omitOwner: false, loseReceipt: false, attachmentDataKey: 'fj' };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ route, method: request.method, url, body });
      response.setHeader('Content-Type', 'application/json');
      const send = (value: unknown) => response.end(JSON.stringify(value));
      const data = (value: unknown) => send({ message: { errcode: 0 }, data: value, private: privateField });
      if (route === routes.authorize) send({ errcode: 0, code: 'TRAVEL_APPLICATION_TEST_CODE' });
      else if (route === routes.token) send({ errcode: 0, accessToken, refreshToken, expires_in: 7200 });
      else if (url.searchParams.get('access_token') !== accessToken) {
        response.statusCode = 401;
        send({ errcode: 1 });
      } else if (route === routes.person && request.method === 'POST') {
        const query = JSON.parse(body) as { ids?: string[]; nameLikeList?: string[] };
        const person = query.ids?.[0] === actor.id || query.nameLikeList?.[0] === actor.name ? actor
          : query.nameLikeList?.[0] === other.name ? other : null;
        data({ current: 1, pageSize: 100, total: person ? 1 : 0, data: person
          ? [{ id: person.id, username: person.name, department: department.id }] : [] });
      } else if (route === routes.organization && request.method === 'POST') {
        const id = /"ids":\[([1-9][0-9]*)\]/u.exec(body)?.[1];
        const node = id === department.id ? { ...department, type: 'department', subcompanyid: subcompany.id }
          : id === subcompany.id ? { ...subcompany, type: 'subcompany' } : null;
        data({ current: 1, pageSize: 2, total: node ? 1 : 0, data: node ? [node] : [] });
      } else if (route === routes.fields && request.method === 'GET' && url.searchParams.get('id') === binding.formId &&
          url.searchParams.get('userid') === actor.id) {
        send({ message: { errcode: 0 }, formFields: metadata.map(({ id, dataKey, componentKey, table }) => ({
          id: rawNumber(id), dataKey: id === fieldIds.materials ? controls.attachmentDataKey : dataKey,
          componentKey: id === fieldIds.city && controls.cityComponentChanged ? 'Text' : componentKey,
          subFormId: table === '-1' ? -1 : rawNumber(table), required: false, delete: false,
        })) });
      } else if (route === routes.upload && request.method === 'POST') {
        data({ fileid: attachmentId, name: 'travel.pdf', extName: 'pdf' });
      } else if (route === routes.fileInfo && request.method === 'POST') {
        const { auth, module, pageSize } = JSON.parse(body);
        assert.equal(auth, true);
        assert.equal(module, 'document');
        assert.ok(body.includes(`"fileIdList":[${extraAttachmentId}]`) && body.includes(`"userid":${actor.id}`));
        data({ pageNo: 1, pageSize, totalCount: 1, hasNext: false,
          result: [{ fileId: extraAttachmentId, fileName: 'additional-travel.pdf', module, size: 1024 }] });
      } else if (route === routes.create && request.method === 'POST') {
        const create = JSON.parse(body) as WireCreate;
        creates.push(create);
        storedForm = structuredClone(create.formData);
        if (controls.loseReceipt) response.destroy();
        else send({ message: { errcode: 0, requestId: rawNumber(requestId) } });
      } else if (route === routes.save && request.method === 'POST' && storedForm) {
        assert.ok(body.includes(`"requestId":${requestId}`) && body.includes(`"userid":${actor.id}`));
        const { formData } = JSON.parse(body) as { formData: WireForm };
        saves.push(formData);
        for (const change of formData.dataDetails) {
          const existing = storedForm.dataDetails.find(row => row.fieldId === change.fieldId && row.dataIndex === change.dataIndex);
          if (existing) Object.assign(existing, change);
          else storedForm.dataDetails.push(change);
        }
        send({ message: { errcode: 0, requestId: rawNumber(requestId) } });
      } else if (route === routes.detail && request.method === 'GET' && url.searchParams.get('userid') === actor.id) {
        const id = url.searchParams.get('requestId');
        if (id === binding.bindingRequestId) {
          data({ workflowBaseInfo: { requestId: rawNumber(id), workflowId: rawNumber(binding.workflowId) },
            formData: { form: { id: rawNumber(controls.wrongForm ? '12' : binding.formId) } } });
        } else if (id === requestId && storedForm) {
          const rows = storedForm.dataDetails.map(({ fieldId, dataOptions, content, ...field }) => {
            const definition = metadata.find(row => row.id === fieldId);
            const options = fieldId === fieldIds.city && controls.wrongCityReadback
              ? [{ optionId: '123', content: '错误地点' }]
              : dataOptions?.map(option => ({ optionId: option.optionId, content: option.content ?? optionLabels.get(option.optionId) }));
            const formatted = definition?.componentKey === 'DateComponent' ? `${content} 00:00:00`
              : fieldId === fieldIds.tripDays ? `${content}.00` : content;
            return { ...field, content: formatted, dataOptions: options, formField: { id: rawNumber(fieldId) } };
          });
          data({ workflowBaseInfo: { requestId: rawNumber(id), workflowId: rawNumber(binding.workflowId),
            userId: controls.omitOwner ? undefined : rawNumber(controls.wrongOwner ? other.id : actor.id),
            canEdit: true, flowStatus: { desc: '待提交' } },
          formData: { form: { id: rawNumber(binding.formId) }, module: 'workflow', dataDetails: rows }, workflowRequestLogs: [] });
        } else { response.statusCode = 404; send({ errcode: 1 }); }
      } else { response.statusCode = 404; send({ errcode: 1 }); }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const configPath = join(home, 'config.json');
  const writeConfig = (travelApplication = binding) => writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
      tenantKey: 'fixture', corpId: 'fixture', operatorId: actor.id, appKeyRef: 'env:TRAVEL_APPLICATION_APP_KEY',
      appSecretRef: 'env:TRAVEL_APPLICATION_APP_SECRET', travelApplication } } }), { mode: 0o600 });
  await writeConfig();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 94).toString('base64'),
    TRAVEL_APPLICATION_APP_KEY: appKey, TRAVEL_APPLICATION_APP_SECRET: appSecret,
  };
  function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'],
        { env, timeout: 15_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') { reject(error); return; }
          resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
        });
      child.stdin?.end();
    });
  }
  assert.ok(cliEnvelope(await run(['auth', 'login'])).ok);
  return { run, config: { configPath, env }, writeConfig, home, requests, creates, controls, saves };
}

test('public travel application CLI creates and reads back an owned two-leg draft and MCP reuses its idempotency record', async t => {
  const f = await setup(t);
  const reader = await createToolExecutor({ config: f.config });
  assert.equal((await reader.list()).some(tool => tool.name === toolName), false);
  await assert.rejects(reader.call(toolName, { input: validInput }), { code: ProtocolErrorCode.InvalidParams });
  const writer = await createToolExecutor({ config: f.config, tools: [operation], allowWrite: true });
  assert.deepEqual((await writer.list()).map(tool => tool.name), [toolName]);
  const key = 'travel-application-shared-key';
  const before = f.requests.length;
  const args = [...command, '--json', JSON.stringify(validInput), '--idempotency-key', key];
  assert.equal(cliEnvelope(await f.run(args), 10).error?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(f.requests.length, before);

  const cli = cliEnvelope(await f.run([...args, '--yes']));
  assert.equal(cli.operation, operation);
  assert.ok(cli.ok);
  const result = cli.data as Draft;
  assert.equal(result.requestId, requestId);
  assert.equal(result.draftSaved, true);
  assert.equal(result.readback, 'live');
  assert.equal(result.execution.status, 'succeeded');
  assert.equal(f.creates.length, 1);
  const [wire] = f.creates;
  assert.equal(wire!.workflowId, binding.workflowId);
  assert.equal(wire!.isnextflow, 0);
  assert.equal(wire!.isNewFormData, true);
  assert.equal(wire!.isVerifyPer, 1);
  assert.equal(wire!.formData.formId, binding.formId);
  assert.equal(wire!.formData.module, 'workflow');
  const create = f.requests.findIndex(item => item.route === routes.create);
  assert.match(f.requests[create]!.body, new RegExp(`"userid":${actor.id}(?:,|})`));
  assert.ok(f.requests.slice(0, create).some(item => item.route === routes.fields));
  assert.ok(f.requests.slice(0, create).some(item => item.url.searchParams.get('requestId') === binding.bindingRequestId));
  assert.equal(f.requests[create + 1]?.url.searchParams.get('requestId'), requestId);

  const rowKey = (row: WireField) => `${row.fieldId}/${row.dataIndex ?? 0}`;
  assert.deepEqual(wire!.formData.dataDetails.toSorted((a, b) => rowKey(a).localeCompare(rowKey(b))), [
    { fieldId: fieldIds.applicant, dataOptions: [{ optionId: actor.id, type: 'user' }] },
    { fieldId: fieldIds.department, dataOptions: [{ optionId: department.id, type: 'department' }] },
    { fieldId: fieldIds.subcompany, dataOptions: [{ optionId: subcompany.id, type: 'subcompany' }] },
    { fieldId: fieldIds.applyDate, content: validInput.applyDate },
    { fieldId: fieldIds.reason, content: validInput.reason },
    { fieldId: fieldIds.itinerary, content: validInput.itinerary },
    { fieldId: fieldIds.tripDays, content: '2' },
    { fieldId: fieldIds.startDate, dataIndex: 1, content: '2026-11-13' },
    { fieldId: fieldIds.endDate, dataIndex: 1, content: '2026-11-13' },
    { fieldId: fieldIds.headcount, dataIndex: 1, content: '1' },
    { fieldId: fieldIds.city, dataIndex: 1, dataOptions: [{ optionId: '691955639858126848,691955644220203009,691955648590667776', content: '中国/北京市/北京市' }] },
    { fieldId: fieldIds.startDate, dataIndex: 2, content: '2026-11-15' },
    { fieldId: fieldIds.endDate, dataIndex: 2, content: '2026-11-15' },
    { fieldId: fieldIds.headcount, dataIndex: 2, content: '2' },
    { fieldId: fieldIds.city, dataIndex: 2, dataOptions: [{ optionId: '691955639858126848,691955953575288852,691955953575288854', content: '中国/上海市/上海市' }] },
  ].toSorted((a, b) => rowKey(a).localeCompare(rowKey(b))));

  const after = f.requests.length;
  const replay = mcpEnvelope(await writer.call(toolName, { input: validInput, execution: { confirm: true, idempotencyKey: key } }));
  assert.ok(replay.ok);
  const cached = replay.data as Draft;
  assert.equal(cached.requestId, requestId);
  assert.equal(cached.readback, 'cached');
  assert.equal(cached.execution.executionId, result.execution.executionId);
  assert.equal(f.requests.length, after);
});

test('MCP travel drafts reject incomplete itinerary facts, another applicant and template drift before creating', async t => {
  const f = await setup(t);
  const writer = await createToolExecutor({ config: f.config, tools: [operation], allowWrite: true });
  const draft = (input: unknown, key: string) => writer.call(toolName, { input, execution: { confirm: true, idempotencyKey: key } });
  const before = f.requests.length;
  const { reason: _reason, ...missingReason } = validInput;
  assert.equal(mcpEnvelope(await draft(missingReason, 'missing-reason'), 2).ok, false);
  assert.equal(mcpEnvelope(await draft({ ...validInput, securityLevel: 0 }, 'unchecked-security'), 2).ok, false);
  const first = validInput.entries[0]!;
  assert.equal(mcpEnvelope(await draft({ ...validInput, entries: [{ ...first, destination: '雄安' }] }, 'unknown-city'), 2).error?.code,
    'OA_TRAVEL_APPLICATION_CITY_UNRESOLVED');
  assert.equal(mcpEnvelope(await draft({ ...validInput, entries: [{ ...first, endDate: '2026-11-12' }] }, 'reversed-leg'), 2).error?.code,
    'OA_TRAVEL_APPLICATION_INPUT_INVALID');
  assert.equal(f.requests.length, before);

  assert.equal(mcpEnvelope(await draft({ ...validInput, applicantName: other.name }, 'different-actor'), 6).error?.code,
    'OA_TRAVEL_APPLICATION_APPLICANT_MISMATCH');
  f.controls.wrongForm = true;
  assert.equal(mcpEnvelope(await draft(validInput, 'bad-binding'), 6).error?.code, 'OA_TRAVEL_APPLICATION_BINDING_MISMATCH');
  f.controls.wrongForm = false;
  f.controls.cityComponentChanged = true;
  assert.equal(mcpEnvelope(await draft(validInput, 'changed-city-component'), 6).error?.code, 'OA_TRAVEL_APPLICATION_METADATA_INVALID');
  const beforeVariant = f.requests.length;
  await f.writeConfig({ ...binding, workflowId: '1134017708618072068' });
  assert.equal(mcpEnvelope(await draft(validInput, 'different-workflow-same-form'), 6).error?.code, 'OA_TRAVEL_APPLICATION_BINDING_MISMATCH');
  assert.equal(f.requests.length, beforeVariant);
  assert.deepEqual(f.creates, []);
});

test('MCP travel draft with mismatched readback keeps its original ID and only reconciles a matching owned draft', async t => {
  const f = await setup(t);
  const writer = await createToolExecutor({ config: f.config, tools: [operation, 'operations.reconcile'], allowWrite: true });
  const call = () => writer.call(toolName, { input: validInput, execution: { confirm: true, idempotencyKey: 'wrong-readback' } });
  f.controls.wrongCityReadback = true;
  const failure = mcpEnvelope(await call(), 11);
  assert.equal(failure.ok, false);
  assert.equal(failure.error?.code, 'WRITE_EXECUTION_UNCERTAIN');
  assert.equal(failure.error?.retryable, false);
  assert.equal(failure.data?.objectId, requestId);
  const executionId = failure.data!.executionId;
  const afterWrite = f.requests.length;
  const repeated = mcpEnvelope(await call(), 11);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.data?.executionId, executionId);
  assert.equal(f.requests.length, afterWrite);

  f.controls.wrongCityReadback = false;
  f.controls.wrongOwner = true;
  const reconcile = () => writer.call('huaqing_operations_reconcile', { input: { ...validInput, executionId } });
  assert.equal(mcpEnvelope(await reconcile(), 11).ok, false);
  f.controls.wrongOwner = false;
  f.controls.omitOwner = true;
  const recovered = mcpEnvelope(await reconcile());
  assert.ok(recovered.ok);
  const draft = recovered.data as Draft;
  assert.equal(draft.requestId, requestId);
  assert.equal(draft.readback, 'live');
  assert.equal(f.creates.length, 1);
});

test('MCP travel draft with a lost create receipt never guesses an ID or dispatches again', async t => {
  const f = await setup(t);
  const writer = await createToolExecutor({ config: f.config, tools: [operation, 'operations.reconcile'], allowWrite: true });
  f.controls.loseReceipt = true;
  const call = () => writer.call(toolName, { input: validInput, execution: { confirm: true, idempotencyKey: 'lost-receipt' } });
  const failure = mcpEnvelope(await call(), 11);
  assert.equal(failure.ok, false);
  assert.equal(failure.data?.objectId, null);
  const after = f.requests.length;
  f.controls.loseReceipt = false;
  const repeated = mcpEnvelope(await call(), 11);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.data?.executionId, failure.data?.executionId);
  const reconciled = mcpEnvelope(await writer.call('huaqing_operations_reconcile', {
    input: { ...validInput, executionId: failure.data!.executionId },
  }), 11);
  assert.equal(reconciled.ok, false);
  assert.equal(reconciled.data?.objectId, null);
  assert.equal(f.requests.length, after);
  assert.equal(f.creates.length, 1);
});

test('MCP travel draft binds approved PDF bytes and resolved companion IDs to the correct fields', async t => {
  const f = await setup(t);
  const path = join(f.home, 'travel.pdf');
  await writeFile(path, '%PDF-1.7\nSynthetic itinerary\n%%EOF\n', { mode: 0o600 });
  const input = { ...validInput, companions: [other.name], materials: [{ path }],
    entries: validInput.entries.map((row, index) => index === 0 ? { ...row, companions: [other.name] } : row) };
  const options = { config: f.config, tools: [operation], allowWrite: true };
  const withoutRoot = await createToolExecutor(options);
  const before = f.requests.length;
  const args = { input, execution: { confirm: true, idempotencyKey: 'travel-attachment' } };
  assert.equal(mcpEnvelope(await withoutRoot.call(toolName, args), 4).error?.code, 'FILE_READ_NOT_ALLOWED');
  assert.equal(f.requests.length, before);

  const withRoot = await createToolExecutor({ ...options, fileRoots: [f.home] });
  assert.ok(mcpEnvelope(await withRoot.call(toolName, args)).ok);
  const upload = f.requests.findIndex(item => item.route === routes.upload);
  const create = f.requests.findIndex(item => item.route === routes.create);
  assert.ok(upload >= 0 && upload < create);
  assert.match(f.requests[upload]!.body, /Synthetic itinerary/u);
  assert.deepEqual(f.creates[0]!.formData.dataDetails.filter(row =>
    [fieldIds.companions, fieldIds.materials, fieldIds.rowCompanions].includes(row.fieldId)).sort((a, b) => a.fieldId.localeCompare(b.fieldId)), [
    { fieldId: fieldIds.companions, dataOptions: [{ optionId: other.id, type: 'user' }] },
    { fieldId: fieldIds.materials, dataOptions: [{ optionId: attachmentId }] },
    { fieldId: fieldIds.rowCompanions, dataIndex: 1, dataOptions: [{ optionId: other.id, type: 'user' }] },
  ]);
});

test('form fill appends a document to the same ordinary travel draft without reopening its business fields', async t => {
  const f = await setup(t);
  const path = join(f.home, 'travel.pdf');
  await writeFile(path, '%PDF-1.7\nSynthetic itinerary\n%%EOF\n', { mode: 0o600 });
  const fill = 'huaqing_oa_workflow_form_fill';
  const writer = await createToolExecutor({ config: f.config, tools: [operation, 'oa.workflow.form.fill'], allowWrite: true, fileRoots: [f.home] });
  const created = mcpEnvelope(await writer.call(toolName, {
    input: { ...validInput, materials: [{ path }] }, execution: { confirm: true, idempotencyKey: 'initial-draft' },
  })).data as Draft;
  assert.equal(created.requestId, requestId);

  const target = { workflowId: binding.workflowId, requestId };
  const old = { fileIds: [attachmentId] };
  const next = { fileIds: [attachmentId, extraAttachmentId] };
  const input = { ...target, fields: [{ fieldId: fieldIds.materials, expected: old, value: next }] };
  const args = ['oa', 'workflow', 'form', 'fill', '--json', JSON.stringify(input), '--yes', '--idempotency-key', 'append-document'];
  const readContext = async () => {
    const receipt = cliEnvelope(await f.run(['oa', 'workflow', 'form', 'context', '--json', JSON.stringify(target)]));
    return (receipt.data as { fields: { fieldId: string; cliInput: string; value: unknown }[] }).fields;
  };
  const before = await readContext();
  const saved = cliEnvelope(await f.run(args));
  assert.ok(saved.ok, saved.error?.code);
  assert.deepEqual(before.find(field => field.fieldId === fieldIds.materials)?.value, old);
  assert.deepEqual(before.filter(field => field.cliInput === 'supported').map(field => field.fieldId), [fieldIds.materials]);
  assert.equal((saved.data as Draft).requestId, requestId);
  assert.equal((saved.data as Draft).readback, 'live');
  assert.deepEqual(f.saves, [{ formId: binding.formId, module: 'workflow', dataDetails: [
    { fieldId: fieldIds.materials, dataOptions: next.fileIds.map(optionId => ({ optionId })) },
  ] }]);
  const after = await readContext();
  assert.deepEqual(after.find(field => field.fieldId === fieldIds.materials)?.value, next);
  const replayed = mcpEnvelope(await writer.call(fill, { input, execution: { confirm: true, idempotencyKey: 'append-document' } }));
  assert.equal((replayed.data as Draft).readback, 'cached');

  const denied = async (idempotencyKey: string, changes: Record<string, unknown>) => mcpEnvelope(await writer.call(fill,
    { input: { ...input, ...changes }, execution: { confirm: true, idempotencyKey } }), 6).error?.code;
  assert.equal(await denied('wrong-field', { fields: [{ fieldId: fieldIds.reason, expected: validInput.reason, value: '其他事由' }] }),
    'OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED');
  assert.equal(await denied('reference-target', { requestId: binding.bindingRequestId }), 'OA_WORKFLOW_REFERENCE_TARGET');
  f.controls.attachmentDataKey = 'other';
  assert.equal((await readContext()).find(field => field.fieldId === fieldIds.materials)?.cliInput, 'outside-policy');
  assert.equal(await denied('metadata-changed', {}), 'OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED');
  assert.equal(f.creates.length, 1);
  assert.equal(f.saves.length, 1);
});
