import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaBudget } from '../src/providers/oa/session.js';
import { OaTransport, type OaRequest } from '../src/providers/oa/transport.js';
import { OaWorkflowReader } from '../src/providers/oa/workflow.js';
import { CliError } from '../src/runtime/errors.js';

interface Case {
  name: string;
  request: OaRequest;
  response: { httpStatus: number; body: Record<string, unknown> };
}
const { cases } = JSON.parse(readFileSync(new URL('./fixtures/oa/workflow-read.json', import.meta.url), 'utf8')) as { cases: Case[] };
const todoRows = fixture('todo-rows');
const todoEmpty = fixture('todo-empty');
const detailSummary = fixture('detail-summary-input');
const requestId = '9007199254740993';
const operatorId = '9007199254740993123';
const privateField = 'fixture-only private field';
const marker = { message: { errcode: '0' } };
const contextKey = 'fixture-profile-oa-context';
const rawJson = (JSON as JSON & { rawJSON(text: string): object }).rawJSON;
const emptyTodoColumns = { requestMark: null, creatorName: null, currentNodeNames: [], receiveTime: null, pcUrl: null };

function fixture(name: string): Case {
  const result = cases.find(entry => entry.name === name);
  assert.ok(result, `Missing workflow fixture ${name}`);
  return result;
}

function response(data: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(data), { status, ...(headers === undefined ? {} : { headers }) });
}

function fromFixture(entry: Case) {
  return () => response(entry.response.body, entry.response.httpStatus);
}

interface SetupOptions { contextKey?: string; timeoutMs?: number; signal?: AbortSignal }
function setup(t: TestContext, replies: (() => Response | Promise<Response>)[], options: SetupOptions = {}) {
  const budget = new OaBudget(options.timeoutMs ?? 3000, options.signal);
  t.after(() => budget.dispose());
  const calls: { url: URL; method: string | undefined; body: BodyInit | null | undefined }[] = [];
  const transport = new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test',
    fetch: async (url, init) => {
      const reply = replies[calls.length];
      assert.ok(reply, 'unexpected OA fetch');
      calls.push({ url: new URL(String(url)), method: init?.method, body: init?.body });
      return reply();
    },
  });
  let current = true;
  const sentPages: unknown[] = [];
  const assertCurrent = () => {
    if (!current) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'Synthetic stale operator.', { exitCode: 6 });
  };
  const operator: VerifiedOaOperator = {
    operatorId, verifiedAt: 1, expiresAt: 100,
    json(fields = {}) {
      assertCurrent();
      if (fields.pageNo !== undefined) sentPages.push(fields.pageNo);
      return { ...fields, userid: rawJson(operatorId) };
    },
    query(fields = {}) {
      assertCurrent();
      return { ...fields, userid: operatorId };
    },
  };
  const reader = new OaWorkflowReader({ operator, budget, contextKey: options.contextKey ?? contextKey,
    request: (request, requestOptions) => transport.request(request, async () => 'FIXTURE_ACCESS_TOKEN', requestOptions),
  });
  return { reader, calls, sentPages, invalidate: () => { current = false; } };
}

test('todo preserves upstream links across pages and normalizes absent links without extra reads', async t => {
  const links = [
    'https://oa-web.example.invalid/sp/workflow/view/13?signature=A%2fb%3D#form',
    '/sp/workflow/view/14?secondEmpId=17&requestId=14',
    undefined, null, '', '  ',
  ];
  const replies = links.map((pcUrl, index) => () => response({ ...marker,
    data: [{ requestId: String(index + 1), requestName: '待办', pcUrl }] }));
  const f = setup(t, [...replies, fromFixture(todoEmpty)]);
  const result = await f.reader.todo({ all: true, pageSize: 1 });
  assert.deepEqual(result.items.map(item => item.pcUrl), [...links.slice(0, 2), null, null, null, null]);
  assert.equal(result.pagination.hasMore, false);
  assert.deepEqual(f.sentPages, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(f.calls.length, 7);
});

test('todo refuses unsafe links and clear or encoded session credentials', async t => {
  for (const pcUrl of [
    'javascript:alert(1)', 'file:///tmp/invoice', '//untrusted.example.invalid/path', 'relative/path',
    'https://user:password@oa-web.example.invalid/path', '/\\untrusted.example.invalid/path',
    'https://oa-web.example.invalid/a b', 'https://oa-web.example.invalid/\npath',
    'https://oa-web.example.invalid/path?access_token=secret', '/sp/path#refresh_token=secret',
    'https://oa-web.example.invalid/path?opaque=FIXTURE_ACCESS_TOKEN', '/sp/path?opaque=%46IXTURE_ACCESS_TOKEN',
    'https://oa-web.example.invalid/' + 'a'.repeat(16384), 42, {},
  ]) {
    const f = setup(t, [() => response({ ...marker, data: [{ requestId: '1', pcUrl }] })]);
    await assert.rejects(f.reader.todo({}), { code: 'OA_LINK_RESPONSE_INVALID', exitCode: 6 });
    assert.equal(f.calls.length, 1);
  }
});

test('one pending page returns the business columns and a continuation without fetching each request', async (t) => {
  const rawRows = todoRows.response.body.data as Record<string, unknown>[];
  const first = setup(t, [() => response({ ...marker, data: [
    { ...rawRows[0], requestId: rawJson(requestId), workflowId: 17, requestMark: 'CG-2026-013',
      pcUrl: 'https://oa-web.example.invalid/sp/workflow/view/13?signature=A%2fb%3D',
      creatorName: '合成发起人', receiveTime: '2026-11-24 09:15:20', creator: privateField,
      currentNodeInfo: [{ nodeName: '部门审批', creator: privateField }, { nodeName: '财务审批' }, { nodeName: '部门审批' }] }, rawRows[1],
  ] })]);
  const result = await first.reader.todo({ pageSize: 2 });
  assert.deepEqual(result.items, [
    { requestId, requestName: '样例待办', workflowId: '17', requestMark: 'CG-2026-013',
      pcUrl: 'https://oa-web.example.invalid/sp/workflow/view/13?signature=A%2fb%3D',
      creatorName: '合成发起人', receiveTime: '2026-11-24 09:15:20', currentNodeNames: ['部门审批', '财务审批'] },
    { requestId: '9007199254740997', requestName: '样例待办二', workflowId: null,
      requestMark: null, creatorName: null, receiveTime: null, currentNodeNames: [], pcUrl: null },
  ]);
  const cursor = result.pagination.nextCursor;
  assert.equal(typeof cursor, 'string');
  assert.deepEqual(result.pagination, { page: 1, pageSize: 2, pagesRead: 1, hasMore: null, nextCursor: cursor, truncated: true });
  assert.equal(first.calls.length, 1);
  const call = first.calls[0]!;
  assert.equal(call.method, todoRows.request.method);
  assert.equal(call.url.pathname, `/papi/openapi${todoRows.request.path}`);
  assert.equal(call.url.searchParams.get('access_token'), 'FIXTURE_ACCESS_TOKEN');
  assert.equal(call.url.searchParams.get('userid'), null);
  assert.match(String(call.body), new RegExp(`"userid"\\s*:\\s*${operatorId}(?=[,}])`));
  assert.equal(JSON.parse(String(call.body)).pageNo, 1);
  assert.equal(JSON.parse(String(call.body)).pageSize, 2);
  assert.deepEqual(JSON.parse(String(call.body)).condition, { resultDataParam: { needCurrentNode: true } });

  const next = setup(t, [fromFixture(todoEmpty)]);
  assert.deepEqual(await next.reader.todo({ cursor: cursor! }), {
    items: [], pagination: { page: 2, pageSize: 2, pagesRead: 1, hasMore: false, nextCursor: null, truncated: false },
  });
  assert.deepEqual(next.sentPages, [2]);

  const other = setup(t, [], { contextKey: 'different-oa-operator-context' });
  await assert.rejects(other.reader.todo({ cursor: cursor! }), { exitCode: 2 });
  assert.equal(other.calls.length, 0);
});

test('default page and size use one 1-based page and a short page is terminal', async (t) => {
  const { reader, calls } = setup(t, [fromFixture(todoRows)]);
  const result = await reader.todo();
  assert.deepEqual(result.pagination, { page: 1, pageSize: 20, pagesRead: 1, hasMore: false, nextCursor: null, truncated: false });
  assert.equal(result.items.length, 2);
  assert.equal(JSON.parse(String(calls[0]!.body)).pageSize, 20);
});

test('pending count calls the documented count route with a verified actor and returns an exact count', async t => {
  const { reader, calls } = setup(t, [() => response({ ...marker, data: { count: rawJson('9007199254740993') } }),
    () => response({ ...marker, data: { count: '0' } })]);
  assert.deepEqual(await reader.todoCount({ workflowId: '17', requestName: '审批样例', requestIds: [requestId],
    mergeShow: true, disturbDataType: 1 }), { count: '9007199254740993' });
  assert.deepEqual(await reader.todoCount(), { count: '0' });
  assert.equal(calls[0]?.url.pathname, '/papi/openapi/api/workflow/list/paService/v1/getToDoWorkflowRequestCount');
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url.searchParams.get('access_token'), 'FIXTURE_ACCESS_TOKEN');
  assert.equal(calls[0]?.body, `{"mergeShow":true,"disturbDataType":1,"condition":{"workflowid":"17","requestname":"审批样例","requestIds":["${requestId}"]},"userid":${operatorId}}`);
  assert.equal(calls[1]?.body, `{"userid":${operatorId}}`);
});

test('pending count rejects invalid input and malformed success counts', async t => {
  const { reader, calls } = setup(t, [() => response({ ...marker, data: { count: '01' } })]);
  await assert.rejects(reader.todoCount({ requestIds: [requestId, requestId] }), { code: 'OA_WORKFLOW_INPUT_INVALID' });
  assert.equal(calls.length, 0);
  await assert.rejects(reader.todoCount(), { code: 'OA_WORKFLOW_RESPONSE_INVALID' });
});

test('core detail is a separate route, limits opt-in approval logs, and preserves exact IDs', async t => {
  const row = { id: rawJson('9007199254740999'), requestId: rawJson(requestId), workflowId: 17, userId: rawJson(operatorId),
    logType: 'SUBMIT', operateDatetime: '2026-01-02 03:04:05', remark: 'Synthetic note', privateField };
  const data = { workflowBaseInfo: { requestId, workflowId: 17, flowStatus: { code: 1, desc: '审批中' } },
    workflowRequestLogs: [row], formData: { dataDetails: [{ formField: { id: '17', componentKey: 'Text' }, content: 'Synthetic value' }] } };
  const { reader, calls } = setup(t, [() => response({ ...marker, data }), () => response({ ...marker, data }),
    () => response({ ...marker, data: { ...data, workflowRequestLogs: [{ ...row, requestId: '42' }] } })]);
  await assert.rejects(reader.coreDetail({ requestId, logLimit: 1 }), { code: 'OA_WORKFLOW_INPUT_INVALID' });
  const result = await reader.coreDetail({ requestId, includeLogs: true, logLimit: 1 });
  assert.deepEqual(result.logs, [{ id: '9007199254740999', logType: 'SUBMIT', userId: operatorId,
    operateDatetime: '2026-01-02 03:04:05', remark: 'Synthetic note' }]);
  assert.deepEqual(result.status, { code: '1', label: '审批中' });
  assert.equal(result.formData?.dataDetails[0]?.type, 'Text');
  assert.equal(calls[0]?.url.pathname, '/papi/openapi/api/workflow/core/paService/v1/getWorkflowRequest');
  assert.equal(calls[0]?.url.searchParams.get('userid'), operatorId);
  assert.equal(calls[0]?.url.searchParams.get('isGetRequestLog'), 'true');
  assert.equal(calls[0]?.url.searchParams.get('pageSize'), '1');
  assert.equal((await reader.coreDetail({ requestId })).logs, null);
  assert.equal(calls[1]?.url.searchParams.get('isGetRequestLog'), 'false');
  await assert.rejects(reader.coreDetail({ requestId, includeLogs: true }), { code: 'OA_WORKFLOW_RESPONSE_INVALID' });
});

test('todo accepts the confirmed lowercase aliases and returns only canonical projected fields', async (t) => {
  const rows = [
    { requestid: requestId, requestname: 'Confirmed lowercase row', workflowid: '9007199254740995', ignored: privateField },
    { requestId: null, requestid: rawJson('9007199254740997'), requestName: null, requestname: 'Alias fallback',
      workflowId: null, workflowid: rawJson('9007199254740999') },
  ];
  const { reader, calls } = setup(t, [() => response({ ...marker, data: rows })]);
  assert.deepEqual((await reader.todo()).items, [
    { requestId, requestName: 'Confirmed lowercase row', workflowId: '9007199254740995', ...emptyTodoColumns },
    { requestId: '9007199254740997', requestName: 'Alias fallback', workflowId: '9007199254740999', ...emptyTodoColumns },
  ]);
  assert.equal(calls.length, 1);
});

test('todo accepts matching primary and lowercase fields after ID normalization', async (t) => {
  const { reader } = setup(t, [() => response({ ...marker, data: [{
    requestId: rawJson(requestId), requestid: requestId, requestName: 'Same title', requestname: 'Same title',
    workflowId: 17, workflowid: '17',
  }] })]);
  assert.deepEqual((await reader.todo()).items, [{ requestId, requestName: 'Same title', workflowId: '17', ...emptyTodoColumns }]);
});

test('todo rejects conflicting aliases and cannot hide invalid fields behind a valid spelling', async (t) => {
  for (const row of [
    { requestId, requestid: '19' },
    { requestId, requestName: 'Primary', requestname: 'Alias' },
    { requestId, workflowId: '17', workflowid: '19' },
    { requestId: '', requestid: requestId },
    { requestId: 0, requestid: requestId },
    { requestId: rawJson('1e3'), requestid: '1000' },
    { requestId, requestName: false, requestname: 'Alias' },
    { requestId, workflowId: false, workflowid: '17' },
    { requestId, requestid: '01' },
    { requestId, requestName: 'Primary', requestname: false },
    { requestId, workflowId: '17', workflowid: '' },
    { request_id: requestId },
  ]) {
    const { reader, calls } = setup(t, [() => response({ ...marker, data: [row] })]);
    await assert.rejects(reader.todo(), { code: 'OA_WORKFLOW_RESPONSE_INVALID', exitCode: 6 });
    assert.equal(calls.length, 1);
  }
});

test('todo alias normalization keeps duplicate-page protection across spellings', async (t) => {
  const { reader, calls } = setup(t, [
    () => response({ ...marker, data: [{ requestId }] }),
    () => response({ ...marker, data: [{ requestid: requestId }] }),
  ]);
  await assert.rejects(reader.todo({ pageSize: 1, all: true }), { code: 'OA_WORKFLOW_PAGE_CHANGED', exitCode: 6 });
  assert.equal(calls.length, 2);
});

test('all pages stop at a short page and retain rows in upstream order', async (t) => {
  const { reader, sentPages } = setup(t, [fromFixture(todoRows), () => response({ ...marker, data: [{ requestId: 17 }] })]);
  const result = await reader.todo({ pageSize: 2, all: true });
  assert.deepEqual(result.items.map(item => item.requestId), [requestId, '9007199254740997', '17']);
  assert.deepEqual(result.items.at(-1), { requestId: '17', requestName: null, workflowId: null, ...emptyTodoColumns });
  assert.deepEqual(result.pagination, { page: 1, pageSize: 2, pagesRead: 2, hasMore: false, nextCursor: null, truncated: false });
  assert.deepEqual(sentPages, [1, 2]);
});

test('all-pages limits stop before the next full page and preserve its continuation', async (t) => {
  for (const limit of [{ maxPages: 1 }, { maxItems: 3 }]) {
    const current = setup(t, [fromFixture(todoRows)]);
    const result = await current.reader.todo({ all: true, pageSize: 2, ...limit });
    assert.equal(result.items.length, 2);
    const cursor = result.pagination.nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.deepEqual(result.pagination, { page: 1, pageSize: 2, pagesRead: 1, hasMore: null, nextCursor: cursor, truncated: true });
    assert.equal(current.calls.length, 1);

    const next = setup(t, [fromFixture(todoEmpty)]);
    assert.deepEqual((await next.reader.todo({ cursor: cursor!, all: true })).pagination, {
      page: 2, pageSize: 2, pagesRead: 1, hasMore: false, nextCursor: null, truncated: false,
    });
  }
});

test('invalid todo arguments fail before request construction', async (t) => {
  const { reader, sentPages } = setup(t, []);
  for (const input of [
    { page: 0 }, { page: 1_000_001 }, { page: 1.5 }, { pageSize: 0 }, { pageSize: 101 },
    { maxPages: 1 }, { maxItems: 100 }, { all: true, maxPages: 101 }, { all: true, maxItems: 10001 },
    { all: true, pageSize: 3, maxItems: 2 }, { cursor: 'x'.repeat(2049) },
    { cursor: 'invalid', page: 1 }, { cursor: 'invalid', pageSize: 2 },
    { userid: operatorId },
  ]) await assert.rejects(reader.todo(input as Parameters<typeof reader.todo>[0]), { exitCode: 2 });
  assert.deepEqual(sentPages, []);
});

test('invalid todo page shape and repeated IDs fail without returning partial items', async (t) => {
  for (const data of [null, { items: [] }, [null], [{ requestId: '12\n' }], [{ requestId: '01' }],
    [{ requestId: 3 }, { requestId: '3' }], [{ requestId: 3 }, { requestId: 4 }, { requestId: 5 }]]) {
    const { reader, calls } = setup(t, [() => response({ ...marker, data })]);
    await assert.rejects(reader.todo({ pageSize: 2 }), { exitCode: 6 });
    assert.equal(calls.length, 1);
  }

  const repeated = setup(t, [fromFixture(todoRows), () => response({ ...marker, data: [{ requestId: rawJson(requestId) }] })]);
  await assert.rejects(repeated.reader.todo({ pageSize: 2, all: true }), { exitCode: 6 });
  assert.equal(repeated.calls.length, 2);
});

test('todo rejects numeric IDs that could round or normalize to a valid decimal ID', async (t) => {
  for (const value of ['1.00000000000000000001', '1e3']) {
    const { reader, calls } = setup(t, [() => response({ ...marker, data: [{ requestId: rawJson(value) }] })]);
    await assert.rejects(reader.todo(), { code: 'OA_WORKFLOW_RESPONSE_INVALID', exitCode: 6 });
    assert.equal(calls.length, 1);
  }
});

test('detail fixture returns a verified request and only approved fields', async (t) => {
  const { reader, calls } = setup(t, [fromFixture(detailSummary)]);
  assert.deepEqual(await reader.detail({ requestId }), {
    requestId, workflowId: '9007199254740995', requestName: null,
    status: { code: '6', label: '待提交' }, formData: { dataDetails: [] },
  });
  const call = calls[0]!;
  assert.equal(call.method, detailSummary.request.method);
  assert.equal(call.url.pathname, `/papi/openapi${detailSummary.request.path}`);
  assert.equal(call.url.searchParams.get('requestId'), requestId);
  assert.equal(call.url.searchParams.get('userid'), operatorId);
  assert.equal(call.url.searchParams.get('access_token'), 'FIXTURE_ACCESS_TOKEN');
  assert.equal(call.body, undefined);
});

test('detail projects row metadata and both option shapes while retaining numeric content exactly', async (t) => {
  const data = {
    requestId,
    workflowBaseInfo: { requestId: rawJson(requestId), workflowId: 7, requestName: 'Fixture title',
      flowStatus: { code: 0, desc: '草稿', ignored: privateField } },
    workflowRequestLogs: [privateField],
    formData: { ignored: privateField, dataDetails: [
      { id: rawJson('9007199254740997'), rowId: 8, dataIndex: 2, content: rawJson('1.200e+3'),
        formField: { id: 9, dataKey: 'amount', title: '金额', type: 'Money', extra: privateField },
        subForm: { id: 10, extra: privateField },
        dataOptions: { optionId: 11, content: '选项一', type: 'test', extra: privateField }, extra: privateField },
      { fieldId: 'fixture-files', subFormId: 'fixture-form', content: false, dataOptions: [
        { optionId: 'file-one', content: 'a.pdf', type: 'file' }, { optionId: 'file-two', content: 'b.pdf', type: 'file' },
      ] },
      { fieldId: 'fixture-zero', content: 0 },
      { fieldId: 'fixture-exact-decimal', content: rawJson('12345678901234567890.00') },
    ] },
  };
  const { reader } = setup(t, [() => response({ ...marker, data })]);
  const result = await reader.detail({ requestId });
  assert.deepEqual(result, {
    requestId, workflowId: '7', requestName: 'Fixture title', status: { code: '0', label: '草稿' },
    formData: { dataDetails: [
      { detailId: '9007199254740997', rowId: '8', fieldId: '9', subFormId: '10', dataIndex: 2, dataKey: 'amount', title: '金额',
        type: 'Money', content: '1.200e+3', options: [{ optionId: '11', content: '选项一', type: 'test' }] },
      { detailId: null, rowId: null, fieldId: 'fixture-files', subFormId: 'fixture-form', dataIndex: null, dataKey: null,
        title: null, type: null, content: false, options: [
          { optionId: 'file-one', content: 'a.pdf', type: 'file' }, { optionId: 'file-two', content: 'b.pdf', type: 'file' },
        ] },
      { detailId: null, rowId: null, fieldId: 'fixture-zero', subFormId: null, dataIndex: null, dataKey: null,
        title: null, type: null, content: '0', options: [] },
      { detailId: null, rowId: null, fieldId: 'fixture-exact-decimal', subFormId: null, dataIndex: null, dataKey: null,
        title: null, type: null, content: '12345678901234567890.00', options: [] },
    ] },
  });
});

test('FNA and core detail both project native TextArea plain text and withhold conflicting rich content', async t => {
  const data = { workflowBaseInfo: { requestId }, formData: { dataDetails: [
    { formField: { id: '79', type: 'TextArea' }, dataText: { content: '项目概况\n第二行', richContent: '项目概况\r\n第二行' } },
    { formField: { id: '80', type: 'TextArea' }, content: '原值', dataText: { richContent: '<b>原值</b>' } },
    { formField: { id: '81', type: 'Text' }, content: '旧版单行值', dataText: { content: '忽略' } },
  ] } };
  const reply = () => response({ ...marker, data });
  const { reader } = setup(t, [reply, reply]);
  for (const result of [await reader.detail({ requestId }), await reader.coreDetail({ requestId })]) {
    assert.deepEqual(result.formData?.dataDetails.map(row => row.content), ['项目概况\n第二行', null, '旧版单行值']);
  }
});

test('detail accepts data-level request ID, with no invented status or form details', async (t) => {
  const { reader } = setup(t, [() => response({ ...marker, data: { requestId, workflowId: '900', flowStatus: 'unsupported location' } })]);
  assert.deepEqual(await reader.detail({ requestId }), {
    requestId, workflowId: null, requestName: null, status: { code: null, label: null }, formData: null,
  });
});

test('a legacy scalar workflow status is a label with no inferred code', async (t) => {
  const { reader } = setup(t, [() => response({ ...marker, data: {
    workflowBaseInfo: { requestId, flowStatus: '未知状态' },
  } })]);
  assert.deepEqual((await reader.detail({ requestId })).status, { code: null, label: '未知状态' });
});

test('detail rejects malformed or mismatched identities and distinguishes a permission denial', async (t) => {
  const denied = setup(t, [fromFixture(fixture('detail-access-denied'))]);
  await assert.rejects(denied.reader.detail({ requestId }), { code: 'OA_PERMISSION_DENIED', exitCode: 4 });
  const drift = setup(t, [fromFixture(fixture('detail-invalid-shape'))]);
  await assert.rejects(drift.reader.detail({ requestId }), { exitCode: 6 });
  for (const data of [undefined, null, {}, { requestId: '13' }, { requestid: requestId },
    { requestId: '13', workflowBaseInfo: { requestId } }, { requestId, workflowBaseInfo: { requestId: '13' } }]) {
    const { reader, calls } = setup(t, [() => response({ message: { errcode: '0', requestId }, data })]);
    await assert.rejects(reader.detail({ requestId }), { exitCode: 6 });
    assert.equal(calls.length, 1);
  }
});

test('detail rejects invalid input and unbounded or nested unsupported form data', async (t) => {
  const invalid = setup(t, []);
  for (const id of ['0', '01', '1\r', '1e2', '1'.repeat(129), 5]) {
    await assert.rejects(invalid.reader.detail({ requestId: id as string }), { exitCode: 2 });
  }
  assert.equal(invalid.calls.length, 0);
  for (const dataDetails of [
    Array.from({ length: 1001 }, () => ({ fieldId: 'fixture' })),
    [{ fieldId: 'fixture', dataOptions: Array.from({ length: 1001 }, () => ({ optionId: 1 })) }],
    [{ fieldId: 'fixture', content: { value: privateField } }],
    [{ fieldId: 'fixture', formField: { id: 'other-field' } }],
    [{ fieldId: 'fixture', dataIndex: '2\n' }],
    [{ fieldId: 'fixture', dataIndex: rawJson('9007199254740993') }],
  ]) {
    const { reader } = setup(t, [() => response({ ...marker, data: { requestId, formData: { dataDetails } } })]);
    await assert.rejects(reader.detail({ requestId }), { exitCode: 6 });
  }
});

test('transient reads retry only the failing page and reconstruct the actor request', async (t) => {
  const { reader, calls, sentPages } = setup(t, [
    fromFixture(todoRows), () => response({}, 503), () => response({}, 502), fromFixture(todoEmpty),
  ]);
  const result = await reader.todo({ pageSize: 2, all: true });
  assert.equal(result.items.length, 2);
  assert.equal(result.pagination.pagesRead, 2);
  assert.deepEqual(calls.map(call => JSON.parse(String(call.body)).pageNo), [1, 2, 2, 2]);
  assert.deepEqual(sentPages, [1, 2, 2, 2]);
});

test('transient retry has an attempt cap and cannot start beyond the shared budget', async (t) => {
  const unavailable = () => response({}, 503);
  const persistent = setup(t, [unavailable, unavailable, unavailable]);
  await assert.rejects(persistent.reader.detail({ requestId }), { exitCode: 5 });
  assert.equal(persistent.calls.length, 3);

  for (const retryAfter of ['60', '9999999999999999999999999']) {
    const limited = setup(t, [() => response({}, 429, { 'Retry-After': retryAfter })]);
    await assert.rejects(limited.reader.detail({ requestId }), { code: 'OA_RATE_LIMITED', exitCode: 5 });
    assert.equal(limited.calls.length, 1);
  }
});

test('auth, permission, permanent HTTP and business errors do not cause retries', async (t) => {
  for (const [status, body, exitCode] of [
    [401, {}, 3], [403, {}, 4], [404, {}, 5], [302, {}, 5], [200, { message: { errcode: 'FIXTURE_DENIED' } }, 6],
  ] as const) {
    const { reader, calls } = setup(t, [() => response(body, status)]);
    await assert.rejects(reader.detail({ requestId }), { exitCode });
    assert.equal(calls.length, 1);
  }
});

test('a stale operator blocks retries and suppresses an in-flight successful response', async (t) => {
  const retry = setup(t, [() => { retry.invalidate(); return response({}, 503); }]);
  await assert.rejects(retry.reader.todo(), { code: 'OA_OPERATOR_VERIFICATION_STALE', exitCode: 6 });
  assert.equal(retry.calls.length, 1);

  const success = setup(t, [() => { success.invalidate(); return fromFixture(todoRows)(); }]);
  await assert.rejects(success.reader.todo(), { code: 'OA_OPERATOR_VERIFICATION_STALE', exitCode: 6 });
  assert.equal(success.calls.length, 1);
});

test('cancellation during a read stops dispatching further attempts or pages', async (t) => {
  const controller = new AbortController();
  const { reader, calls } = setup(t, [() => {
    controller.abort();
    return fromFixture(todoRows)();
  }], { signal: controller.signal });
  await assert.rejects(reader.todo({ all: true, pageSize: 2 }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(calls.length, 1);
});

test('a cancelled retry delay does not dispatch again', async (t) => {
  const controller = new AbortController();
  const { reader, calls } = setup(t, [() => {
    const abort = setImmediate(() => controller.abort());
    t.after(() => clearImmediate(abort));
    return response({}, 429, { 'Retry-After': '1' });
  }], { signal: controller.signal });
  await assert.rejects(reader.detail({ requestId }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(calls.length, 1);
});
