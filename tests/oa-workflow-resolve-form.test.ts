import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createToolExecutor } from '../src/mcp-server/operations.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import type { Envelope } from '../src/runtime/envelope.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';

const operation = 'oa.workflow.form.resolve';
const searchOperation = 'oa.workflow.search';
const operatorId = '9007199254740993001';
const workflowId = '9007199254740993002', otherWorkflowId = '9007199254740993003';
const formId = '9007199254740993004', otherFormId = '9007199254740993005';
const requestId = '9007199254740993006', fieldId = '9007199254740993007', subFormId = '9007199254740993008';
const otherRequestId = '9007199254740993009';
const workflowName = '差旅费报销';
const accessToken = 'SYNTHETIC_WORKFLOW_RESOLVE_TOKEN';
const privateValue = 'synthetic-private-workflow-resolve-canary';
const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;
const routes = {
  people: '/api/hrm/restful/queryEmployee',
  creatable: '/api/workflow/list/paService/v1/getCreateWorkflowList',
  history: '/api/workflow/list/paService/v1/getAllWorkflowRequestList',
  detail: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
  fields: '/workflow/v2/getFieldById',
  formInfo: '/api/workflow/pathdef/openapi/getFormInfo',
};

interface Replies {
  expenseBindings?: boolean;
  personal?: unknown[];
  team?: unknown[];
  history?: unknown[];
  details?: Record<string, unknown>;
  configuredFormId?: string;
  definedForms?: unknown[];
}
interface Call {
  path: string;
  url: URL;
  method: string;
  bodyText?: string;
  body?: Record<string, unknown>;
}

const creatableRow = (id: string, name: string, form?: string) => ({
  id: raw(id), workflowName: name, ...(form === undefined ? {} : { formId: raw(form) }),
});
const historyRow = (id: string, form?: string) => ({ requestid: raw(id), workflowid: raw(workflowId),
  ...(form === undefined ? {} : { formId: raw(form) }) });
const detailReply = (id: string, form: string) => ({
  workflowBaseInfo: { requestId: raw(id), workflowId: raw(workflowId), userId: raw(operatorId) },
  formData: { form: { id: raw(form) }, dataDetails: [{ content: privateValue }] },
});

async function fixture(t: TestContext, replies: Replies) {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-workflow-resolve-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'resolve', profiles: { resolve: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'synthetic-resolve-tenant',
      corpId: 'synthetic-resolve-corp', operatorId, appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET',
      ...(replies.expenseBindings ? {
        travelExpense: { workflowId, formId, bindingVerification: 'creatable-workflow' },
        homeTravelExpense: { workflowId: otherWorkflowId, formId: otherFormId, bindingVerification: 'creatable-workflow' },
      } : {}),
      ...(replies.configuredFormId === undefined ? {} : { workflowDrafts: [{
        workflowId, formId: replies.configuredFormId, bindingRequestId: '19', fields: [{ fieldId, componentKey: 'Text' }],
      }] }),
    } },
  }), { mode: 0o600 });
  const calls: Call[] = [];
  const success = (data: unknown) => Response.json({ message: { errcode: 0 }, data });
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    const path = url.pathname.slice('/papi/openapi'.length);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    const body = bodyText !== undefined
      ? JSON.parse(bodyText, (key, value, context?: { source?: string }) =>
        key === 'userid' && typeof value === 'number' ? context?.source : value) as Record<string, unknown>
      : undefined;
    calls.push({ path, url, method: init?.method ?? 'GET', ...(body === undefined || bodyText === undefined ? {} : { body, bodyText }) });
    if (path === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_WORKFLOW_RESOLVE_CODE' });
    if (path === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken,
      refreshToken: 'SYNTHETIC_WORKFLOW_RESOLVE_REFRESH', expires_in: 7200 });
    if (path === routes.people) return success({ current: 1, pageSize: 100, total: 1,
      data: [{ id: operatorId, username: 'OA fixture operator' }] });
    if (path === routes.creatable) {
      assert.ok(body?.wfpCode === 0 || body?.wfpCode === 1);
      return success(body.wfpCode === 0 ? replies.personal ?? [] : replies.team ?? []);
    }
    if (path === routes.history) return success(replies.history ?? []);
    if (path === routes.formInfo) return Response.json({ message: { errcode: 0 }, mainFormList: replies.definedForms ?? [] });
    if (path === routes.detail) {
      const id = url.searchParams.get('requestId');
      assert.ok(id);
      return success(replies.details?.[id] ?? detailReply(requestId, formId));
    }
    if (path === routes.fields) return Response.json({ message: { errcode: 0 }, formFields: [{
      id: raw(fieldId), subFormId: raw(subFormId), dataKey: 'purpose', componentKey: 'Text',
      required: true, delete: false, title: privateValue, options: [privateValue],
    }] });
    assert.fail(`Unexpected workflow form resolution endpoint: ${path}`);
  });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(root, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 120).toString('base64'),
    APP_KEY: 'SYNTHETIC_WORKFLOW_RESOLVE_KEY', APP_SECRET: 'SYNTHETIC_WORKFLOW_RESOLVE_SECRET' } },
    profile: 'resolve', signal: new AbortController().signal, timeoutMs: 5000 };
  await runOaAuth('login', context);
  calls.length = 0;
  return { calls, config: context.config, resolve: (input: Record<string, unknown>) => execute(operation, input, context),
    context: (input: Record<string, unknown>) => execute('oa.workflow.form.context', input, context),
    search: (input: Record<string, unknown>) => execute(searchOperation, input, context) };
}

function callsTo(calls: Call[], path: string): Call[] { return calls.filter(call => call.path === path); }
function fieldRead(calls: Call[]): void {
  const fieldCalls = callsTo(calls, routes.fields);
  assert.equal(fieldCalls.length, 1);
  assert.equal(fieldCalls[0]!.method, 'GET');
  assert.equal(fieldCalls[0]!.url.searchParams.get('id'), formId);
  assert.equal(fieldCalls[0]!.url.searchParams.get('userid'), operatorId);
  assert.equal(fieldCalls[0]!.url.searchParams.get('access_token'), accessToken);
}

test('resolves an exact name from both creatable scopes and returns safe fields with full precision IDs', async t => {
  const f = await fixture(t, { personal: [creatableRow(otherWorkflowId, workflowName + '旧版', otherFormId)],
    team: [creatableRow(workflowId, workflowName, formId)] });
  assert.deepEqual(await f.resolve({ workflowName }), { workflowId, workflowName, formId, source: 'creatable-list', fields: [
    { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
  ] });
  const creatable = callsTo(f.calls, routes.creatable);
  assert.deepEqual(creatable.map(call => call.body?.wfpCode).sort(), [0, 1]);
  for (const call of creatable) {
    assert.equal(call.method, 'POST');
    assert.equal(call.body?.userid, operatorId);
    assert.match(call.bodyText!, new RegExp(`"userid":${operatorId}(?=[,}])`, 'u'));
    assert.equal(call.url.searchParams.get('access_token'), accessToken);
  }
  fieldRead(f.calls);
  assert.equal(callsTo(f.calls, routes.history).length + callsTo(f.calls, routes.detail).length, 0);
});

test('resolves the configured form for a listed exact workflow without history reads', async t => {
  const f = await fixture(t, { configuredFormId: formId, team: [{ id: raw(workflowId) }] });
  assert.deepEqual(await f.resolve({ workflowId }), { workflowId, workflowName: null, formId, source: 'configured', fields: [
    { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
  ] });
  fieldRead(f.calls);
  assert.equal(callsTo(f.calls, routes.history).length + callsTo(f.calls, routes.detail).length, 0);
});

test('confirms an instance-derived form through exact workflow history and detail before reading fields', async t => {
  const f = await fixture(t, { team: [creatableRow(workflowId, workflowName)], history: [historyRow(requestId, formId)] });
  assert.deepEqual(await f.resolve({ workflowId }), { workflowId, workflowName, formId, source: 'workflow-instance', fields: [
    { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
  ] });
  const history = callsTo(f.calls, routes.history);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.method, 'POST');
  assert.equal(history[0]!.body?.userid, operatorId);
  const condition = history[0]!.body?.condition as { workflowid?: unknown; resultDataParam?: Record<string, unknown> };
  assert.equal(condition.workflowid, workflowId);
  assert.equal(condition.resultDataParam?.needSpecificWfIds, true);
  assert.equal(condition.resultDataParam?.needFormId, true);
  const detail = callsTo(f.calls, routes.detail);
  assert.equal(detail.length, 1);
  assert.equal(detail[0]!.method, 'GET');
  assert.equal(detail[0]!.url.searchParams.get('requestId'), requestId);
  assert.equal(detail[0]!.url.searchParams.get('userid'), operatorId);
  assert.ok(f.calls.indexOf(history[0]!) < f.calls.indexOf(detail[0]!));
  assert.ok(f.calls.indexOf(detail[0]!) < f.calls.indexOf(callsTo(f.calls, routes.fields)[0]!));
  fieldRead(f.calls);
});

test('rejects a missing exact workflow before form or instance reads', async t => {
  const f = await fixture(t, { team: [creatableRow(workflowId, workflowName + '旧版', formId)] });
  await assert.rejects(f.resolve({ workflowName }), { code: 'OA_WORKFLOW_RESOLVE_NOT_FOUND' });
  assert.ok(f.calls.every(call => call.path === routes.people || call.path === routes.creatable));
});

test('rejects a duplicate exact name before form or instance reads', async t => {
  const f = await fixture(t, { personal: [creatableRow(otherWorkflowId, workflowName, otherFormId)],
    team: [creatableRow(workflowId, workflowName, formId)] });
  await assert.rejects(f.resolve({ workflowName }), { code: 'OA_WORKFLOW_RESOLVE_AMBIGUOUS' });
  assert.ok(f.calls.every(call => call.path === routes.people || call.path === routes.creatable));
});

for (const scenario of [
  { title: 'missing instance evidence', code: 'OA_WORKFLOW_RESOLVE_FORM_UNVERIFIED', replies: { team: [creatableRow(workflowId, workflowName)] } },
  { title: 'configuration and creatable list disagree', code: 'OA_WORKFLOW_RESOLVE_FORM_CONFLICT',
    replies: { configuredFormId: otherFormId, team: [creatableRow(workflowId, workflowName, formId)] } },
  { title: 'instance list and detail disagree', code: 'OA_WORKFLOW_RESOLVE_FORM_CONFLICT',
    replies: { team: [creatableRow(workflowId, workflowName)], history: [historyRow(requestId, formId)],
      details: { [requestId]: detailReply(requestId, otherFormId) } } },
]) test(`refuses form-field reads when ${scenario.title}`, async t => {
  const f = await fixture(t, scenario.replies);
  await assert.rejects(f.resolve({ workflowId }), { code: scenario.code });
  await assert.rejects(f.search({ keyword: '差旅', resolveForm: true }), { code: scenario.code });
  assert.equal(callsTo(f.calls, routes.fields).length, 0);
});

test('rejects instance history with two different forms even when the list omits both form IDs', async t => {
  const f = await fixture(t, { team: [creatableRow(workflowId, workflowName)],
    history: [historyRow(requestId), historyRow(otherRequestId)],
    details: { [requestId]: detailReply(requestId, formId), [otherRequestId]: detailReply(otherRequestId, otherFormId) } });
  await assert.rejects(f.resolve({ workflowId }), { code: 'OA_WORKFLOW_RESOLVE_FORM_CONFLICT' });
  assert.deepEqual(callsTo(f.calls, routes.detail).map(call => call.url.searchParams.get('requestId')).sort(), [requestId, otherRequestId]);
  assert.equal(callsTo(f.calls, routes.fields).length, 0);
});

test('requires exactly one workflow identifier before any OA requests', async t => {
  const f = await fixture(t, {});
  for (const input of [{}, { workflowId, workflowName }, { workflowName, formId }, { workflowId: '0001' }]) {
    await assert.rejects(f.resolve(input));
  }
  assert.equal(f.calls.length, 0);
});

const research = { workflowId: '1284207930540441601', workflowName: '科研项目差旅费报销', formId: null };
const summary = { workflowId: '1271963721612369920', workflowName: '往返居住地费用汇总报销', formId: null };

test('the travel reimbursement directory shows only visible workflows bound to this profile unless the complete OA list is requested', async t => {
  const standard = { workflowId, workflowName: '差旅费报销(2026-09-02)', formId };
  const home = { workflowId: otherWorkflowId, workflowName: '往返居住地费用报销(2026-09-02)', formId: otherFormId };
  const rows = [standard, home, research, summary].map(item => creatableRow(item.workflowId, item.workflowName, item.formId ?? undefined));
  const trial = { workflowId: '9007199254740993012', workflowName: '差旅报销试运行', formId: null };
  const f = await fixture(t, { expenseBindings: true, team: [...rows, creatableRow(trial.workflowId, trial.workflowName)] });
  assert.deepEqual(await f.search({ keyword: '差旅报销' }), { items: [standard, home], matchCount: 2, truncated: false });
  assert.deepEqual(await f.search({ keyword: '报销', limit: 1 }), { items: [trial], matchCount: 3, truncated: true });
  const full = await f.search({ keyword: '差旅报销', includeOutOfScope: true });
  assert.deepEqual(full, { items: [trial, standard, home, { ...summary, businessScope: 'out-of-scope' }, { ...research, businessScope: 'out-of-scope' }], matchCount: 5, truncated: false });
  assert.ok(f.calls.every(({path}) => path === routes.people || path === routes.creatable));
});

test('an exact excluded workflow is explained on search and new-draft context while a full directory request only lists it', async t => {
  const f = await fixture(t, { team: [creatableRow(summary.workflowId, summary.workflowName, formId)] });
  const expected = { code: 'OA_WORKFLOW_OUT_OF_SCOPE' };
  await assert.rejects(f.search({ keyword: summary.workflowName }), expected);
  await assert.rejects(f.context({ workflowName: summary.workflowName }), expected);
  await assert.rejects(f.context({ workflowId: summary.workflowId }), expected);
  assert.deepEqual(await f.context({ keyword: '往返居住地' }), { mode: 'select', items: [], matchCount: 0, truncated: false });
  const mcp = await createToolExecutor({ config: f.config, tools: [searchOperation] });
  const result = await mcp.call('huaqing_oa_workflow_search', { input: { keyword: '往返居住地', includeOutOfScope: true, resolveForm: true } });
  assert.equal(result.isError, false);
  assert.deepEqual((result.structuredContent as Envelope).data, {
    items: [{ ...summary, formId, businessScope: 'out-of-scope' }], matchCount: 1, truncated: false, resolvedForm: null,
  });
  assert.ok(f.calls.every(({path}) => path === routes.people || path === routes.creatable));
});

test('a missing bound travel workflow never selects another visible workflow on a draft keyword', async t => {
  const f = await fixture(t, { expenseBindings: true, team: [creatableRow('9007199254740993012', '部门出差报销')] });
  assert.deepEqual(await f.context({ keyword: '出差报销' }), { mode: 'select', items: [], matchCount: 0, truncated: false });
  assert.deepEqual(await f.search({ keyword: research.workflowName }), { items: [], matchCount: 0, truncated: false });
  assert.ok(f.calls.every(({path}) => path === routes.people || path === routes.creatable));
});

test('new draft keywords select the exact profile-bound travel or personal home workflow despite a similarly named flow', async t => {
  const f = await fixture(t, { expenseBindings: true, team: [
    creatableRow(workflowId, '差旅费报销(新版)', formId), creatableRow(otherWorkflowId, '往返居住地费用报销(新版)', otherFormId),
    creatableRow('9007199254740993012', '部门出差报销'), creatableRow(summary.workflowId, summary.workflowName),
  ] });
  assert.partialDeepStrictEqual(await f.context({ keyword: '出差报销' }), { mode: 'create', workflowId, formId });
  assert.partialDeepStrictEqual(await f.context({ keyword: '往返居住地报销' }), { mode: 'create', workflowId: otherWorkflowId, formId: otherFormId });
  assert.ok(f.calls.every(({path}) => path === routes.people || path === routes.creatable || path === routes.fields));
});

test('a different creatable workflow with the same exact name is still discoverable under its own ID', async t => {
  const f = await fixture(t, { team: [creatableRow(research.workflowId, research.workflowName), creatableRow(workflowId, research.workflowName, formId)] });
  assert.deepEqual(await f.search({ keyword: research.workflowName }), {
    items: [{ workflowId, workflowName: research.workflowName, formId }], matchCount: 1, truncated: false,
  });
});

test('search finds distinct creatable workflows by keyword and lets the caller resolve the selected form', async t => {
  const versionedName = `${workflowName}(新版)`;
  const f = await fixture(t, {
    configuredFormId: formId,
    personal: [creatableRow(workflowId, versionedName), creatableRow(otherWorkflowId, '差旅')],
    team: [creatableRow(workflowId, versionedName), { id: otherWorkflowId, formId: otherFormId }, {
      ...creatableRow('9007199254740993010', '差旅历史版本', formId), curAccountCreateAble: false,
    }, creatableRow('9007199254740993011', '用印申请')],
  });

  assert.deepEqual(await f.search({ keyword: '差旅' }), { items: [
    { workflowId: otherWorkflowId, workflowName: '差旅', formId: otherFormId },
    { workflowId, workflowName: versionedName, formId: null },
  ], matchCount: 2, truncated: false });
  const creatable = callsTo(f.calls, routes.creatable);
  assert.deepEqual(creatable.map(call => call.body?.wfpCode).sort(), [0, 1]);
  for (const call of creatable) {
    assert.equal(call.method, 'POST');
    assert.equal(call.body?.loadOfsFlow, 0);
    assert.equal(call.url.searchParams.get('access_token'), accessToken);
    assert.match(call.bodyText!, new RegExp(`"userid":${operatorId}(?=[,}])`, 'u'));
  }
  assert.ok(f.calls.every(call => call.path === routes.people || call.path === routes.creatable));

  const result = await f.resolve({ workflowId });
  assert.deepEqual(result, { workflowId, workflowName: versionedName, formId, source: 'configured', fields: [
    { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
  ] });
  fieldRead(f.calls);
  assert.deepEqual(f.calls.map(call => call.path), [
    routes.people, routes.creatable, routes.creatable, routes.people, routes.creatable, routes.creatable, routes.fields,
  ]);
});

for (const source of ['creatable-list', 'configured', 'enabled-form', 'workflow-instance'] as const) {
  test(`resolves the sole search match using ${source} evidence without relisting`, async t => {
    const listedForm = source === 'creatable-list' ? formId : undefined;
    const candidate = creatableRow(workflowId, workflowName, listedForm);
    const f = await fixture(t, {
      personal: [candidate], team: [candidate],
      ...(source === 'configured' ? { configuredFormId: formId } : {}),
      ...(source === 'enabled-form' ? { definedForms: [
        { id: otherFormId, name: '旧版', module: 'workflow', state: '停用' },
        { id: formId, name: '当前表单', module: 'workflow', state: '启用' },
      ] } : {}),
      ...(source === 'workflow-instance' ? { history: [historyRow(requestId, formId)] } : {}),
    });
    assert.deepEqual(await f.search({ keyword: '差旅', resolveForm: true }), {
      items: [{ workflowId, workflowName, formId: listedForm ?? null }], matchCount: 1, truncated: false,
      resolvedForm: { workflowId, workflowName, formId, source, fields: [
        { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
      ] },
    });
    assert.deepEqual(f.calls.map(call => call.path), [
      routes.people, routes.creatable, routes.creatable,
      ...(source === 'enabled-form' || source === 'workflow-instance' ? [routes.formInfo] : []),
      ...(source === 'workflow-instance' ? [routes.history, routes.detail] : []), routes.fields,
    ]);
    fieldRead(f.calls);
  });
}

test('cannot recover from contradictory active form definitions by choosing an old workflow instance', async t => {
  const f = await fixture(t, { personal: [creatableRow(workflowId, workflowName)], history: [historyRow(requestId, formId)],
    definedForms: [formId, otherFormId].map(id => ({ id, name: '审批表', module: 'workflow', state: '启用' })) });
  await assert.rejects(f.resolve({ workflowId }), { code: 'OA_WORKFLOW_RESOLVE_FORM_UNVERIFIED' });
  assert.equal(callsTo(f.calls, routes.history).length, 0);
});

test('MCP projects opt-in form resolution through the existing read-only search tool', async t => {
  const f = await fixture(t, { team: [creatableRow(workflowId, workflowName, formId)] });
  const executor = await createToolExecutor({ config: f.config, tools: [searchOperation] });
  const [tool] = await executor.list();
  assert.ok(tool);
  assert.equal(tool.name, 'huaqing_oa_workflow_search');
  assert.equal(tool.annotations?.readOnlyHint, true);
  const result = await executor.call(tool.name, { input: { keyword: '差旅', resolveForm: true } });
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  const body = result.structuredContent as Envelope;
  assert.equal(body.operation, searchOperation);
  assert.equal(body.ok, true);
  assert.deepEqual(body.data, {
    items: [{ workflowId, workflowName, formId }], matchCount: 1, truncated: false,
    resolvedForm: { workflowId, workflowName, formId, source: 'creatable-list', fields: [
      { fieldId, subFormId, dataKey: 'purpose', componentKey: 'Text', required: true, deleted: false },
    ] },
  });
  assert.deepEqual(f.calls.map(call => call.path), [routes.people, routes.creatable, routes.creatable, routes.fields]);
});

test('search normalizes keyword spelling, bounds the returned list, and reports an empty result', async t => {
  const items = Array.from({ length: 22 }, (_, index) => ({
    workflowId: String(100 + index), workflowName: `Travel ${String(index).padStart(2, '0')}`, formId: null,
  }));
  const f = await fixture(t, { team: items.toReversed().map(item => creatableRow(item.workflowId, item.workflowName)) });
  assert.deepEqual(await f.search({ keyword: '  ＴＲＡＶＥＬ  ' }), {
    items: items.slice(0, 20), matchCount: 22, truncated: true,
  });
  assert.deepEqual(await f.search({ keyword: 'travel', limit: 1 }), { items: items.slice(0, 1), matchCount: 22, truncated: true });
  assert.deepEqual(await f.search({ keyword: '差旅', limit: 50 }), { items: [], matchCount: 0, truncated: false });
  assert.deepEqual(await f.search({ keyword: 'travel', limit: 1, resolveForm: true }), {
    items: items.slice(0, 1), matchCount: 22, truncated: true, resolvedForm: null,
  });
  assert.deepEqual(await f.search({ keyword: '差旅', resolveForm: true }), {
    items: [], matchCount: 0, truncated: false, resolvedForm: null,
  });
  assert.deepEqual(await f.search({ keyword: '差旅', resolveForm: false }), {
    items: [], matchCount: 0, truncated: false,
  });
  assert.ok(f.calls.every(call => call.path === routes.people || call.path === routes.creatable));
});

for (const scenario of [
  { label: 'different form IDs', code: 'OA_WORKFLOW_RESOLVE_FORM_CONFLICT', row: creatableRow(workflowId, workflowName, otherFormId) },
  { label: 'different workflow names', code: 'OA_WORKFLOW_RESOLVE_AMBIGUOUS', row: creatableRow(workflowId, '用印申请', formId) },
]) test(`search rejects ${scenario.label} for the same workflow ID`, async t => {
  const f = await fixture(t, { personal: [creatableRow(workflowId, workflowName, formId)], team: [scenario.row] });
  await assert.rejects(f.search({ keyword: '差旅' }), { code: scenario.code });
  assert.ok(f.calls.every(call => call.path === routes.people || call.path === routes.creatable));
});

test('search rejects invalid keywords or limits before issuing an OA request', async t => {
  const f = await fixture(t, {});
  for (const input of [{}, { keyword: '  ' }, { keyword: '差旅\n' }, { keyword: '差旅', limit: 0 }, { keyword: '差旅', limit: 51 },
    { keyword: '差旅', resolveForm: 'true' }, { keyword: '差旅', includeOutOfScope: 'true' }]) {
    await assert.rejects(f.search(input));
  }
  assert.equal(f.calls.length, 0);
});

test('the CLI parses keyword and numeric limit options and validates the search input', () => {
  const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const command = ['--import', 'tsx', entry, 'oa', 'workflow', 'search', '--keyword', '差旅', '--include-out-of-scope', '--limit', '51', '--format', 'json'];
  const result = spawnSync(process.execPath, command, { encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr || result.stdout);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.operation, searchOperation);
  assert.equal(envelope.error.code, 'INVALID_INPUT');
});
