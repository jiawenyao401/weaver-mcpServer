import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OaConnectionConfig } from '../src/runtime/config.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';

const operation = 'oa.workflow.form.fill';
const actor = '9007199254740993201';
const workflowId = '9007199254740993202';
const formId = '9007199254740993203';
const bindingRequestId = '9007199254740993204';
const requestId = '9007199254740993205';
const webBaseUrl = 'https://form-web.example.invalid';
const formUrl = `${webBaseUrl}/sp/workflow/flowpage/view/${requestId}`;
const reasonId = '9007199254740993206';
const dateId = '9007199254740993207';
const invoiceId = '9007199254740993208';
const invoiceSubFormId = '9007199254740993209';
const secret = 'WORKFLOW_FILL_CREDENTIAL_CANARY';
const token = 'WORKFLOW_FILL_ACCESS_CANARY';
const reason = { fieldId: reasonId, expected: 'Old reason', value: 'New reason' };
const date = { fieldId: dateId, expected: null, value: '2026-11-09' };
type FillInput = { workflowId: string; requestId: string; fields: { fieldId: string; expected: string | null; value: string }[] };
type FillResult = { requestId: string; formUrl: string | null; fieldIds: string[]; saved: boolean; readback: string;
  draftAssessment: { verifiedMainFieldIds: string[] } | null; execution: PublicExecutionSummary };
type Row = { id: string; fieldId: string; content?: string; dataText?: { content?: string; richContent?: string }; dataIndex?: number;
  formField?: { id: string; subFormId: string }; dataOptions?: { optionId: string; content?: string; optionObj?: Record<string, unknown> }[] };

async function setup(t: TestContext, template: 'full' | 'partial' | 'unconfigured' = 'full') {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-oa-form-fill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const connection = { provider: 'oa', environment: 'test', baseUrl: 'https://form.example.invalid/papi/openapi', webBaseUrl,
    tenantKey: 'fixture', corpId: 'fixture',
    operatorId: actor, appKeyRef: 'env:FIXTURE_OA_KEY', appSecretRef: 'env:FIXTURE_OA_SECRET',
    ...(template !== 'unconfigured' && { workflowDrafts: [{ workflowId, formId, bindingRequestId,
      fields: [{ fieldId: reasonId, componentKey: 'Text' }, ...(template === 'full' ? [{ fieldId: dateId, componentKey: 'DateComponent' }] : [])] }] }) };
  const writeConfig = (homeTravelExpense?: OaConnectionConfig['homeTravelExpense']) =>
    writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
      connections: { oa: { ...connection, homeTravelExpense } } }), { mode: 0o600 });
  await writeConfig();
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(directory, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 53).toString('base64'),
    FIXTURE_OA_KEY: 'WORKFLOW_FILL_KEY', FIXTURE_OA_SECRET: secret } }, signal: new AbortController().signal, timeoutMs: 3000 };
  const controls = { owner: actor, editable: true, label: '待提交', loseReceipt: false, metadataDrift: false, readOnlyReason: false,
    browserTiming: false, browserComponent: 'EinvoiceComponent',
    externalEditBeforeSave: undefined as (() => void) | undefined };
  let browserReads = 0;
  const patchCalls: unknown[] = [];
  const routes: string[] = [];
  const rows: Row[] = [{ id: '9007199254740993210', fieldId: reasonId, content: 'Old reason' }, {
    id: '9007199254740993211', fieldId: invoiceId, dataIndex: 1,
    formField: { id: invoiceId, subFormId: invoiceSubFormId }, dataOptions: [{ optionId: '9007199254740993212' }],
  }];
  t.mock.method(globalThis, 'fetch', async (source: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(source));
    assert.equal(url.hostname, 'form.example.invalid');
    const route = url.pathname.slice('/papi/openapi'.length);
    routes.push(route);
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value });
    if (route.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'WORKFLOW_FILL_CODE' });
    if (route.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: token, refreshToken: 'WORKFLOW_FILL_REFRESH', expires_in: 7200 });
    if (route.endsWith('/queryEmployee')) return data({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'Synthetic operator' }] });
    if (route.endsWith('/getCreateWorkflowList')) return data([]);
    if (route.endsWith('/getFieldById')) {
      assert.equal(url.searchParams.get('id'), formId);
      return Response.json({ message: { errcode: 0 }, formFields: [
        { id: reasonId, dataKey: 'reason', componentKey: controls.metadataDrift ? 'ImageComponent' : template === 'unconfigured' ? 'TextArea' : 'Text',
          subFormId: '-1', required: true, delete: false, readOnly: controls.readOnlyReason },
        { id: dateId, dataKey: 'date', componentKey: 'DateComponent', subFormId: '-1', required: false, delete: false },
        { id: invoiceId, dataKey: 'invoice', componentKey: controls.browserComponent, subFormId: invoiceSubFormId, required: false, delete: false },
      ] });
    }
    if (route.endsWith('/getWorkflowRequest')) {
      const id = url.searchParams.get('requestId');
      if (id === bindingRequestId) return data({ workflowBaseInfo: { requestId: id, workflowId }, formData: { form: { id: formId } } });
      assert.equal(id, requestId);
      const responseRows = structuredClone(rows);
      if (controls.browserTiming) {
        browserReads++;
        for (const row of responseRows.filter(row => row.fieldId === invoiceId)) {
          for (const option of row.dataOptions ?? []) {
            option.optionObj = { ...option.optionObj, costTimeInfo: `queryBrowserEntities costTime info, module：inc/biz, costTime：${browserReads} ms` };
          }
        }
      }
      return data({ workflowBaseInfo: { requestId, workflowId, userId: controls.owner, canEdit: controls.editable, flowStatus: { desc: controls.label } },
        formData: { formId, module: 'workflow', dataDetails: responseRows }, workflowRequestLogs: [] });
    }
    if (route.endsWith('/saveFormData')) {
      controls.externalEditBeforeSave?.();
      const body = String(options?.body);
      assert.match(body, new RegExp(`"userid":${actor}(?:[,}])`));
      assert.match(body, new RegExp(`"requestId":${requestId}(?:[,}])`));
      const { formData } = JSON.parse(body) as { formData: { dataDetails: { fieldId: string; content: string }[] } };
      patchCalls.push(formData);
      for (const detail of formData.dataDetails) {
        const stored = rows.find(row => row.fieldId === detail.fieldId);
        const value = detail.fieldId === dateId ? `${detail.content} 00:00:00` : detail.content;
        if (stored && template === 'unconfigured' && detail.fieldId === reasonId) {
          delete stored.content;
          stored.dataText = { content: value, richContent: value };
        } else if (stored) stored.content = value;
        else rows.push({ id: '9007199254740993213', fieldId: detail.fieldId, content: value });
      }
      if (controls.loseReceipt) throw new TypeError('Synthetic lost save response');
      return Response.json({ message: { errcode: 0, requestId } });
    }
    assert.fail(`Unexpected synthetic OA route ${route}`);
  });
  async function call(id: string, input: Record<string, unknown>, execution?: ExecutionContext['execution']) {
    const value = await execute(id, input, { ...context, ...(execution ? { execution } : {}) });
    const serialized = JSON.stringify(value);
    for (const canary of [secret, token, 'Old reason', 'New reason']) assert.equal(serialized.includes(canary), false);
    return value;
  }
  return { routes, patchCalls, rows, controls, writeConfig, login: () => call('auth.login', {}),
    draftContext: () => execute('oa.workflow.form.context', { workflowId, requestId }, context) as Promise<{
      fields: { fieldId: string; cliInput: string; value: unknown }[] }>,
    preview: (input: FillInput) => call(operation, input, { dryRun: true }) as Promise<FillResult>,
    prepare: (input: FillInput, idempotencyKey: string) => call('operations.prepare', { ...input, operation }, { idempotencyKey }) as Promise<FillResult>,
    apply: (input: FillInput, executionId: string) => call('operations.apply', { ...input, executionId }, { confirm: true }) as Promise<FillResult>,
    reconcile: (input: FillInput, executionId: string) => call('operations.reconcile', { ...input, executionId }) as Promise<FillResult> };
}

test('form fill sends one sparse patch and verifies both the changed and untouched values', async t => {
  const f = await setup(t);
  const input = { workflowId, requestId, fields: [reason, date] };
  assert.equal((await f.preview(input)).formUrl, null);
  assert.deepEqual(f.routes, []);
  await f.login();
  const prepared = await f.prepare(input, 'fill-once');
  assert.equal(prepared.saved, false);
  assert.equal(prepared.draftAssessment, null);
  assert.equal(prepared.formUrl, null);
  assert.deepEqual(f.patchCalls, []);
  const result = await f.apply(input, prepared.execution.executionId);
  assert.deepEqual({ id: result.requestId, readback: result.readback, saved: result.saved, fields: result.fieldIds },
    { id: requestId, readback: 'live', saved: true, fields: [reasonId, dateId] });
  assert.equal(result.formUrl, formUrl);
  assert.deepEqual(result.draftAssessment?.verifiedMainFieldIds, [reasonId, dateId]);
  assert.deepEqual(f.patchCalls, [{ formId, module: 'workflow', dataDetails: [
    { fieldId: reasonId, content: reason.value }, { fieldId: dateId, content: date.value },
  ] }]);
  assert.deepEqual(f.rows.find(row => row.fieldId === invoiceId)?.dataOptions, [{ optionId: '9007199254740993212' }]);
  const count = f.routes.length;
  const cached = await f.apply(input, prepared.execution.executionId);
  assert.equal(cached.readback, 'cached');
  assert.equal(cached.draftAssessment, null);
  assert.equal(cached.formUrl, formUrl);
  assert.equal((await f.prepare(input, 'fill-once')).formUrl, null);
  assert.equal(f.routes.length, count);
});

test('continues an owned editable draft even when its workflow can no longer be started and no template is configured', async t => {
  const f = await setup(t, 'unconfigured');
  await f.login();
  const value = '首行采购明细\n' + '确认采购数量、型号、交付日期。'.repeat(10);
  const input = { workflowId, requestId, fields: [{ ...reason, value }] };
  const plan = await f.prepare(input, 'unlisted-template');
  const saved = await f.apply(input, plan.execution.executionId);
  assert.equal(saved.readback, 'live');
  assert.equal(saved.formUrl, formUrl);
  assert.equal(f.patchCalls.length, 1);
  assert.deepEqual(f.rows[0]?.dataText, { content: value, richContent: value });
  assert.equal((await f.draftContext()).fields.find(field => field.fieldId === reasonId)?.value, value);
  assert.deepEqual(f.rows[1]?.dataOptions, [{ optionId: '9007199254740993212' }]);
  assert.ok(!f.routes.some(route => route.endsWith('/getCreateWorkflowList')));
  assert.equal((await f.apply(input, plan.execution.executionId)).readback, 'cached');
  assert.equal(f.patchCalls.length, 1);
});

test('reconciles a nested native TextArea without replay and withholds rich or conflicting content before another patch', async t => {
  const f = await setup(t, 'unconfigured');
  await f.login();
  const row = f.rows[0]!;
  delete row.content;
  row.dataText = { richContent: '原需求\r\n第二行' };
  const field = { fieldId: reasonId, expected: '原需求\n第二行', value: '修改后\n另一行' };
  const input = { workflowId, requestId, fields: [field] };
  const plan = await f.prepare(input, 'textarea-readback');
  f.controls.loseReceipt = true;
  await assert.rejects(f.apply(input, plan.execution.executionId), RecoveryError);
  const observed = await f.reconcile(input, plan.execution.executionId);
  assert.equal(observed.readback, 'live');
  assert.equal(f.patchCalls.length, 1);
  for (const richContent of ['<p>修改后</p>', '不同文本']) {
    row.dataText = { content: field.value, richContent };
    const current = (await f.draftContext()).fields.find(entry => entry.fieldId === reasonId);
    assert.equal(current?.cliInput, 'blocked');
    assert.equal(current.value, null);
    await assert.rejects(f.prepare({ ...input, fields: [{ ...field, expected: field.value, value: '另一次修改' }] }, 'conflicting-text'),
      { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
    assert.equal(f.patchCalls.length, 1);
  }
});

test('a write restriction introduced by OA after preparation prevents dispatch on an unconfigured form', async t => {
  const f = await setup(t, 'unconfigured');
  await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const plan = await f.prepare(input, 'permission-change');
  f.controls.readOnlyReason = true;
  await assert.rejects(f.apply(input, plan.execution.executionId), { code: 'OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED' });
  assert.equal(f.patchCalls.length, 0);
  f.controls.readOnlyReason = false;
  f.controls.editable = false;
  await assert.rejects(f.prepare(input, 'read-only-draft'), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  assert.equal(f.patchCalls.length, 0);
});

test('saves a live supported field omitted from a previously configured template', async t => {
  const f = await setup(t, 'partial');
  await f.login();
  const input = { workflowId, requestId, fields: [date] };
  const plan = await f.prepare(input, 'new-live-field');
  assert.equal((await f.apply(input, plan.execution.executionId)).saved, true);
  assert.deepEqual(f.patchCalls, [{ formId, module: 'workflow', dataDetails: [{ fieldId: dateId, content: date.value }] }]);
});

for (const template of ['partial', 'unconfigured'] as const) {
  test('dedicated expense draft keeps its original generic field scope with ' + template + ' binding', async t => {
    const f = await setup(t, template);
    await f.writeConfig({ workflowId, formId, bindingRequestId });
    await f.login();
    const fields = (await f.draftContext()).fields;
    assert.equal(fields.find(field => field.fieldId === dateId)?.cliInput, 'outside-policy');
    const input = { workflowId, requestId, fields: [reason] };
    if (template === 'partial') {
      assert.equal(fields.find(field => field.fieldId === reasonId)?.cliInput, 'supported');
      await assert.rejects(f.prepare({ ...input, fields: [date] }, 'expense-field-outside-scope'), { code: 'OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED' });
      const plan = await f.prepare(input, 'legacy-expense-fill');
      assert.equal((await f.apply(input, plan.execution.executionId)).saved, true);
    } else {
      assert.equal(fields.find(field => field.fieldId === reasonId)?.value, null);
      await assert.rejects(f.prepare(input, 'dedicated-only'), { code: 'OA_WORKFLOW_DRAFT_SPECIALIZED' });
      assert.equal(f.patchCalls.length, 0);
    }
  });
}

test('an independent writer between the final read and sparse save can be overwritten on the same field', async t => {
  const f = await setup(t); await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const plan = await f.prepare(input, 'same-field-window');
  f.controls.externalEditBeforeSave = () => { f.rows[0]!.content = 'Independent browser edit'; };
  const observed = await f.apply(input, plan.execution.executionId);
  assert.equal(observed.readback, 'live');
  assert.equal(f.rows[0]!.content, reason.value);
  assert.equal(f.patchCalls.length, 1);
});

test('an independent edit to a preserved field after the last read leaves the write uncertain without replay', async t => {
  const f = await setup(t); await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const plan = await f.prepare(input, 'other-field-window');
  f.controls.externalEditBeforeSave = () => { f.rows[1]!.dataOptions![0]!.optionId = '9007199254740993290'; };
  await assert.rejects(f.apply(input, plan.execution.executionId), RecoveryError);
  await assert.rejects(f.reconcile(input, plan.execution.executionId), RecoveryError);
  await assert.rejects(f.apply(input, plan.execution.executionId), RecoveryError);
  assert.equal(f.rows[0]!.content, reason.value);
  assert.equal(f.rows[1]!.dataOptions![0]!.optionId, '9007199254740993290');
  assert.equal(f.patchCalls.length, 1);
});

test('form fill fails before save when the draft, expected value or field authorization is invalid', async t => {
  const f = await setup(t);
  await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const prepared = await f.prepare(input, 'stale');
  f.rows[1]!.dataOptions![0]!.optionId = '9007199254740993290';
  await assert.rejects(f.apply(input, prepared.execution.executionId), { code: 'OA_WORKFLOW_FORM_FILL_PLAN_CHANGED' });
  f.controls.owner = '9007199254740993291';
  await assert.rejects(f.prepare(input, 'foreign'), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  f.controls.owner = actor;
  f.controls.editable = false;
  await assert.rejects(f.prepare(input, 'read-only'), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  f.controls.editable = true;
  f.controls.label = '审批中';
  await assert.rejects(f.prepare(input, 'not-a-draft'), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  f.controls.label = '待提交';
  await assert.rejects(f.prepare({ workflowId, requestId, fields: [{ ...reason, expected: 'Changed' }] }, 'old-value'),
    { code: 'OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH' });
  await assert.rejects(f.prepare({ workflowId, requestId, fields: [{ ...reason, fieldId: invoiceId }] }, 'invoice'),
    { code: 'OA_WORKFLOW_FORM_FILL_FIELD_NOT_ALLOWED' });
  f.controls.metadataDrift = true;
  await assert.rejects(f.prepare(input, 'field-type'), { code: 'OA_WORKFLOW_FORM_FILL_METADATA_INVALID' });
  assert.deepEqual(f.patchCalls, []);
});

test('form fill rejects the configured template reference without contacting OA', async t => {
  const f = await setup(t); await f.login();
  const before = f.routes.length;
  await assert.rejects(f.prepare({ workflowId, requestId: bindingRequestId, fields: [reason] }, 'reference-form'),
    { code: 'OA_WORKFLOW_REFERENCE_TARGET' });
  assert.equal(f.routes.length, before);
  assert.deepEqual(f.patchCalls, []);
});

test('a prepared form fill cannot write a draft newly reserved as another template reference', async t => {
  const f = await setup(t); await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const prepared = await f.prepare(input, 'reference-after-prepare');
  await f.writeConfig({ workflowId: '101', formId: '102', bindingRequestId: requestId });
  const before = f.routes.length;
  await assert.rejects(f.apply(input, prepared.execution.executionId), { code: 'OA_WORKFLOW_REFERENCE_TARGET' });
  await assert.rejects(f.prepare(input, 'reference-after-prepare'), { code: 'OA_WORKFLOW_REFERENCE_TARGET' });
  assert.equal(f.routes.length, before);
  assert.deepEqual(f.patchCalls, []);
});

test('lost form fill receipt reconciles by observing the same sparse patch without replay', async t => {
  const f = await setup(t);
  await f.login();
  const input = { workflowId, requestId, fields: [reason] };
  const prepared = await f.prepare(input, 'lost');
  const id = prepared.execution.executionId;
  f.controls.loseReceipt = true;
  await assert.rejects(f.apply(input, id), RecoveryError);
  const anotherInput = { workflowId, requestId, fields: [date] };
  const another = await f.prepare(anotherInput, 'after-uncertain');
  const readsBeforeConflict = f.routes.length;
  await assert.rejects(f.apply(anotherInput, another.execution.executionId), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.equal(f.routes.length, readsBeforeConflict);
  const observed = await f.reconcile(input, id);
  assert.equal(observed.readback, 'live');
  assert.deepEqual(observed.draftAssessment?.verifiedMainFieldIds, [reasonId]);
  assert.equal(observed.requestId, requestId);
  assert.equal(observed.formUrl, formUrl);
  assert.equal(f.patchCalls.length, 1);
  f.rows[1]!.dataOptions![0]!.optionId = '9007199254740993290';
  await assert.rejects(f.reconcile(input, id), RecoveryError);
  await assert.rejects(f.apply(input, id), RecoveryError);
  assert.equal(f.patchCalls.length, 1);
  f.controls.loseReceipt = false;
  const next = await f.prepare(anotherInput, 'after-readback');
  assert.equal((await f.apply(anotherInput, next.execution.executionId)).readback, 'live');
  assert.equal(f.patchCalls.length, 2);
});


for (const browserComponent of ['EinvoiceComponent', 'Workflow']) {
  test(`form fill tolerates changing ${browserComponent} query timing without changing the sparse patch`, async t => {
    const f = await setup(t); await f.login();
    f.controls.browserComponent = browserComponent;
    f.controls.browserTiming = true;
    f.rows[1]!.dataOptions![0]!.optionObj = { amount: '400.00', buyer: 'Synthetic company', number: 'SYNTHETIC-001' };
    const originalInvoice = structuredClone(f.rows[1]);
    const input = { workflowId, requestId, fields: [reason] };
    const plan = await f.prepare(input, 'browser-timing-save');
    const result = await f.apply(input, plan.execution.executionId);
    assert.equal(result.saved, true);
    assert.equal(result.readback, 'live');
    assert.deepEqual(f.rows[1], originalInvoice);
    assert.deepEqual(f.patchCalls, [{ formId, module: 'workflow', dataDetails: [{ fieldId: reasonId, content: reason.value }] }]);
    const count = f.routes.length;
    assert.equal((await f.apply(input, plan.execution.executionId)).readback, 'cached');
    assert.equal(f.routes.length, count);
  });

  test(`lost receipt with changing ${browserComponent} timing reconciles once and releases the draft for a subsequent patch`, async t => {
    const f = await setup(t); await f.login();
    f.controls.browserComponent = browserComponent;
    f.controls.browserTiming = true;
    const input = { workflowId, requestId, fields: [reason] };
    const plan = await f.prepare(input, 'browser-timing-lost-receipt');
    f.controls.loseReceipt = true;
    await assert.rejects(f.apply(input, plan.execution.executionId), RecoveryError);
    const result = await f.reconcile(input, plan.execution.executionId);
    assert.equal(result.readback, 'live');
    assert.equal(f.patchCalls.length, 1);
    f.controls.loseReceipt = false;
    const nextInput = { workflowId, requestId, fields: [date] };
    const next = await f.prepare(nextInput, 'after-browser-timing-reconcile');
    assert.equal((await f.apply(nextInput, next.execution.executionId)).readback, 'live');
    assert.equal(f.patchCalls.length, 2);
  });
}

for (const change of ['optionId', 'content', 'amount', 'buyer', 'number', 'rowId', 'nestedTiming']) {
  test(`browser timing normalization still rejects preserved invoice ${change} changes before dispatch`, async t => {
    const f = await setup(t); await f.login();
    f.controls.browserTiming = true;
    const option = f.rows[1]!.dataOptions![0]!;
    option.content = 'Synthetic invoice';
    option.optionObj = { amount: '400.00', buyer: 'Synthetic company', number: 'SYNTHETIC-001', nested: { costTimeInfo: 'business value' } };
    const input = { workflowId, requestId, fields: [reason] };
    const plan = await f.prepare(input, 'browser-business-conflict');
    if (change === 'optionId') option.optionId = '9007199254740993290';
    else if (change === 'content') option.content = 'Changed invoice';
    else if (change === 'rowId') f.rows[1]!.id = '9007199254740993291';
    else if (change === 'nestedTiming') option.optionObj.nested = { costTimeInfo: 'changed business value' };
    else option.optionObj[change] = 'changed business value';
    await assert.rejects(f.apply(input, plan.execution.executionId), { code: 'OA_WORKFLOW_FORM_FILL_PLAN_CHANGED' });
    assert.equal(f.patchCalls.length, 0);
  });
}

test('invoice business drift after dispatch remains uncertain and cannot be reconciled merely by ignoring query timing', async t => {
  const f = await setup(t); await f.login(); f.controls.browserTiming = true;
  const input = { workflowId, requestId, fields: [reason] };
  const plan = await f.prepare(input, 'browser-business-after-save');
  f.controls.externalEditBeforeSave = () => { f.rows[1]!.dataOptions![0]!.optionId = '9007199254740993290'; };
  await assert.rejects(f.apply(input, plan.execution.executionId), RecoveryError);
  await assert.rejects(f.reconcile(input, plan.execution.executionId), RecoveryError);
  assert.equal(f.patchCalls.length, 1);
});
