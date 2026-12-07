import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOaAuth } from '../src/providers/oa/session.js';
import { runOaApprovalDataBatch, runOaApprovalDataGet, runOaApprovalDataList } from '../src/providers/oa/workflow-approval-data.js';

const approvalDataId = '9223372036854775807';
const otherApprovalDataId = '9007199254740993011';
const missingApprovalDataId = '9007199254740993012';
const formId = '9007199254740993013';
const formDataId = '9007199254740993014';
const operatorId = '9007199254740993015';
const token = 'SYNTHETIC_APPROVAL_DATA_ACCESS_TOKEN';
const privateValue = 'UNUSED_PROVIDER_FIELD';
const signedLink = 'http://files.example.invalid/receipt.pdf?Expires=1234&OSSAccessKeyId=example&Signature=ab%2Bc%2F&response-content-disposition=attachment';
const getPath = '/papi/openapi/workflow/v2/getInfoByID';
const listPath = '/papi/openapi/workflow/v2/getAllById';
const batchPath = '/papi/openapi/workflow/v2/queryFlowInfoByFlowIds';
const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;
const success = { message: { errcode: 0 } };

function flow(id: string) {
  return { flowRequest: { id: raw(id), formId: raw(formId), name: '差旅费报销', statusType: 'finish', unused: privateValue } };
}

async function fixture(t: TestContext, reply: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-approval-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'oa-test', profiles: { 'oa-test': { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'synthetic-approval-tenant', corpId: 'synthetic-approval-corp',
      operatorId, appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET' } },
  }), { mode: 0o600 });
  const calls: { path: string; method: string | undefined; query: Record<string, string>; body: RequestInit['body'] }[] = [];
  let operatorChecks = 0;
  let response = reply;
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    assert.equal(url.origin, 'https://oa.example.invalid');
    if (url.pathname === '/papi/openapi/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_APPROVAL_CODE' });
    if (url.pathname === '/papi/openapi/oauth2/access_token') return Response.json({ errcode: 0, accessToken: token,
      refreshToken: 'SYNTHETIC_APPROVAL_REFRESH', expires_in: 7200 });
    if (url.pathname === '/papi/openapi/api/hrm/restful/queryEmployee') {
      assert.deepEqual(JSON.parse(String(init?.body)).ids, [operatorId]);
      operatorChecks++;
      return Response.json({ ...success, data: { current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: 'Synthetic operator' }] } });
    }
    assert.ok([listPath, getPath, batchPath].includes(url.pathname));
    calls.push({ path: url.pathname, method: init?.method, query: Object.fromEntries(url.searchParams), body: init?.body });
    return Response.json(response);
  });
  const context = { config: { configPath, env: {
    HUAQING_STATE_HOME: join(root, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 132).toString('base64'),
    APP_KEY: 'SYNTHETIC_APPROVAL_KEY', APP_SECRET: 'SYNTHETIC_APPROVAL_SECRET',
  } }, profile: 'oa-test', signal: new AbortController().signal, timeoutMs: 5000 };
  await runOaAuth('login', context);
  operatorChecks = 0;
  return { calls, operatorChecks: () => operatorChecks, respond: (value: unknown) => { response = value; },
    list: (input: unknown) => runOaApprovalDataList(input, context),
    get: (input: unknown) => runOaApprovalDataGet(input, context), batch: (input: unknown) => runOaApprovalDataBatch(input, context) };
}

test('resolve approval IDs by form and feed the selected supplier ID to both detail operations', async t => {
  const f = await fixture(t, { ...success, requests: [{ id: raw(approvalDataId), name: 'Sample expense',
    delete: false, creator: { userid: operatorId, username: privateValue } }], pageNo: 2, pageSize: 1, nextPage: 3 });
  const page = await f.list({ formId, page: 2, pageSize: 1 });
  assert.deepEqual(page, { formId, page: 2, pageSize: 1, nextPage: 3,
    items: [{ approvalDataId, requestName: 'Sample expense', deleted: false }] });
  assert.deepEqual(f.calls[0], { path: listPath, method: 'GET', query: {
    id: formId, pageNo: '2', pageSize: '1', userid: operatorId, access_token: token }, body: undefined });
  const picked = page.items[0]!.approvalDataId;
  f.respond({ ...success, ...flow(picked) });
  assert.equal((await f.get({ approvalDataId: picked })).approvalDataId, picked);
  f.respond({ ...success, flowInfos: [flow(picked)] });
  assert.equal((await f.batch({ approvalDataIds: [picked] })).items[0]!.approvalDataId, picked);
  const empty = { ...success, requests: [], pageNo: 1, pageSize: 20 };
  f.respond(empty); assert.deepEqual((await f.list({ formId })).items, []);
  for (const bad of [{ nextPage: 1 }, { pageNo: 2 }, { pageSize: 10 },
    { requests: [{ id: approvalDataId }, { id: approvalDataId }] }, { requests: [{ id: '0' }] }]) {
    f.respond({ ...empty, ...bad });
    await assert.rejects(f.list({ formId }), { code: 'OA_WORKFLOW_APPROVAL_DATA_RESPONSE_INVALID' });
  }
  const before = f.calls.length;
  for (const input of [{ formId, userid: operatorId }, { formId: '9223372036854775808' }, { formId, page: 0 },
    { formId, pageSize: 201 }]) await assert.rejects(f.list(input), { code: 'OA_WORKFLOW_APPROVAL_DATA_INPUT_INVALID' });
  assert.equal(f.calls.length, before);
});

test('approval data GET uses the bound operator and preserves exact IDs, decimals and signed attachment links', async t => {
  const f = await fixture(t, { ...success, ...flow(approvalDataId), formData: {
    id: raw(formDataId), name: '报销表', createTime: '2026-11-16 09:30:00', module: 'workflow', dataStatus: 'submit',
    fileDownload_Urls: { receipt: signedLink, travelRowWithoutFile: {} }, dataDetails: { claimTotal: raw('124.50'), items: [raw('9007199254740993111')] },
    unused: privateValue,
  } });
  assert.deepEqual(await f.get({ approvalDataId }), {
    approvalDataId, formId, requestName: '差旅费报销', statusType: 'finish',
    formData: { formDataId, name: '报销表', createTime: '2026-11-16 09:30:00', module: 'workflow', dataStatus: 'submit',
      dataDetails: { claimTotal: '124.50', items: ['9007199254740993111'] } },
    fileDownloadUrls: { receipt: signedLink },
  });
  assert.equal(f.operatorChecks(), 1);
  assert.deepEqual(f.calls, [{ path: getPath, method: 'GET', query: { id: approvalDataId, userid: operatorId, access_token: token }, body: undefined }]);
});

test('batch approval data sends no POST body, orders results by input and reports missing records', async t => {
  const f = await fixture(t, { ...success, flowInfos: [
    { ...flow(otherApprovalDataId), fileDownload_Urls: { invoice: signedLink, emptyField: {} } },
    { ...flow(approvalDataId), formData: { dataDetails: '已存档' } },
  ] });
  assert.deepEqual(await f.batch({ approvalDataIds: [approvalDataId, missingApprovalDataId, otherApprovalDataId] }), {
    items: [
      { approvalDataId, formId, requestName: '差旅费报销', statusType: 'finish', fileDownloadUrls: {},
        formData: { formDataId: null, name: null, createTime: null, module: null, dataStatus: null, dataDetails: '已存档' } },
      { approvalDataId: otherApprovalDataId, formId, requestName: '差旅费报销', statusType: 'finish',
        fileDownloadUrls: { invoice: signedLink }, formData: null },
    ],
    missingApprovalDataIds: [missingApprovalDataId],
  });
  assert.deepEqual(f.calls, [{ path: batchPath, method: 'POST',
    query: { flowIds: [approvalDataId, missingApprovalDataId, otherApprovalDataId].join(','), userid: operatorId, access_token: token },
    body: undefined }]);
});

test('multi-file OA fields return individually usable URLs and validate each URL', async t => {
  const first = 'https://files.example.invalid/a,b.pdf';
  const record = { ...flow(approvalDataId), formData: { fileDownload_Urls: { fj: first + ',' + signedLink, emptyRow: {} } } };
  const f = await fixture(t, { ...success, ...record });
  const item = await f.get({ approvalDataId });
  assert.deepEqual(item.fileDownloadUrls, { fj: first });
  assert.deepEqual(item.multipleFileDownloadUrls, { fj: [first, signedLink] });
  f.respond({ ...success, flowInfos: [record] });
  assert.deepEqual((await f.batch({ approvalDataIds: [approvalDataId] })).items[0], item);
  record.formData.fileDownload_Urls.fj = first + ',file:///unapproved.pdf';
  f.respond({ ...success, ...record });
  await assert.rejects(f.get({ approvalDataId }), { code: 'OA_LINK_RESPONSE_INVALID' });
});

test('approval data rejects duplicate, noncanonical, oversized and identity override inputs before HTTP', async t => {
  const f = await fixture(t, success);
  const invalid = { code: 'OA_WORKFLOW_APPROVAL_DATA_INPUT_INVALID', exitCode: 2 };
  for (const input of [{ approvalDataId: 123 }, { approvalDataId: '01' }, { approvalDataId: '0' },
    { approvalDataId: '9223372036854775808' }, { approvalDataId: '1\n' }, { approvalDataId, userid: operatorId }]) {
    await assert.rejects(f.get(input), invalid);
  }
  for (const input of [{ approvalDataIds: [] }, { approvalDataIds: [approvalDataId, approvalDataId] },
    { approvalDataIds: Array.from({ length: 11 }, (_, index) => String(index + 1)) }, { approvalDataIds: ['1', '9223372036854775808'] },
    { approvalDataIds: [approvalDataId], access_token: token }]) {
    await assert.rejects(f.batch(input), invalid);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.operatorChecks(), 0);
});

test('approval data rejects inconsistent response identifiers and retains upstream business errors', async t => {
  const f = await fixture(t, { ...success, ...flow(otherApprovalDataId), formData: { id: approvalDataId } });
  const invalid = { code: 'OA_WORKFLOW_APPROVAL_DATA_RESPONSE_INVALID', exitCode: 6 };
  await assert.rejects(f.get({ approvalDataId }), invalid);
  for (const flowInfos of [[flow(approvalDataId), flow(approvalDataId)], [flow(missingApprovalDataId)], [], {}]) {
    f.respond({ ...success, flowInfos });
    const input = { approvalDataIds: [approvalDataId, otherApprovalDataId] };
    if (Array.isArray(flowInfos) && flowInfos.length === 0) {
      assert.deepEqual(await f.batch(input), { items: [], missingApprovalDataIds: input.approvalDataIds });
    } else await assert.rejects(f.batch(input), invalid);
  }
  f.respond({ message: { errcode: '1200311', errmsg: privateValue } });
  await assert.rejects(f.get({ approvalDataId }), { code: 'OA_BUSINESS_ERROR', exitCode: 6 });
});

test('approval data refuses unsafe links and session token echoes', async t => {
  const f = await fixture(t, success);
  const invalid = { code: 'OA_LINK_RESPONSE_INVALID', exitCode: 6 };
  for (const link of [{ unexpected: signedLink }, [], 'file:///home/invoice.pdf', 'https://files.example.invalid/receipt.pdf?access_token=another-token',
    `https://files.example.invalid/receipt.pdf?opaque=${token}`]) {
    f.respond({ ...success, ...flow(approvalDataId), formData: { fileDownload_Urls: { receipt: link } } });
    await assert.rejects(f.get({ approvalDataId }), invalid);
    f.respond({ ...success, flowInfos: [{ ...flow(approvalDataId), formData: { fileDownload_Urls: { receipt: link } } }] });
    await assert.rejects(f.batch({ approvalDataIds: [approvalDataId] }), invalid);
  }
});
