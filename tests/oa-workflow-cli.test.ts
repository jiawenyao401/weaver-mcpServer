import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv, type AnySchema } from 'ajv';
import { createToolExecutor } from '../src/mcp-server/operations.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const masterKey = Buffer.alloc(32, 91).toString('base64');
const appKey = 'OA_WORKFLOW_TEST_KEY';
const appSecret = 'OA_WORKFLOW_TEST_SECRET';
const accessToken = 'OA_WORKFLOW_TEST_ACCESS';
const refreshToken = 'OA_WORKFLOW_TEST_REFRESH';
const authorizationCode = 'OA_WORKFLOW_TEST_CODE';
const privateField = 'OA_WORKFLOW_UNPROJECTED_DATA';
const operatorId = '9007199254740993123';
const workflowId = '9007199254740993131';
const formId = '9007199254740993132';
const fieldId = '9007199254740993133';
const workflowName = '合成用印申请';
const requestIds = ['9007199254740993201', '9007199254740993202', '9007199254740993203', '9007199254740993204', '9007199254740993205'];
const requestId = requestIds[0]!;
const decimal = '0.100000000000000001';
const attachmentLink = 'https://files.example.invalid/approval.pdf?Signature=A%2Bb%3D';
const previewLink = 'https://preview.example.invalid/view?ticket=X%2fy';
const todoLink = (id: string, index: number) => index % 2 === 0
  ? `https://oa-web.example.invalid/sp/workflow/flowpage/view/${id}?source=todo&ticket=A%2Bb%3D`
  : `/sp/workflow/flowpage/view/${id}?source=todo#details`;
const prefix = '/papi/openapi';
const routes = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`,
  creatable: `${prefix}/api/workflow/list/paService/v1/getCreateWorkflowList`,
  fields: `${prefix}/workflow/v2/getFieldById`,
  todo: `${prefix}/api/workflow/list/paService/v1/getToDoWorkflowRequestList`,
  mine: `${prefix}/api/workflow/list/paService/v1/getMyWorkflowRequestList`,
  handled: `${prefix}/api/workflow/list/paService/v1/getHandledWorkflowRequestList`,
  all: `${prefix}/api/workflow/list/paService/v1/getAllWorkflowRequestList`,
  requestLogs: `${prefix}/api/workflow/core/paService/v1/getRequestLog`,
  actions: `${prefix}/api/workflow/core/paService/v1/rightMenu`,
  fieldOptions: `${prefix}/api/workflow/core/paService/v1/getFieldOption`,
  count: `${prefix}/api/workflow/list/paService/v1/getToDoWorkflowRequestCount`,
  detail: `${prefix}/api/fna/workflow/core/paService/v1/getWorkflowRequest`,
  coreDetail: `${prefix}/api/workflow/core/paService/v1/getWorkflowRequest`,
  approvalList: `${prefix}/workflow/v2/getAllById`,
  approvalData: `${prefix}/workflow/v2/getInfoByID`,
  approvalBatch: `${prefix}/workflow/v2/queryFlowInfoByFlowIds`,
  formInfo: `${prefix}/api/workflow/pathdef/openapi/getFormInfo`,
  fileInfo: `${prefix}/api/file/v2/common/file/queryFileInfo`,
  preview: `${prefix}/api/file/online/getFilePreviewUrl`,
  download: `${prefix}/api/file/v2/common/download/${fieldId}`,
};
const todo = ['oa', 'workflow', '+todo'];
const detail = ['oa', 'workflow', '+detail'];
const rawNumber = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
const approvalData = {
  flowRequest: { id: rawNumber(requestId), formId: rawNumber(formId), name: workflowName, statusType: 'finish' },
  formData: { fileDownload_Urls: { 附件: attachmentLink }, dataDetails: { 金额: rawNumber(decimal) } },
};

interface WireRequest { method: string | undefined; url: URL; body: string }
interface HttpFailure { status: number; retryAfter?: string }

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-oa-workflow-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const history: WireRequest[] = [];
  const controls = { todoFailures: [] as HttpFailure[], wrongDetailId: false, numericPersonId: false, lowercaseTodo: false,
    wrongListOwner: false, logWrongTarget: false, editableDraftDetail: false, submittedDraftDetail: false, publicFieldTitle: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const body = Buffer.concat(chunks).toString('utf8');
      history.push({ method: req.method, url, body });
      res.setHeader('Content-Type', 'application/json');
      const data = (result: unknown) => res.end(JSON.stringify({ message: { errcode: 0 }, data: result }));
      if (url.pathname === routes.authorize && req.method === 'GET') {
        res.end(JSON.stringify({ errcode: 0, code: authorizationCode }));
      } else if (url.pathname === routes.token && req.method === 'POST') {
        res.end(JSON.stringify({ errcode: 0, accessToken, refreshToken, expires_in: 7200 }));
      } else if (url.pathname === routes.formInfo && req.method === 'POST' && JSON.parse(body).access_token === accessToken && !url.search) {
        res.end(JSON.stringify({ message: { errcode: 0 }, mainFormList: [{ id: rawNumber(formId), name: '合成主表', module: 'workflow', state: '启用' }] }));
      } else if (url.searchParams.get('access_token') !== accessToken) {
        res.statusCode = 401;
        data(null);
      } else if (url.pathname === routes.fieldOptions && req.method === 'POST') {
        const { pageNo } = JSON.parse(body);
        const options = pageNo === 1 ? [{ id: rawNumber('0'), name: '普通' }, { id: rawNumber(fieldId), name: '重点' }] : [];
        res.end(JSON.stringify({ message: { errcode: '200' }, data: { total: 2, maxPage: 1, data: options } }));
      } else if (url.pathname === routes.actions && req.method === 'GET') {
        const node = url.searchParams.get('userCurrentNodeId');
        const menu = { menuId: rawNumber(fieldId), menuName: '查看详情', menuKey: 83, nodeId: rawNumber(formId), menuType: 'flow_info' };
        res.end(JSON.stringify({ code: 200, status: true, fail: false, data: { nodeMenus: node === requestIds[4] ? [] : [menu] } }));
      } else if (url.pathname === routes.person && req.method === 'POST') {
        const { ids: [id] } = JSON.parse(body) as { ids: [string] };
        data({ current: 1, pageSize: 100, total: 1, data: [
          { id: controls.numericPersonId ? rawNumber(id) : id, username: '合成操作者', user_id: '998', secret: privateField },
        ] });
      } else if (url.pathname === routes.creatable && req.method === 'POST') {
        const { wfpCode } = JSON.parse(body) as { wfpCode: number };
        data(wfpCode === 0 ? [{ id: rawNumber(workflowId), workflowName, formId: rawNumber(formId) }] : []);
      } else if (url.pathname === routes.fields && req.method === 'GET' && url.searchParams.get('id') === formId) {
        res.end(JSON.stringify({ message: { errcode: 0 }, formFields: [
          { id: rawNumber(fieldId), subFormId: -1, dataKey: 'purpose', componentKey: 'Text', required: true, delete: false,
            title: controls.publicFieldTitle ? '用途' : privateField },
        ] }));
      } else if (url.pathname === routes.todo && req.method === 'POST') {
        const failure = controls.todoFailures.shift();
        if (failure) {
          res.statusCode = failure.status;
          if (failure.retryAfter !== undefined) res.setHeader('Retry-After', failure.retryAfter);
          data({ internal: privateField });
          return;
        }
        const { pageNo, pageSize } = JSON.parse(body) as { pageNo: number; pageSize: number };
        const offset = (pageNo - 1) * pageSize;
        data(requestIds.slice(offset, offset + pageSize).map((id, index) => {
          const row = {
            requestId: rawNumber(id), requestName: `合成待办 ${offset + index + 1}`,
            workflowId: rawNumber(workflowId), privateNotes: privateField, pcUrl: todoLink(id, offset + index),
          };
          return controls.lowercaseTodo
            ? { requestid: row.requestId, requestname: row.requestName, workflowid: row.workflowId, privateNotes: privateField,
              requestMark: 'TEST-021', creatorName: '合成发起人', receiveTime: '2026-11-24 10:15:00',
              currentNodeInfo: [{ nodeName: '复核' }], pcUrl: row.pcUrl }
            : row;
        }));
      } else if (url.pathname === routes.count && req.method === 'POST') {
        data({ count: String(requestIds.length) });
      } else if ([routes.handled, routes.all].includes(url.pathname) && req.method === 'POST') {
        const query = JSON.parse(body);
        data(query.pageNo === 1 && query.condition?.requestname === '出差'
          ? [{ requestid: rawNumber(requestId), workflowid: rawNumber(workflowId), requestname: '合成出差单', flowStatus: -99, creatorId: '123' }] : []);
      } else if (url.pathname === routes.requestLogs && req.method === 'GET') {
        const { pageNumber, pageSize } = JSON.parse(url.searchParams.get('otherParams')!);
        // This E10 deployment offsets pages by its default ten even when a smaller limit is requested.
        const rows = [requestIds[0]!, requestIds[2]!].map(id => ({ id: rawNumber(id), targetId: rawNumber(controls.logWrongTarget ? requestIds[1]! : requestId),
          commentor: { id: rawNumber(operatorId), avatar: privateField }, stepName: '审批', commentType: 'submit',
          commentName: '提交', addTime: 1656600732000, content: '合成意见' }));
        data(rows.slice((pageNumber - 1) * 10, (pageNumber - 1) * 10 + pageSize));
      } else if (url.pathname === routes.mine && req.method === 'POST') {
        data([{ requestid: rawNumber(requestId), requestname: '合成待提交申请', workflowid: rawNumber(workflowId),
          flowStatus: { code: 6, desc: '待提交' }, creatorId: rawNumber(controls.wrongListOwner ? requestIds[1]! : operatorId),
          privateNotes: privateField }]);
      } else if (url.pathname === routes.approvalList && req.method === 'GET') {
        res.end(JSON.stringify({ message: { errcode: 0 }, pageNo: 1, pageSize: 5, nextPage: 0,
          requests: [{ id: rawNumber(requestId), formId: rawNumber(formId), name: '合成审批单', delete: false }] }));
      } else if (url.pathname === routes.approvalData && req.method === 'GET') {
        res.end(JSON.stringify({ message: { errcode: 0 }, ...approvalData }));
      } else if (url.pathname === routes.approvalBatch && req.method === 'POST') {
        res.end(JSON.stringify({ message: { errcode: 0 }, flowInfos: [approvalData] }));
      } else if (url.pathname === routes.fileInfo && req.method === 'POST') {
        data({ pageNo: 1, pageSize: 1, totalCount: 1, hasNext: false,
          result: [{ fileId: rawNumber(fieldId), fileName: 'fixture.txt', size: '3', type: 'text/plain' }] });
      } else if (url.pathname === routes.preview && req.method === 'POST') {
        data({ previewUrl: previewLink });
      } else if (url.pathname === routes.download && req.method === 'GET' && url.searchParams.get('userid') === operatorId) {
        res.setHeader('Content-Type', 'text/plain');
        res.end('abc');
      } else if ([routes.detail, routes.coreDetail].includes(url.pathname) && req.method === 'GET') {
        data({
          workflowBaseInfo: {
            requestId: rawNumber(controls.wrongDetailId ? requestIds[1]! : requestId), workflowId: rawNumber(workflowId),
            requestName: '合成申请', flowStatus: { code: '6', desc: '待处理' }, privateNotes: privateField,
            ...(controls.editableDraftDetail ? { userId: rawNumber(operatorId), canEdit: true, flowStatus: { code: 6, desc: '待提交' } } : {}),
          },
          formData: { ...(controls.editableDraftDetail ? { formId: rawNumber(formId) } : {}), dataDetails: [{
            id: rawNumber(requestId), rowId: 'row-1', subForm: { id: 'form-1' }, dataIndex: 1,
            content: rawNumber(decimal),
            formField: { id: 'field-1', dataKey: 'amount', title: '金额', type: 'number', ignored: privateField },
            dataOptions: [{ optionId: 'option-1', content: true, type: 'flag', ignored: privateField }],
            privateNotes: privateField,
          }], internal: privateField },
          otherForm: privateField,
          ...(controls.editableDraftDetail ? { workflowRequestLogs: controls.submittedDraftDetail ? [{ logType: 'SUBMIT' }] : [] } : {}),
          ...(url.pathname === routes.coreDetail ? { workflowRequestLogs: [{ id: rawNumber(requestIds[1]!),
            requestId: rawNumber(requestId), workflowId: rawNumber(workflowId), userId: rawNumber(operatorId),
            logType: 'SUBMIT', remark: '合成签字意见' }] } : {}),
        });
      } else {
        res.statusCode = 404;
        data(null);
      }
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

  const connection = {
    provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
    webBaseUrl: 'https://oa-web.example.invalid',
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId,
    appKeyRef: 'env:OA_FIXTURE_APP_KEY', appSecretRef: 'env:OA_FIXTURE_APP_SECRET',
  };
  const saveConfig = () => writeFile(join(home, 'config.json'), JSON.stringify({
    schemaVersion: 1, defaultProfile: 'first', connections: { oa: connection },
    profiles: { first: { connections: { oa: 'oa' } }, second: { connections: { oa: 'oa' } } },
  }), { mode: 0o600 });
  await saveConfig();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: masterKey,
    OA_FIXTURE_APP_KEY: appKey, OA_FIXTURE_APP_SECRET: appSecret,
  };

  function run(args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        env,
        timeout: 15_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.end(stdin);
    });
  }

  envelope(await run(['auth', 'login']));
  return { run, home, env, history, controls, connection, saveConfig };
}

function envelope(result: { code: number; stdout: string; stderr: string }, expectedCode = 0) {
  for (const secret of [masterKey, appKey, appSecret, accessToken, refreshToken, authorizationCode, privateField]) {
    assert.equal((result.stdout + result.stderr).includes(secret), false, 'Workflow output leaked a fixture secret or unprojected field');
  }
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, body.error?.code);
  assert.equal(body.ok, expectedCode === 0);
  assert.equal(body.schemaVersion, 1);
  return body;
}

test('field options reads the exact operator and field, preserves zero and Long IDs, and reports the last page', async t => {
  const f = await setup(t);
  const result = envelope(await f.run(['oa', 'workflow', 'form', 'options', '--field-id', fieldId, '--page-size', '2'])).data;
  assert.deepEqual(result, { fieldId, page: 1, pageSize: 2, total: 2, nextPage: null,
    items: [{ optionId: '0', name: '普通' }, { optionId: fieldId, name: '重点' }] });
  const call = f.history.find(item => item.url.pathname === routes.fieldOptions)!;
  assert.match(call.body, new RegExp('"userid":' + operatorId + '[,}]'));
  assert.match(call.body, new RegExp('"fieldId":' + fieldId + '[,}]'));
});

test('request actions preserves node and button IDs, distinguishes empty menus, and rejects a mismatched node', async t => {
  const f = await setup(t);
  const args = ['oa', 'workflow', 'request', 'actions', '--request-id', requestId];
  const found = envelope(await f.run(args)).data;
  assert.deepEqual(found, { requestId, items: [{ nodeId: formId, menuId: fieldId, menuKey: '83', menuType: 'flow_info',
    label: '查看详情', actionType: null, customActionId: null }] });
  const query = f.history.find(r => r.url.pathname === routes.actions)!.url.searchParams;
  assert.equal(query.get('userid'), operatorId);
  assert.equal(query.get('requestId'), requestId);
  assert.deepEqual(envelope(await f.run([...args, '--node-id', requestIds[4]!])).data.items, []);
  assert.equal(envelope(await f.run([...args, '--node-id', requestIds[1]!]), 6).error.code, 'OA_WORKFLOW_ACTIONS_RESPONSE_INVALID');
});

test('search --resolve-form returns the sole candidate and its live fields in four OA requests', async t => {
  const f = await setup(t);
  const response = envelope(await f.run(['oa', 'workflow', 'search', '--keyword', '用印', '--resolve-form']));
  assert.equal(response.operation, 'oa.workflow.search');
  assert.deepEqual(response.data, {
    items: [{ workflowId, workflowName, formId }], matchCount: 1, truncated: false,
    resolvedForm: { workflowId, workflowName, formId, source: 'creatable-list', fields: [
      { fieldId, subFormId: '-1', dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
    ] },
  });
  assert.deepEqual(f.history.map(request => request.url.pathname), [
    routes.authorize, routes.token, routes.person, routes.creatable, routes.creatable, routes.fields,
  ]);
});

test('form context CLI reads the exact creatable workflow with no generic write policy', async t => {
  const f = await setup(t);
  f.controls.publicFieldTitle = true;
  const response = envelope(await f.run(['oa', 'workflow', 'form', 'context', '--workflow-id', workflowId]));
  assert.equal(response.operation, 'oa.workflow.form.context');
  assert.equal(response.data.formId, formId);
  assert.deepEqual(response.data.fields, [{ fieldId, subFormId: '-1', name: '用途', sectionName: null, componentKey: 'Text',
    required: true, cliInput: 'supported', valueSource: 'unknown', value: null, needsInput: null }]);
  for (const selector of [['--workflow-name', workflowName], ['--keyword', '用印', '--limit', '1']]) {
    const before = f.history.length;
    const found = envelope(await f.run(['oa', 'workflow', 'form', 'context', ...selector]));
    assert.deepEqual(found.data, { ...response.data, workflowName });
    assert.deepEqual(f.history.slice(before).map(request => request.url.pathname),
      [routes.person, routes.creatable, routes.creatable, routes.formInfo, routes.fields]);
  }
});

test('todo shortcut, API and MCP preserve pending PC links through the same output contract', async (t) => {
  const f = await setup(t);
  f.controls.lowercaseTodo = true;
  const direct = envelope(await f.run([...todo, '--page-size', '2']));
  const api = envelope(await f.run(['api', 'call', 'oa.workflow.todo', '--json', '{"pageSize":2}']));
  assert.equal(direct.operation, 'oa.workflow.todo');
  assert.equal(api.operation, direct.operation);
  assert.deepEqual(api.data, direct.data);
  assert.deepEqual(direct.data.items, requestIds.slice(0, 2).map((id, index) => ({
    requestId: id, workflowId, requestName: `合成待办 ${index + 1}`,
    requestMark: 'TEST-021', creatorName: '合成发起人', receiveTime: '2026-11-24 10:15:00', currentNodeNames: ['复核'],
    pcUrl: todoLink(id, index),
  })));
  const mcp = await createToolExecutor({ config: { env: f.env, homeDir: f.home }, tools: ['oa.workflow.todo'] });
  const [tool] = await mcp.list();
  assert.ok(tool);
  assert.equal(tool.name, 'huaqing_oa_workflow_todo');
  assert.ok(tool.outputSchema);
  const validate = new Ajv({ strict: true, ownProperties: true }).compile(tool.outputSchema as AnySchema);
  const result = await mcp.call(tool.name, { input: { pageSize: 2 } });
  assert.equal(result.isError, false);
  const structured = result.structuredContent as { data: typeof direct.data };
  assert.deepEqual(structured.data, direct.data);
  const text = result.content[0];
  assert.ok(text?.type === 'text');
  assert.deepEqual(JSON.parse(text.text), structured);
  assert.equal(validate(structured), true, JSON.stringify(validate.errors));
  const withoutLink = structuredClone(structured);
  delete withoutLink.data.items[0].pcUrl;
  assert.equal(validate(withoutLink), false, 'MCP must advertise pcUrl as a stable field');
  const invalidLink = structuredClone(structured);
  invalidLink.data.items[0].pcUrl = 17;
  assert.equal(validate(invalidLink), false, 'MCP must restrict pcUrl to string or null');
  invalidLink.data.items[0].pcUrl = null;
  assert.equal(validate(invalidLink), true, JSON.stringify(validate.errors));
  const nextCursor = direct.data.pagination.nextCursor;
  assert.ok(typeof nextCursor === 'string' && nextCursor.length > 0);
  assert.deepEqual(direct.data.pagination, { page: 1, pageSize: 2, pagesRead: 1, hasMore: null, nextCursor, truncated: true });
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token,
    routes.person, routes.todo, routes.person, routes.todo, routes.person, routes.todo]);
  for (const person of f.history.filter(request => request.url.pathname === routes.person)) {
    assert.deepEqual(JSON.parse(person.body), { ids: [operatorId], current: 1, pageSize: 100, returnFieldList: ['id', 'username', 'department'] });
  }
  for (const request of f.history.filter(record => record.url.pathname === routes.todo)) {
    assert.equal(request.method, 'POST');
    assert.deepEqual([...request.url.searchParams], [['access_token', accessToken]]);
    assert.match(request.body, new RegExp(`"userid":${operatorId}[,}]`));
    assert.deepEqual(JSON.parse(request.body.replace(`"userid":${operatorId}`, `"userid":"${operatorId}"`)), {
      userid: operatorId, pageNo: 1, pageSize: 2, condition: { resultDataParam: { needCurrentNode: true } },
    });
  }
});

test('todo page and item bounds return continuations and --all completes from the cursor', async (t) => {
  const f = await setup(t);
  const limitedPages = envelope(await f.run([...todo, '--page-size', '2', '--all', '--max-pages', '1'])).data;
  const limitedItems = envelope(await f.run([...todo, '--page-size', '2', '--all', '--max-items', '3'])).data;
  assert.deepEqual(limitedItems, limitedPages);
  assert.deepEqual(limitedItems.items.map((item: { requestId: string }) => item.requestId), requestIds.slice(0, 2));
  assert.equal(limitedItems.pagination.hasMore, null);
  assert.equal(limitedItems.pagination.truncated, true);
  const resumed = envelope(await f.run([...todo, '--cursor', limitedItems.pagination.nextCursor, '--all'])).data;
  assert.deepEqual(resumed.items.map((item: { requestId: string }) => item.requestId), requestIds.slice(2));
  assert.deepEqual(resumed.pagination, { page: 2, pageSize: 2, pagesRead: 2, hasMore: false, nextCursor: null, truncated: false });
  assert.deepEqual(f.history.filter(request => request.url.pathname === routes.todo).map(request => JSON.parse(request.body).pageNo), [1, 1, 2, 3]);
  assert.equal(f.history.filter(request => request.url.pathname === routes.person).length, 3);
});

test('todo cursor is rejected across profiles or a different configured operator', async (t) => {
  const f = await setup(t);
  const cursor = envelope(await f.run([...todo, '--page-size', '2'])).data.pagination.nextCursor;
  envelope(await f.run(['auth', 'login', '--profile', 'second']));
  assert.equal(envelope(await f.run([...todo, '--cursor', cursor, '--profile', 'second']), 2).error.code, 'OA_WORKFLOW_CURSOR_INVALID');
  f.connection.operatorId = '9007199254740993124';
  await f.saveConfig();
  assert.equal(envelope(await f.run([...todo, '--cursor', cursor]), 2).error.code, 'OA_WORKFLOW_CURSOR_INVALID');
  assert.equal(f.history.filter(request => request.url.pathname === routes.todo).length, 1);
});

test('detail passes exact query IDs, projects precise form values, saves output and rejects a mismatched request', async (t) => {
  const f = await setup(t);
  const direct = envelope(await f.run([...detail, '--request-id', requestId]));
  assert.equal(direct.operation, 'oa.workflow.detail');
  assert.deepEqual(direct.data, {
    requestId, workflowId, requestName: '合成申请', status: { code: '6', label: '待处理' },
    formData: { dataDetails: [{
      detailId: requestId, rowId: 'row-1', fieldId: 'field-1', subFormId: 'form-1', dataIndex: 1,
      dataKey: 'amount', title: '金额', type: 'number', content: decimal,
      options: [{ optionId: 'option-1', content: true, type: 'flag' }],
    }] },
  });
  const output = join(f.home, '详情 result.json');
  const saved = envelope(await f.run(['api', 'call', 'oa.workflow.detail', '--json', JSON.stringify({ requestId }), '--output', output]));
  const content = await readFile(output);
  assert.deepEqual(JSON.parse(content.toString('utf8')), direct.data);
  assert.deepEqual(saved.data, { path: output, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
  f.controls.wrongDetailId = true;
  const mismatch = envelope(await f.run([...detail, '--request-id', requestId]), 6);
  assert.equal(mismatch.error.code, 'OA_WORKFLOW_RESPONSE_INVALID');
  assert.equal(mismatch.data, null);
  assert.deepEqual(f.history.map(request => request.url.pathname), [
    routes.authorize, routes.token, routes.person, routes.detail, routes.person, routes.detail, routes.person, routes.detail,
  ]);
  for (const request of f.history.filter(record => record.url.pathname === routes.detail)) {
    assert.equal(request.method, 'GET');
    assert.equal(request.body, '');
    assert.deepEqual([...request.url.searchParams].sort(), [['access_token', accessToken], ['requestId', requestId], ['userid', operatorId]]);
  }
});

test('documented workflow count and core detail are available through normal CLI commands', async t => {
  const f = await setup(t);
  const count = envelope(await f.run(['oa', 'workflow', 'todo-count', '--workflow-id', workflowId, '--disturb-data-type', '1']));
  assert.equal(count.operation, 'oa.workflow.todo.count');
  assert.deepEqual(count.data, { count: '5' });
  const query = f.history.find(row => row.url.pathname === routes.count)!;
  assert.deepEqual(JSON.parse(query.body).condition, { workflowid: workflowId });
  const core = envelope(await f.run(['oa', 'workflow', 'request', 'get', '--request-id', requestId, '--include-logs', '--log-limit', '1']));
  assert.equal(core.operation, 'oa.workflow.request.get');
  assert.equal(core.data.requestId, requestId);
  assert.deepEqual(core.data.logs, [{ id: requestIds[1], logType: 'SUBMIT', userId: operatorId, operateDatetime: null, remark: '合成签字意见' }]);
  assert.equal(f.history.find(row => row.url.pathname === routes.coreDetail)?.url.searchParams.get('pageSize'), '1');
  assert.ok(f.history.every(row => row.url.pathname !== routes.detail && row.url.pathname !== routes.todo));
});

test('my-workflow lookup lists owned request IDs and links independently of template search', async t => {
  const f = await setup(t);
  const command = ['oa', 'workflow', 'request', 'list-mine', '--page', '2', '--page-size', '20', '--workflow-id', workflowId];
  const found = envelope(await f.run(command));
  assert.equal(found.operation, 'oa.workflow.request.list.mine');
  assert.deepEqual(found.data, { page: 2, pageSize: 20, total: null, hasMore: false, items: [{
    requestId, workflowId, requestName: '合成待提交申请', status: { code: '6', label: '待提交' },
    formUrl: `https://oa-web.example.invalid/sp/workflow/flowpage/view/${requestId}`,
  }] });
  const query = f.history.find(row => row.url.pathname === routes.mine)!;
  assert.equal(query.method, 'POST');
  assert.match(query.body, new RegExp(`"userid":${operatorId}(?=[,}])`, 'u'));
  assert.deepEqual(JSON.parse(query.body).condition, { workflowid: workflowId, resultDataParam: { needSpecificWfIds: true } });
  assert.equal(JSON.parse(query.body).mergeShow, false);
  assert.ok(f.history.every(row => row.url.pathname !== routes.creatable));
  assert.equal(JSON.stringify(found.data).includes(privateField), false);

  f.controls.wrongListOwner = true;
  assert.equal(envelope(await f.run(command), 6).error.code, 'OA_WORKFLOW_RESPONSE_INVALID');
});

test('pending request title and workflow filters are applied before paging and bound to the cursor', async t => {
  const f = await setup(t);
  const title = '合成';
  const filters = ['--request-name', title, '--workflow-id', workflowId];
  const first = envelope(await f.run([...todo, ...filters, '--page-size', '1']));
  const { nextCursor } = first.data.pagination;
  assert.ok(nextCursor);
  const before = f.history.filter(entry => entry.url.pathname === routes.todo).length;
  for (const args of [[], ['--request-name', title], ['--workflow-id', workflowId, '--request-name', '其他']]) {
    assert.equal(envelope(await f.run([...todo, '--cursor', nextCursor, ...args]), 2).error.code, 'OA_WORKFLOW_CURSOR_INVALID');
  }
  assert.equal(f.history.filter(entry => entry.url.pathname === routes.todo).length, before);
  const next = envelope(await f.run([...todo, '--cursor', nextCursor, ...filters]));
  assert.notEqual(next.data.items[0].requestId, first.data.items[0].requestId);
  const pages = f.history.filter(entry => entry.url.pathname === routes.todo).map(entry => JSON.parse(entry.body));
  const condition = { workflowid: workflowId, resultDataParam: { needSpecificWfIds: true, needCurrentNode: true }, requestname: title };
  assert.deepEqual(pages.map(page => [page.pageNo, page.condition]), [[1, condition], [2, condition]]);
  assert.equal(envelope(await f.run([...todo, '--workflow-id', '123']), 6).error.code, 'OA_WORKFLOW_RESPONSE_INVALID');
});

test('handled and participant lists apply OA title and workflow filters before paging and allow other originators', async t => {
  const f = await setup(t);
  for (const kind of ['handled', 'all'] as const) {
    const args = ['oa', 'workflow', 'request', `list-${kind}`, '--page-size', '1', '--request-name', '出差', '--workflow-id', workflowId];
    const first = envelope(await f.run(args));
    assert.equal(first.operation, `oa.workflow.request.list.${kind}`);
    assert.deepEqual(first.data.items.map((item: { requestId: string; status: { code: string } }) => [item.requestId, item.status.code]), [[requestId, '-99']]);
    assert.equal(first.data.hasMore, null);
    const query = f.history.find(r => r.url.pathname === routes[kind])!;
    assert.deepEqual(JSON.parse(query.body).condition, { workflowid: workflowId, resultDataParam: { needSpecificWfIds: true }, requestname: '出差' });
    assert.match(query.body, new RegExp(`"userid":${operatorId}(?=[,}])`, 'u'));
    const last = envelope(await f.run([...args, '--page', '2'])).data;
    assert.deepEqual([last.items, last.hasMore], [[], false]);
  }
});

test('signing opinion pages use the OpenAPI query, project only the requested page and check every target', async t => {
  const f = await setup(t);
  const args = ['oa', 'workflow', 'request', 'logs', '--request-id', requestId, '--page-size', '1'];
  const second = envelope(await f.run([...args, '--page', '2']));
  assert.equal(second.operation, 'oa.workflow.request.logs');
  assert.deepEqual(second.data, { requestId, page: 2, pageSize: 1, hasMore: null, items: [{ id: requestIds[2],
    userId: operatorId, stepName: '审批', commentType: 'submit', commentName: '提交', addTime: '1656600732000', content: '合成意见' }] });
  const query = f.history.find(r => r.url.pathname === routes.requestLogs)!;
  assert.equal(query.url.searchParams.get('userid'), operatorId);
  assert.equal(query.url.searchParams.get('requestId'), requestId);
  assert.deepEqual(JSON.parse(query.url.searchParams.get('otherParams')!), { pageNumber: 1, pageSize: 10 });
  assert.equal(JSON.stringify(second.data).includes(privateField), false);
  const end = envelope(await f.run([...args, '--page', '3'])).data;
  assert.deepEqual([end.items,end.hasMore], [[],false]);
  f.controls.logWrongTarget = true;
  assert.equal(envelope(await f.run([...args, '--page', '2']), 6).error.code, 'OA_WORKFLOW_RESPONSE_INVALID');
});

test('draft inspection verifies one selected request before continuing it and projects no form data', async t => {
  const f = await setup(t);
  f.controls.editableDraftDetail = true;
  const command = ['oa', 'workflow', 'draft', 'inspect', '--request-id', requestId];
  const observed = envelope(await f.run(command));
  assert.equal(observed.operation, 'oa.workflow.draft.inspect');
  assert.deepEqual(observed.data, { requestId,
    formUrl: `https://oa-web.example.invalid/sp/workflow/flowpage/view/${requestId}`,
    draftAssessment: { workflowId, formId, continuation: 'editable' },
  });
  assert.ok(f.history.some(row => row.url.pathname === routes.detail && row.url.searchParams.get('requestId') === requestId));
  f.controls.submittedDraftDetail = true;
  assert.deepEqual(envelope(await f.run(command)).data, { requestId, formUrl: null, draftAssessment: null });
  f.controls.wrongDetailId = true;
  assert.equal(envelope(await f.run(command), 6).error.code, 'OA_WORKFLOW_RESPONSE_INVALID');
});

test('MCP can list and inspect my drafts with read access through the same OA contracts', async t => {
  const f = await setup(t);
  f.controls.editableDraftDetail = true;
  const mcp = await createToolExecutor({ config: { env: f.env, homeDir: f.home },
    tools: ['oa.workflow.request.list.mine', 'oa.workflow.draft.inspect'] });
  const tools = (await mcp.list()).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(tools.map(tool => tool.name), ['huaqing_oa_workflow_draft_inspect', 'huaqing_oa_workflow_request_list_mine']);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  const page = await mcp.call('huaqing_oa_workflow_request_list_mine', { input: { workflowId } });
  assert.equal(page.isError, false);
  const items = (page.structuredContent as { data: { items: unknown[] } }).data.items;
  assert.equal(items.length, 1);
  const { requestId: candidateId } = items[0] as { requestId: string };
  assert.equal(candidateId, requestId);
  const detail = await mcp.call('huaqing_oa_workflow_draft_inspect', { input: { requestId: candidateId } });
  assert.equal(detail.isError, false);
  assert.deepEqual((detail.structuredContent as { data: unknown }).data, { requestId, formUrl: `https://oa-web.example.invalid/sp/workflow/flowpage/view/${requestId}`,
    draftAssessment: { workflowId, formId, continuation: 'editable' } });
});

test('documented form metadata and attachment commands work through the normal CLI', async t => {
  const f = await setup(t);
  const form = envelope(await f.run(['oa', 'workflow', 'form', 'info', '--workflow-id', workflowId, '--need-main-form-info']));
  assert.equal(form.operation, 'oa.workflow.form.info');
  assert.deepEqual(form.data.mainForms.map((row: { formId: string }) => row.formId), [formId]);
  assert.equal(form.data.detailFields, null);
  const info = envelope(await f.run(['oa', 'file', 'info', '--json', JSON.stringify({ fileIds: [fieldId] })]));
  assert.equal(info.operation, 'oa.file.info');
  assert.equal(info.data.items[0].fileId, fieldId);
  assert.deepEqual(info.data.missingFileIds, []);
  const targetPath = join(f.home, 'attachment.txt');
  const download = envelope(await f.run(['oa', 'file', 'download', '--file-id', fieldId, '--target-path', targetPath]));
  assert.equal(download.operation, 'oa.file.download');
  assert.equal(download.data.bytes, 3);
  assert.equal(download.data.sha256, createHash('sha256').update('abc').digest('hex'));
  assert.equal(await readFile(targetPath, 'utf8'), 'abc');
});

test('approval data, batch lookup and attachment preview use the shared public CLI operations', async t => {
  const f = await setup(t);
  const list = envelope(await f.run(['oa', 'workflow', 'approval-data', 'list', '--form-id', formId, '--page', '1', '--page-size', '5']));
  assert.equal(list.operation, 'oa.workflow.approval.data.list');
  assert.equal(list.data.nextPage, null); assert.equal(list.data.items[0].approvalDataId, requestId);
  const single = envelope(await f.run(['oa', 'workflow', 'approval-data', 'get', '--approval-data-id', list.data.items[0].approvalDataId]));
  assert.equal(single.operation, 'oa.workflow.approval.data.get');
  assert.equal(single.data.approvalDataId, requestId);
  assert.deepEqual(single.data.fileDownloadUrls, { 附件: attachmentLink });
  assert.deepEqual(single.data.formData.dataDetails, { 金额: decimal });

  const batch = envelope(await f.run(['oa', 'workflow', 'approval-data', 'batch-get', '--input', '-'],
    JSON.stringify({ approvalDataIds: [requestId, requestIds[1]] })));
  assert.equal(batch.operation, 'oa.workflow.approval.data.batch.get');
  assert.deepEqual(batch.data, { items: [single.data], missingApprovalDataIds: [requestIds[1]] });

  const preview = envelope(await f.run(['oa', 'file', 'preview', '--file-id', fieldId, '--plug-type', 'YOZO_FCS']));
  assert.equal(preview.operation, 'oa.file.preview');
  assert.deepEqual(preview.data, { fileId: fieldId, plugType: 'YOZO_FCS', previewUrl: previewLink });
  const direct = envelope(await f.run(['api', 'call', 'oa.file.preview', '--json', JSON.stringify({ fileId: fieldId, plugType: 'YOZO_FCS' })]));
  assert.deepEqual(direct.data, preview.data);
  assert.equal(f.history.find(row => row.url.pathname === routes.approvalBatch)?.url.searchParams.get('flowIds'), requestIds.slice(0, 2).join(','));
  assert.equal(f.history.find(row => row.url.pathname === routes.preview)?.body, `{"fileId":${fieldId},"plugType":"YOZO_FCS"}`);
});

test('numeric personnel IDs fail verification before any workflow request', async (t) => {
  const f = await setup(t);
  f.controls.numericPersonId = true;
  const failed = envelope(await f.run([...todo, '--page-size', '2']), 6);
  assert.equal(failed.error.code, 'OA_PROTOCOL_ERROR');
  assert.equal(failed.data, null);
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.person]);
});

test('transient 503 retries only the workflow read', async (t) => {
  const f = await setup(t);
  f.controls.todoFailures.push({ status: 503 }, { status: 503 });
  const recovered = envelope(await f.run([...todo, '--page-size', '2']));
  assert.equal(recovered.data.items.length, 2);
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.person, routes.todo, routes.todo, routes.todo]);
  const wireBodies = f.history.filter(request => request.url.pathname === routes.todo).map(request => request.body);
  assert.equal(new Set(wireBodies).size, 1);
});

test('429 beyond the remaining budget and 403 fail without replay', async (t) => {
  const f = await setup(t);
  f.controls.todoFailures.push({ status: 429, retryAfter: '120' });
  const limited = envelope(await f.run([...todo, '--page-size', '2', '--timeout', '5000']), 5);
  assert.equal(limited.error.code, 'OA_RATE_LIMITED');
  assert.equal(limited.data, null);
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.person, routes.todo]);
  f.controls.todoFailures.push({ status: 403 });
  const denied = envelope(await f.run([...todo, '--page-size', '2']), 4);
  assert.equal(denied.error.code, 'OA_PERMISSION_DENIED');
  assert.equal(denied.data, null);
  assert.deepEqual(f.history.map(request => request.url.pathname), [routes.authorize, routes.token, routes.person, routes.todo, routes.person, routes.todo]);
});
