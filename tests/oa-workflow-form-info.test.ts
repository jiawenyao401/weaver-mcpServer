import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOaAuth } from '../src/providers/oa/session.js';
import { readOaWorkflowFormInfo, workflowFormInfoPath } from '../src/providers/oa/workflow-form-info.js';

const operatorId = '9007199254740993011';
const workflowId = '9007199254740993012';
const formId = '9007199254740993013';
const subFormId = '9007199254740993014';
const fieldId = '9007199254740993015';
const detailFieldId = '9007199254740993016';
const token = 'SYNTHETIC_FORM_INFO_ACCESS_TOKEN';
const canary = 'SYNTHETIC_FORM_INFO_PRIVATE_VALUE';
const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;

function successfulReply() {
  return { message: { errcode: '0', errmsg: canary }, mainFormList: [{ id: raw(formId), name: 'Expense', state: '启用',
    formType: 'company', module: 'workflow', otherParams: { private: canary } }],
  subFormList: [{ id: raw(subFormId), title: 'Details', mainFormId: raw(formId) }],
  mainFieldList: [{ id: raw(fieldId), name: 'Title', fieldLabel: 'Draft title', fieldType: 'Text', nativeType: 'Text',
    detail: false, detailTableId: -1, formId: raw(formId), required: true, delete: false, otherParams: { dataKey: 'title', private: canary } }],
  detailFieldList: [{ id: raw(detailFieldId), name: 'Department', fieldType: 'Related', nativeType: 'Related.Department',
    detail: true, detailTableId: raw(subFormId), formId: raw(formId) }],
  };
}

async function fixture(t: TestContext, reply: unknown = successfulReply()) {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-workflow-form-info-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'oa-test', profiles: { 'oa-test': { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'synthetic-form-info-tenant',
      corpId: 'synthetic-form-info-corp', operatorId, appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET' } },
  }), { mode: 0o600 });
  const paths: string[] = [];
  const formCalls: { method: string | undefined; query: Record<string, string>; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    const path = url.pathname;
    paths.push(path);
    if (path === '/papi/openapi/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_FORM_INFO_CODE' });
    if (path === '/papi/openapi/oauth2/access_token') return Response.json({ errcode: 0, accessToken: token,
      refreshToken: 'SYNTHETIC_FORM_INFO_REFRESH', expires_in: 7200 });
    if (path === '/papi/openapi/api/hrm/restful/queryEmployee') {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.ids, [operatorId]);
      return Response.json({ message: { errcode: 0 }, data: { current: 1, pageSize: 100, total: 1,
        data: [{ id: operatorId, username: 'Synthetic operator' }] } });
    }
    assert.equal(path, `/papi/openapi${workflowFormInfoPath}`);
    formCalls.push({ method: init?.method, query: Object.fromEntries(url.searchParams), body: JSON.parse(String(init?.body)) });
    return Response.json(reply);
  });
  const context = { config: { configPath, env: { HUAQING_STATE_HOME: join(root, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 131).toString('base64'),
    APP_KEY: 'SYNTHETIC_FORM_INFO_KEY', APP_SECRET: 'SYNTHETIC_FORM_INFO_SECRET' } },
  profile: 'oa-test', signal: new AbortController().signal, timeoutMs: 5000 };
  await runOaAuth('login', context);
  paths.length = 0;
  return { paths, formCalls, read: (input: unknown) => readOaWorkflowFormInfo(input, context) };
}

test('workflow form info requests all four sections by default and projects exact identifiers', async t => {
  const f = await fixture(t);
  const result = await f.read({ workflowId });
  assert.deepEqual(f.paths, ['/papi/openapi/api/hrm/restful/queryEmployee', `/papi/openapi${workflowFormInfoPath}`]);
  assert.deepEqual(f.formCalls, [{ method: 'POST', query: {}, body: { access_token: token, userid: operatorId, workflowId,
    needMainFormInfo: true, needDetailFormInfo: true, needMainFieldInfo: true, needDetailFieldInfo: true } }]);
  assert.deepEqual(result, { workflowId,
    mainForms: [{ formId, name: 'Expense', state: '启用', formType: 'company', module: 'workflow' }],
    detailForms: [{ subFormId, formId, name: 'Details' }],
    mainFields: [{ fieldId, formId, subFormId: null, name: 'Title', label: 'Draft title', fieldType: 'Text', nativeType: 'Text',
      dataKey: 'title', required: true, deleted: false }],
    detailFields: [{ fieldId: detailFieldId, formId, subFormId, name: 'Department', label: null, fieldType: 'Related',
      nativeType: 'Related.Department', dataKey: null, required: null, deleted: null }],
  });
  assert.equal(JSON.stringify(result).includes(canary), false);
});

test('workflow form info sends the selected switches and distinguishes empty from unrequested sections', async t => {
  const f = await fixture(t, { message: { errcode: 0 }, subFormList: [] });
  assert.deepEqual(await f.read({ workflowId, needMainFormInfo: false, needDetailFormInfo: true }),
    { workflowId, mainForms: null, detailForms: [], mainFields: null, detailFields: null });
  assert.deepEqual(f.formCalls[0]?.body, { access_token: token, userid: operatorId, workflowId,
    needMainFormInfo: false, needDetailFormInfo: true, needMainFieldInfo: false, needDetailFieldInfo: false });
});

test('workflow form info rejects caller identity overrides, non-canonical IDs, and an empty selection before HTTP', async t => {
  const f = await fixture(t);
  for (const input of [{ workflowId, userid: operatorId }, { workflowId, access_token: token },
    { workflowId: '001' }, { workflowId: `${workflowId}\n` }, { workflowId: 1 }, { workflowId, needMainFormInfo: false }]) {
    await assert.rejects(f.read(input), { code: 'OA_WORKFLOW_FORM_INFO_INPUT_INVALID', exitCode: 2 });
  }
  assert.deepEqual(f.paths, []);
});

test('workflow form info rejects inconsistent table bindings and preserves upstream business errors', async t => {
  const mismatched = successfulReply();
  mismatched.detailFieldList[0]!.detailTableId = raw(formId);
  const f = await fixture(t, mismatched);
  await assert.rejects(f.read({ workflowId }), { code: 'OA_WORKFLOW_FORM_INFO_RESPONSE_INVALID', exitCode: 6 });
  const filtered = await f.read({ workflowId, needDetailFieldInfo: true });
  assert.equal(filtered.detailForms, null);
  assert.equal(filtered.detailFields?.[0]?.subFormId, formId);
  mismatched.message.errcode = '1200311';
  await assert.rejects(f.read({ workflowId }), { code: 'OA_BUSINESS_ERROR', exitCode: 6 });
});
