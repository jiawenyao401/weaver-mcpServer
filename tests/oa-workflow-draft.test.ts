import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import Database from 'better-sqlite3';
import { createToolExecutor, type CallToolResult } from '../src/mcp-server/operations.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { hashWriteInput, RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';

const operation = 'oa.workflow.draft.create';
const actor = '9007199254740993101';
const webBaseUrl = 'https://draft-web.example.invalid';
const first = { workflowId: '9007199254740993102', formId: '9007199254740993103', bindingRequestId: '9007199254740993104',
  fields: [{ fieldId: '9007199254740993105', componentKey: 'Text' }] };
const second = { workflowId: '9007199254740993106', formId: '9007199254740993107', bindingRequestId: '9007199254740993108',
  fields: [{ fieldId: '9007199254740993109', componentKey: 'DateComponent' }] };
const plans = [first, second];
const workflowNames = ['用印申请', '采购需求审核表'];
const firstInput = { workflowId: first.workflowId, fields: [{ fieldId: first.fields[0]!.fieldId, value: '采购合同盖章' }] };
const secondInput = { workflowId: second.workflowId, fields: [{ fieldId: second.fields[0]!.fieldId, value: '2026-11-09' }] };
type DraftInput = typeof firstInput & { allowIncomplete?: true };
type DraftResult = { requestId: string | null; formUrl: string | null; draftSaved: boolean; readback: string; execution: PublicExecutionSummary;
  draftAssessment: { workflowId: string; formId: string; continuation: string; missingRequiredFieldIds: string[]; verifiedMainFieldIds: string[] } | null };
type WireForm = { formId: string; module: 'workflow'; dataDetails: { fieldId: string; content: string; dataIndex?: number; rowId?: string }[] };
type WireCreate = { workflowId: string; formData: WireForm; isnextflow: number; isNewFormData: boolean; isVerifyPer?: number };
const credential = 'WORKFLOW_DRAFT_CREDENTIAL_CANARY';
const bodyCanary = 'WORKFLOW_DRAFT_UPSTREAM_CANARY';
const extraFieldId = '9007199254740993110';
const uploadedFileId = '9007199254740993701';
const nextFileId = '9007199254740993702';

const startNode = '9007199254740993962';
const firstSubmit = 'oa.workflow.draft.submit';

async function setup(t: TestContext, withExtraRequiredField = false, enableSubmit = false, extraComponent = 'Text') {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-workflow-draft-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const configured = withExtraRequiredField ? [{ ...first, fields: [...first.fields,
    { fieldId: extraFieldId, componentKey: extraComponent }] }, { ...second, fields: [...second.fields, { fieldId: extraFieldId, componentKey: extraComponent }] }] : plans;
  const connection = { provider: 'oa', environment: 'test', baseUrl: 'https://draft.example.invalid/papi/openapi', webBaseUrl,
    tenantKey: 'fixture', corpId: 'fixture',
    operatorId: actor, appKeyRef: 'env:FIXTURE_DRAFT_KEY', appSecretRef: 'env:FIXTURE_DRAFT_SECRET', workflowDrafts: enableSubmit ? configured.map(target => ({ ...target, firstSubmitNodeId: startNode })) : configured };
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: connection } }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(directory, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 53).toString('base64'),
    FIXTURE_DRAFT_KEY: 'WORKFLOW_DRAFT_KEY', FIXTURE_DRAFT_SECRET: credential } }, signal: new AbortController().signal, timeoutMs: 3000 };
  const controls = { routePeople: [] as string[], nextReceiver: '333', approveNode: true, requiredEmpty: false, routeConfirm: false, canFlowNext: true, chooseRoute: false, wrongStart: false, lostSubmit: false, wrongSubmitLog: false, wrongLogRequest: false, wrongLogWorkflow: false,
    heldSubmit: undefined as undefined | (() => Promise<void>), conflictingRequiredEnvelope: false, includeMustField: true, wrongAck: false, normalizedNumber: null as string | null,
    drift: false, wrongOwner: false, wrongValue: false, loseReceipt: false, omitListedForm: false, wrongLinkedForm: false, secondActiveForm: false,
    otherCreatable: [] as Record<string, unknown>[], department: undefined as string | undefined,
    canEdit: true as boolean | undefined, logs: [] as unknown[] | undefined, unsupportedRequired: false,
    readbackRows: [] as Record<string, unknown>[], otherFields: [] as Record<string, unknown>[],
    readableFiles: [uploadedFileId, nextFileId],
    formInfoExtra: [] as Record<string, unknown>[], referenceRows: [] as Record<string, unknown>[],
    moneyNativeType: 'Money', compoundMoney: false, choiceReadback: undefined as unknown, changePhysicalRow: false,
    flowStatus: { desc: '待提交' } as { desc: string; code?: number } };
  const calls: string[] = [], creates: WireCreate[] = [];
  const created = new Map<string, WireCreate>();
  const submitted = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (source: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(source));
    assert.equal(url.hostname, 'draft.example.invalid');
    const route = url.pathname.slice('/papi/openapi'.length);
    const body = typeof options?.body === 'string' ? options.body : '';
    calls.push(route);
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value, private: bodyCanary });
    if (route.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'WORKFLOW_DRAFT_CODE' });
    if (route.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: 'WORKFLOW_DRAFT_ACCESS', refreshToken: 'WORKFLOW_DRAFT_REFRESH', expires_in: 7200 });
    if (route.endsWith('/queryEmployee')) return data({ current: 1, pageSize: 100, total: 1, data: [{ id: actor,
      username: 'Synthetic operator', ...(controls.department && { department: controls.department }) }] });
    if (route.endsWith('/getFieldOption')) return data({ total: 3, maxPage: 1,
      data: [{ id: '0', name: '普通' }, { id: '5', name: '专题' }, { id: actor, name: '专题' }] });
    if (route.endsWith('/queryFileInfo')) {
      const { auth, tenantKey, module, pageSize } = JSON.parse(body);
      assert.equal(auth, true);
      assert.equal(tenantKey, 'fixture');
      assert.equal(module, 'document');
      assert.match(body, new RegExp('"userid":' + actor));
      const results = controls.readableFiles.filter(id => body.includes(id))
        .map(fileId => ({ fileId, fileName: '用途说明.docx', module: 'document', size: 1024 }));
      return data({ pageNo: 1, pageSize, totalCount: results.length, hasNext: false, result: results });
    }
    if (route.endsWith('/queryOrg')) {
      const id = /"ids":\[(\d+)\]/u.exec(body)?.[1];
      const rows = id === '33' && controls.department ? [{ id, type: 'subcompany' }]
        : [{ id: '32', type: 'department', ...(controls.department && { subcompanyid: '33' }) }];
      return data({ current: 1, pageSize: 2, total: 1, data: rows });
    }
    if (route.endsWith('/getCreateWorkflowList')) {
      const { wfpCode } = JSON.parse(body) as { wfpCode: number };
      assert.ok(wfpCode === 0 || wfpCode === 1);
      const plan = configured[wfpCode]!;
      return data([{ id: plan.workflowId, workflowName: workflowNames[wfpCode]!, ...(controls.omitListedForm ? {} : { formId: plan.formId }) },
        ...(wfpCode === 1 ? controls.otherCreatable : [])]);
    }
    if (route.endsWith('/getFormInfo')) {
      const requested = JSON.parse(body);
      const plan = configured.find(item => item.workflowId === requested.workflowId)!;
      const formId = controls.wrongLinkedForm ? '88899' : plan.formId;
      return Response.json({ message: { errcode: 0 },
        ...(requested.needMainFormInfo && { mainFormList: [{ id: formId, name: workflowNames[0], module: 'workflow', state: '启用' },
          ...(controls.secondActiveForm ? [{ id: '751', name: 'Other form', module: 'workflow', state: '启用' }] : [])] }),
        ...(requested.needDetailFormInfo && { subFormList: [] }),
        ...(requested.needDetailFieldInfo && { detailFieldList: [] }),
        ...(requested.needMainFieldInfo && { mainFieldList: [...plan.fields.map(field => ({ id: field.fieldId, formId,
          name: '填单名称', fieldType: field.componentKey, nativeType: field.componentKey === 'Money' ? controls.moneyNativeType : 'VARCHAR',
          ...(field.componentKey === 'Money' && { complex: controls.compoundMoney }), delete: false, required: true })), ...controls.formInfoExtra] }) });
    }
    if (route.endsWith('/getFieldById')) {
      const plan = configured.find(item => item.formId === url.searchParams.get('id'));
      assert.ok(plan);
      const fields = controls.unsupportedRequired ? [...plan.fields, { fieldId: extraFieldId, componentKey: 'ImageComponent' }] : plan.fields;
      return Response.json({ message: { errcode: 0 }, formFields: [...fields.map(field => ({ id: field.fieldId, dataKey: 'fixtureField', title: '填单名称',
        componentKey: controls.drift ? 'ImageComponent' : field.componentKey, subFormId: '-1', required: true, delete: false })), ...controls.otherFields] });
    }
    if (route.endsWith('/doCreateRequest')) {
      assert.match(body, new RegExp(`"userid":${actor}`));
      const value = JSON.parse(body) as WireCreate;
      assert.equal(value.isnextflow, 0);
      assert.equal(value.isNewFormData, true);
      creates.push(value);
      const id = String(9007199254740993190n + BigInt(creates.length));
      created.set(id, value);
      if (controls.loseReceipt) throw new TypeError(bodyCanary);
      return Response.json({ message: { errcode: 0, requestId: id } });
    }
    if (route.endsWith('/getWorkflowRequest')) {
      const requestId = url.searchParams.get('requestId')!;
      const plan = configured.find(item => item.bindingRequestId === requestId);
      if (plan) return data({ workflowBaseInfo: { requestId, workflowId: plan.workflowId }, formData: { form: { id: plan.formId }, dataDetails: controls.referenceRows } });
      const value = created.get(requestId);
      assert.ok(value);
      const formData = controls.wrongValue ? { ...value.formData, dataDetails: value.formData.dataDetails.map(row => ({ ...row, content: 'Unexpected value' })) } : value.formData;
      return data({ workflowBaseInfo: { requestId, workflowId: value.workflowId, userId: controls.wrongOwner ? '9007199254740993199' : actor,
        lastNodeId: startNode, lastNodeType: controls.wrongStart ? 'APPROVE' : 'START', canEdit: controls.canEdit,
        flowStatus: submitted.has(requestId) ? { code: 1, desc: '审批中' } : controls.flowStatus }, formData: { ...formData, dataStatus: submitted.has(requestId) ? 'PROCESSED' : 'CREATING',
          dataDetails: [...formData.dataDetails.map(row => {
            if (row.fieldId === extraFieldId && controls.choiceReadback !== undefined) return { ...row, dataOptions: controls.choiceReadback };
            if (row.fieldId === extraFieldId && controls.normalizedNumber !== null) return { ...row, content: controls.normalizedNumber };
            return row;
          }), ...controls.readbackRows] }, workflowRequestLogs: submitted.has(requestId)
            ? [{ logType: 'SUBMIT', userId: controls.wrongSubmitLog ? '999' : actor, nodeId: startNode,
              requestId: controls.wrongLogRequest ? '888' : requestId, workflowId: controls.wrongLogWorkflow ? '777' : value.workflowId }] : controls.logs });
    }
    if (route.endsWith('/batchVerifyMustField')) {
      const { userId, requestIds: [requestId] } = JSON.parse(body) as { userId: string; requestIds: string[] };
      assert.deepEqual(JSON.parse(body), { userId: actor, requestIds: [requestId] });
      assert.ok(requestId && created.has(requestId));
      const stored = created.get(requestId)!;
      const requiredEmpty = controls.requiredEmpty || configured.find(item => item.workflowId === stored.workflowId)!.fields.some(
        field => !stored.formData.dataDetails.some(row => row.fieldId === field.fieldId && row.content));
      const rawId = (value: string) => (JSON as JSON & { rawJSON(text: string): object }).rawJSON(value);
      return Response.json({ code: 200, status: true, fail: controls.conflictingRequiredEnvelope, data: { [requestId + '_' + userId]: {
        userId: rawId(userId), requestId: rawId(requestId), nodeId: rawId(startNode), status: controls.approveNode,
        ...(controls.includeMustField ? { mustFieldIsEmpty: requiredEmpty } : {}), msg: bodyCanary,
      } } });
    }
    if (route.endsWith('/canFlowNextNode')) {
      const args = JSON.parse(body) as { requestId: string; userCurrentNodeId: string; needVerifySelectFlow: number };
      assert.ok(created.has(args.requestId));
      assert.equal(args.userCurrentNodeId, startNode);
      assert.equal(args.needVerifySelectFlow, 1);
      assert.match(body, new RegExp('"userid":' + actor));
      return Response.json({ code: 200, status: true, fail: false, data: { status: true, canFlowNextNode: controls.canFlowNext, canSelectFlow: controls.chooseRoute } });
    }
    if (route.endsWith('/getSubmitShowNodes')) {
      assert.match(body, new RegExp('"userid":' + actor));
      return Response.json({ code: 200, status: true, fail: false, data: { submitConfirm: controls.routeConfirm, operateNodeInfo: controls.routeConfirm && controls.routePeople.length
        ? [{ nodeId: '222', nodeName: '主管审批', nodeType: '1', nodeAttr: '0', isAdd: false, isAddedFreeNode: false, isFreeChoice: true,
          allowModify: false, signType: '0', ccSignType: '4', groupCcOperators: [], ccOperatorInfos: [], nodeAddOperators: [],
          freeChoiceOptGroupId: '12', freeChoiceOptGroupDtId: '13', freeChoiceUserRangeIds: controls.routePeople }] : [] } });
    }
    if (route.endsWith('/getSelectFlowNodeInfos')) {
      const q = JSON.parse(body);
      assert.ok(created.has(q.requestId) && q.userCurrentNodeId === startNode);
      assert.deepEqual([q.needNodeOperator, q.needCalOperatorRange, q.needCanSelectUser], [1, 1, 1]);
      assert.equal(q.orgParamMap, undefined);
      return Response.json({ code: 200, status: true, fail: false, data: { nodeInfos: [{ id: '222', name: '主管审批', nodeType: 1, nodeAttrCode: 0,
        operatorInfo: [{ signOrder: 0, signGroup: '0' }] }], canSelelctOperatorMap: { '222': controls.routePeople.map(id => ({ id, name: '测试主管' })) } } });
    }
    if (route.endsWith('/getNodeContextInfo')) {
      const q = JSON.parse(body);
      assert.equal(q.onlyOperator, true);
      if (q.userCurrentNodeId === startNode && !submitted.has(q.requestId)) return data({ currentNode: {
        nodeId: startNode, nodeType: 'START', nodeAttr: 'COMMON', isCurrentNode: true, operatorUsers: [{ userId: actor }], nextNodeIds: ['222'],
      } });
      assert.ok(submitted.has(q.requestId) && q.userCurrentNodeId === '222');
      return data({ currentNode: { nodeType: 'APPROVE', nodeAttr: 'COMMON', nodeId: '222', isCurrentNode: true, operatorUsers: [{ userId: controls.nextReceiver }] } });
    }
    if (route.endsWith('/submitRequest')) {
      const requestId = /"requestId":([1-9][0-9]*)[,}]/u.exec(body)?.[1];
      assert.ok(requestId && created.has(requestId));
      const { selectFlowParam, nodeAddOperators, ...fixed } = JSON.parse(body);
      if (controls.chooseRoute) assert.deepEqual(selectFlowParam, { selectNextFlowData: [{ nodeId: 222, nodeOperators: [{ userId: 333 }] }] });
      else assert.equal(selectFlowParam, undefined);
      if (controls.routeConfirm) assert.deepEqual(nodeAddOperators, [{ nodeId: '222', operators: [{ id: '333' }], freeChoiceOptGroupId: '12', freeChoiceOptGroupDtId: '13', isFreeChoice: true }]);
      else assert.equal(nodeAddOperators, undefined);
      assert.deepEqual(Object.keys(fixed).sort(), ['userid', 'requestId', 'userCurrentNodeId', 'skipFlowPointVerify', 'isVerifyFormRequired', 'formSaveFailInterdictFlow'].sort());
      for (const key of ['userid', 'userCurrentNodeId']) assert.match(body, new RegExp('"' + key + '":' + (key === 'userid' ? actor : startNode)));
      assert.deepEqual([JSON.parse(body).isVerifyFormRequired, JSON.parse(body).skipFlowPointVerify, JSON.parse(body).formSaveFailInterdictFlow], [true, 0, true]);
      await controls.heldSubmit?.();
      submitted.add(requestId);
      if (controls.lostSubmit) throw new TypeError(bodyCanary);
      return Response.json({ message: { errcode: 0, requestId: controls.wrongAck ? '999' : requestId } });
    }
    if (route.endsWith('/saveFormData')) {
      const requestId = /"requestId":([1-9][0-9]*)(?:[,}])/u.exec(body)?.[1];
      assert.ok(requestId);
      const { formData } = JSON.parse(body) as { formData: WireForm };
      const stored = created.get(requestId);
      assert.ok(stored);
      for (const row of formData.dataDetails) {
        const existing = stored.formData.dataDetails.find(existing => existing.fieldId === row.fieldId && existing.dataIndex === row.dataIndex);
        if (existing) Object.assign(existing, row);
        else stored.formData.dataDetails.push(row.dataIndex ? { ...row, rowId: String(88500 + row.dataIndex) } : row);
      }
      if (controls.changePhysicalRow) controls.readbackRows[0]!.rowId = '889';
      return Response.json({ message: { errcode: 0, requestId } });
    }
    assert.fail(`Unexpected synthetic OA route ${route}`);
  });
  async function call(id: string, input: Record<string, unknown>, execution?: ExecutionContext['execution']) {
    const value = await execute(id, input, { ...context, ...(execution ? { execution } : {}) });
    const serialized = JSON.stringify(value);
    for (const canary of [bodyCanary, credential, 'WORKFLOW_DRAFT_ACCESS', 'WORKFLOW_DRAFT_REFRESH']) assert.equal(serialized.includes(canary), false);
    return value;
  }
  return { calls, creates, controls, call, config: context.config, login: () => call('auth.login', {}),
    prepare: (input: DraftInput, idempotencyKey: string) => call('operations.prepare', { ...input, operation }, { idempotencyKey }) as Promise<DraftResult>,
    apply: (input: DraftInput, executionId: string) => call('operations.apply', { ...input, executionId }, { confirm: true }) as Promise<DraftResult>,
    reconcile: (input: DraftInput, executionId: string) => call('operations.reconcile', { ...input, executionId }) as Promise<DraftResult> };
}

test('one public draft capability prepares and creates two differently configured OA workflows', async t => {
  const f = await setup(t);
  const profile = await f.call('profile.show', {}) as { connections: { oa: { config: { workflowDrafts: unknown } } } };
  assert.deepEqual(profile.connections.oa.config.workflowDrafts, plans);
  const preview = await f.call(operation, firstInput, { dryRun: true }) as DraftResult;
  assert.equal(preview.formUrl, null);
  assert.equal(preview.draftAssessment, null);
  assert.equal(f.calls.length, 0);
  await f.login();
  for (const [index, input] of [firstInput, secondInput].entries()) {
    const key = `fixture-${index}`;
    const prepared = await f.prepare(input, key);
    assert.equal(prepared.execution.status, 'prepared');
    assert.equal(prepared.draftSaved, false);
    assert.equal(prepared.formUrl, null);
    assert.equal(f.creates.length, index);
    const status = await f.call('operations.status', { operation, idempotencyKey: key }) as PublicExecutionSummary;
    assert.equal(status.executionId, prepared.execution.executionId);
    const result = await f.apply(input, status.executionId);
    assert.equal(result.draftSaved, true);
    assert.equal(result.readback, 'live');
    assert.equal(result.execution.status, 'succeeded');
    assert.equal(result.requestId, String(9007199254740993191n + BigInt(index)));
    assert.equal(result.formUrl, `${webBaseUrl}/sp/workflow/flowpage/view/${result.requestId}`);
    assert.deepEqual(f.creates[index]!.formData, { formId: plans[index]!.formId, module: 'workflow',
      dataDetails: input.fields.map(field => ({ fieldId: field.fieldId, content: field.value })) });
    const before: number = f.calls.length;
    const cached = await f.apply(input, status.executionId);
    assert.equal(cached.readback, 'cached');
    assert.equal(cached.formUrl, result.formUrl);
    assert.equal((await f.prepare(input, key)).formUrl, null);
    assert.equal(f.calls.length, before);
  }
  assert.equal(f.creates.length, 2);
});

test('new ordinary drafts save a verified Word file to their selected attachment field', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.otherFields = [
    { id: extraFieldId, title: '用途说明附件', componentKey: 'FileComponent', subFormId: '-1', required: false, delete: false },
    { id: '3999', title: '其他附件', componentKey: 'FileComponent', subFormId: '-1', required: false, delete: false },
  ];
  const attachment = { fieldId: extraFieldId, value: { fileIds: [uploadedFileId] } };
  const input = { ...firstInput, fields: [...firstInput.fields, attachment] };
  const rejected = { ...input, fields: [...firstInput.fields, { ...attachment, value: { fileIds: ['4000'] } }] };
  await assert.rejects(f.call(operation, rejected, { confirm: true, idempotencyKey: 'missing-upload' }),
    { code: 'OA_WORKFLOW_FILE_UNAVAILABLE' });
  assert.equal(f.creates.length, 0);

  const saved = await f.call(operation, input, { confirm: true, idempotencyKey: 'with-upload' }) as DraftResult;
  assert.equal(saved.readback, 'live');
  assert.ok(saved.draftAssessment?.verifiedMainFieldIds.includes(extraFieldId));
  assert.deepEqual(f.creates[0]!.formData.dataDetails.find(row => row.fieldId === extraFieldId),
    { fieldId: extraFieldId, dataOptions: [{ optionId: uploadedFileId }] });
  const tools = await createToolExecutor({ config: f.config, tools: ['oa.workflow.form.context'] });
  const current = mcpData<{ fields: { fieldId: string; value: unknown; valueSource: string }[] }>(
    await tools.call('huaqing_oa_workflow_form_context', { input: { workflowId: first.workflowId, requestId: saved.requestId } }));
  for (const [fieldId, value] of [[extraFieldId, { fileIds: [uploadedFileId] }], ['3999', null]]) {
    const field = current.fields.find(field => field.fieldId === fieldId);
    assert.deepEqual(field?.value, value);
    assert.equal(field?.valueSource, 'current-draft');
  }
});

test('ordinary draft fill appends a new file and preserves other fields through same-key retry', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.otherFields = [
    { id: extraFieldId, title: '项目情况说明附件', componentKey: 'FileComponent', subFormId: '-1', required: false, delete: false },
    { id: '3999', title: '其他附件', componentKey: 'FileComponent', subFormId: '-1', required: false, delete: false },
  ];
  const old = { fileIds: [uploadedFileId] };
  const start = { ...secondInput, fields: [...secondInput.fields, { fieldId: extraFieldId, value: old }, { fieldId: '3999', value: old }] };
  const created = await f.call(operation, start, { confirm: true, idempotencyKey: 'started-with-word' }) as DraftResult;
  f.controls.readableFiles = [nextFileId];
  const next = { fileIds: [uploadedFileId, nextFileId] };
  const patch = { workflowId: second.workflowId, requestId: created.requestId,
    fields: [{ fieldId: extraFieldId, expected: old, value: next }] };
  const callFill = (input: typeof patch, key: string) =>
    f.call('oa.workflow.form.fill', input, { confirm: true, idempotencyKey: key }) as Promise<DraftResult>;
  await assert.rejects(callFill({ ...patch, fields: [{ ...patch.fields[0]!, value: { fileIds: [nextFileId] } }] }, 'attachment-removal'),
    { code: 'OA_WORKFLOW_FORM_FILL_ATTACHMENT_REMOVAL' });
  await assert.rejects(callFill({ ...patch, fields: [{ ...patch.fields[0]!, expected: { fileIds: ['4000'] }, value: { fileIds: ['4000', nextFileId] } }] }, 'attachment-stale'),
    { code: 'OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH' });
  assert.equal(f.calls.filter(call => call.endsWith('/saveFormData')).length, 0);

  const saved = await callFill(patch, 'appended-pdf');
  assert.equal(saved.readback, 'live');
  assert.deepEqual(saved.draftAssessment?.verifiedMainFieldIds, [extraFieldId]);
  const replayed = await callFill(patch, 'appended-pdf');
  assert.equal(replayed.readback, 'cached');
  f.controls.readableFiles = [];
  const observation = await f.call('operations.reconcile', { ...patch, executionId: saved.execution.executionId }) as DraftResult;
  assert.equal(observation.readback, 'live');
  assert.equal(f.calls.filter(call => call.endsWith('/saveFormData')).length, 1);
  const stored = await f.call('oa.workflow.form.context', { workflowId: patch.workflowId, requestId: patch.requestId }) as
    { fields: { fieldId: string; value: unknown }[] };
  assert.deepEqual(stored.fields.find(field => field.fieldId === extraFieldId)?.value, next);
  assert.deepEqual(stored.fields.find(field => field.fieldId === '3999')?.value, old);
});

test('draft creation fills verified initiator defaults discovered from live fields for unrelated forms', async t => {
  let now = Date.parse('2026-11-23T17:00:00Z');
  t.mock.method(Date, 'now', () => now++);
  const f = await setup(t);
  f.controls.department = '32';
  const entries = [
    ['20', '发起人', 'fqr', 'Employee'],
    ['21', '发起部门', 'fqbm', 'Department'],
    ['22', '发起单位', 'fqdw', 'Subcompany'],
    ['23', '发起时间', 'fqsj', 'DateComponent'],
    ['24', '采购需求部门', 'cgxqbm', 'Department'],
  ];
  await f.login();
  for (const [index, input] of [firstInput, secondInput].entries()) {
    f.controls.otherFields = entries.map(([id, title, dataKey, componentKey]) => ({
      id: String(Number(id) + index * 10),
      title: index ? title!.replace('发起', '申请') : title,
      dataKey: index ? dataKey!.replace(/^fq/u, 'sq') : dataKey,
      componentKey, subFormId: '-1', required: false, delete: false,
    }));
    const execution = { confirm: true, idempotencyKey: 'initiator-' + index };
    const result = index === 0 ? await f.call(operation, input, execution) as DraftResult
      : mcpData<DraftResult>(await (await createToolExecutor({ config: f.config, tools: [operation], allowWrite: true }))
        .call('huaqing_oa_workflow_draft_create', { input, execution }));
    assert.equal(result.readback, 'live');
    const base = index * 10 + 20;
    const expected = [
      { fieldId: String(base), dataOptions: [{ optionId: actor, type: 'user' }] },
      { fieldId: String(base + 1), dataOptions: [{ optionId: '32', type: 'department' }] },
      { fieldId: String(base + 2), dataOptions: [{ optionId: '33', type: 'subcompany' }] },
      { fieldId: String(base + 3), content: '2026-11-24' },
    ];
    const rows = f.creates[index]!.formData.dataDetails;
    for (const field of expected) assert.deepEqual(rows.find(row => row.fieldId === field.fieldId), field);
    assert.equal(rows.some(row => row.fieldId === String(base + 4)), false);
  }
});

test('reception reimbursement discovers and saves applicant organization and a separate ordinary attachment', async t => {
  const f = await setup(t);
  f.controls.department = '32';
  const fields = [
    ['1253312392526553089', '申请人', 'sqr', 'Employee'],
    ['1253312392526553090', '申请部门', 'sqbm', 'Department'],
    ['1261545020234547215', '申请单位', 'sqdw', 'Subcompany'],
    ['1253312392526553091', '附件', 'fj', 'FileComponent'],
  ] as const;
  f.controls.otherFields = fields.map(([id, title, dataKey, componentKey]) => ({
    id, title, dataKey, componentKey, subFormId: '-1', required: false, delete: false,
  }));
  await f.login();
  const context = await f.call('oa.workflow.form.context', { workflowId: first.workflowId }) as {
    fields: { fieldId: string; value: unknown; cliInput: string; valueSource: string; needsInput: boolean | null }[];
  };
  for (const [field, optionId] of [[fields[0], actor], [fields[1], '32'], [fields[2], '33']] as const) {
    const match = context.fields.find(row => row.fieldId === field[0]);
    assert.equal(match?.cliInput, 'supported');
    assert.equal(match?.valueSource, 'account-default');
    assert.equal(match?.needsInput, false);
    assert.deepEqual(match?.value, { optionIds: [optionId] });
  }
  assert.equal(context.fields.find(row => row.fieldId === fields[3][0])?.cliInput, 'supported');
  const attachment = { fieldId: fields[3][0], value: { fileIds: [uploadedFileId] } };
  const result = await f.call(operation, { ...firstInput, fields: [...firstInput.fields, attachment] },
    { confirm: true, idempotencyKey: 'reception-org-and-file' }) as DraftResult;
  assert.equal(result.readback, 'live');
  for (const field of fields) assert.ok(result.draftAssessment?.verifiedMainFieldIds.includes(field[0]), field[1]);
  const receipt = await f.call('oa.workflow.form.context', { workflowId: first.workflowId, requestId: result.requestId }) as typeof context;
  assert.deepEqual(receipt.fields.find(row => row.fieldId === attachment.fieldId)?.value, attachment.value);
});

test('new-form context exposes account defaults and deferred creation keeps its prepared date', async t => {
  let now = Date.parse('2026-11-23T15:59:30Z');
  t.mock.method(Date, 'now', () => now++);
  const f = await setup(t);
  f.controls.otherFields = [
    { id: '22', title: '申请人', dataKey: 'sqr', componentKey: 'Employee', subFormId: '-1', required: true, delete: false },
    { id: '23', title: '申请日期', dataKey: 'sqrq', componentKey: 'DateComponent', subFormId: '-1', required: true, delete: false },
    { id: '24', title: '发起单位', dataKey: 'fqdw', componentKey: 'Subcompany', subFormId: '-1', required: false, delete: false },
  ];
  await f.login();
  const ctx = await f.call('oa.workflow.form.context', { workflowId: first.workflowId }) as { fields: {
    fieldId: string; value: unknown; valueSource: string; needsInput: boolean | null;
  }[] };
  for (const [id, expected] of [['22', { optionIds: [actor] }], ['23', '2026-11-23']] as const) {
    const found = ctx.fields.find(field => field.fieldId === id);
    assert.equal(found?.valueSource, 'account-default');
    assert.equal(found?.needsInput, false);
    assert.deepEqual(found?.value, expected);
  }
  assert.equal(ctx.fields.find(field => field.fieldId === '24')?.valueSource, 'unknown');
  const prepared = await f.prepare(firstInput, 'initiator-frozen-day');
  now += 60_000;
  const applied = await f.apply(firstInput, prepared.execution.executionId);
  assert.equal(applied.readback, 'live');
  const rows = f.creates[0]!.formData.dataDetails;
  assert.deepEqual(rows.find(row => row.fieldId === '23'), { fieldId: '23', content: '2026-11-23' });
  assert.equal(rows.some(row => row.fieldId === '24'), false);
  assert.equal((await f.reconcile(firstInput, prepared.execution.executionId)).readback, 'live');
  assert.equal(f.creates.length, 1);

  f.controls.otherFields[0]!.required = false;
  f.controls.otherFields.push({ id: '25', title: '发起人', dataKey: 'fqr', componentKey: 'Employee',
    subFormId: '-1', required: false, delete: false });
  const explicitDate = { fieldId: '23', value: '2026-11-22' };
  const explicit = { ...firstInput, fields: [...firstInput.fields, explicitDate] };
  const saved = await f.call(operation, explicit, { confirm: true, idempotencyKey: 'initiator-explicit-date' }) as DraftResult;
  assert.equal(saved.readback, 'live');
  const explicitRows = f.creates[1]!.formData.dataDetails;
  assert.deepEqual(explicitRows.find(row => row.fieldId === '23'), { fieldId: '23', content: explicitDate.value });
  assert.ok(explicitRows.every(row => row.fieldId !== '22' && row.fieldId !== '25'));
});

for (const [component, original, updated, invalid, kind] of [
  ['CheckBox', ['5', '0'], [actor], ['999'], undefined],
  ['RadioBox', ['0'], ['5'], ['5', '0'], undefined],
  ['Select', [actor], ['0'], ['999'], undefined],
  ['Employee', [actor], null, ['8'], 'user'],
  ['Department', ['32'], null, ['8'], 'department'],
] as const) {
  test('generic create and fill verify formal field IDs before dispatch for ' + component, async t => {
    const f = await setup(t, true, false, component); await f.login();
    const choice = (ids: readonly string[]) => ({ fieldId: extraFieldId, value: { optionIds: [...ids] } });
    const input = { ...firstInput, fields: [...firstInput.fields, choice(original)] };
    await assert.rejects(f.call(operation, { ...input, fields: [...firstInput.fields, choice(invalid)] },
      { confirm: true, idempotencyKey: 'bad-ids' }));
    assert.equal(f.creates.length, 0);
    const draft = await f.call(operation, input, { confirm: true, idempotencyKey: 'choice-ids' }) as DraftResult;
    assert.equal(draft.readback, 'live');
    assert.deepEqual(f.creates[0]?.formData.dataDetails.find(row => row.fieldId === extraFieldId),
      { fieldId: extraFieldId, dataOptions: [...original].sort().map(optionId => ({ optionId, ...(kind && { type: kind }) })) });
    if (updated) {
      const change = { workflowId: input.workflowId, requestId: draft.requestId, fields: [{ ...choice(updated), expected: choice(original).value }] };
      await assert.rejects(f.call('oa.workflow.form.fill', { ...change, fields: [{ ...choice(updated), expected: null }] },
        { confirm: true, idempotencyKey: 'stale-ids' }), { code: 'OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH' });
      assert.equal(f.calls.filter(path => path.endsWith('/saveFormData')).length, 0);
      const result = await f.call('oa.workflow.form.fill', change, { confirm: true, idempotencyKey: 'update-ids' }) as DraftResult;
      assert.equal(result.readback, 'live');
      assert.deepEqual(result.draftAssessment?.missingRequiredFieldIds, []);
    }
  });
}

test('a first-ever generic draft binds an explicitly creatable template and one active OA form before create and fill', async t => {
  const f = await setup(t);
  const path = f.config.configPath!;
  const deployed = JSON.parse(await readFile(path, 'utf8'));
  const policy = deployed.connections.oa.workflowDrafts[0];
  delete policy.bindingRequestId;
  policy.bindingVerification = 'creatable-workflow';
  await writeFile(path, JSON.stringify(deployed));
  await f.login();
  f.controls.omitListedForm = true;
  f.controls.wrongLinkedForm = true;
  await assert.rejects(f.prepare(firstInput, 'wrong-form'), { code: 'OA_WORKFLOW_DRAFT_BINDING_MISMATCH' });
  f.controls.wrongLinkedForm = false;
  f.controls.secondActiveForm = true;
  await assert.rejects(f.prepare(firstInput, 'ambiguous-form'), { code: 'OA_WORKFLOW_DRAFT_BINDING_MISMATCH' });
  assert.equal(f.creates.length, 0);
  f.controls.secondActiveForm = false;
  const prepared = await f.prepare(firstInput, 'no-historical-instance');
  const saved = await f.apply(firstInput, prepared.execution.executionId);
  const result = await f.call('oa.workflow.form.fill', { workflowId: first.workflowId, requestId: saved.requestId,
    fields: [{ fieldId: firstInput.fields[0]!.fieldId, expected: firstInput.fields[0]!.value, value: '补填验收' }] },
    { confirm: true, idempotencyKey: 'fill-no-historical-instance' }) as { requestId: string; saved: boolean };
  assert.equal(result.requestId, saved.requestId);
  assert.equal(result.saved, true);
  assert.equal(f.creates.length, 1);
});

test('draft list surfaces locally recorded request IDs when OA list visibility is unavailable', async t => {
  const f = await setup(t);
  await f.login();
  await f.prepare(secondInput, 'unapplied');
  const saved = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'visible-receipt' }) as DraftResult;
  f.controls.loseReceipt = true;
  await assert.rejects(f.call(operation, secondInput, { confirm: true, idempotencyKey: 'unknown-request-id' }), RecoveryError);
  const before = f.calls.length;
  const result = await f.call('oa.workflow.draft.list', {}) as { items: Record<string, unknown>[]; source: string };
  assert.equal(result.source, 'local-executions');
  assert.deepEqual(result.items, [{ requestId: saved.requestId }]);
  assert.equal(f.calls.length, before);
  const observed = await f.call('oa.workflow.draft.inspect', { requestId: saved.requestId }) as { draftAssessment: { continuation: string } };
  assert.equal(observed.draftAssessment.continuation, 'editable');
});

test('enabling detail rows preserves existing scalar-only create and fill execution identities', async t => {
  const f = await setup(t); await f.login();
  const create = await f.prepare(firstInput, 'scalar-before-details');
  const saved = await f.apply(firstInput, create.execution.executionId);
  const fill = { workflowId: first.workflowId, requestId: saved.requestId,
    fields: [{ fieldId: firstInput.fields[0]!.fieldId, expected: firstInput.fields[0]!.value, value: '后续主表验收' }] };
  const planned = await f.call('operations.prepare', { operation: 'oa.workflow.form.fill', ...fill },
    { idempotencyKey: 'scalar-fill-before-details' }) as DraftResult;
  const path = f.config.configPath!;
  const deployed = JSON.parse(await readFile(path, 'utf8'));
  deployed.connections.oa.workflowDrafts[0].detailFields = [{ subFormId: '913', fieldId: '914', componentKey: 'Text' }];
  await writeFile(path, JSON.stringify(deployed));
  const sameDraft = await f.apply(firstInput, create.execution.executionId);
  assert.equal(sameDraft.readback, 'cached');
  assert.equal(sameDraft.requestId, saved.requestId);
  assert.equal((await f.reconcile(firstInput, create.execution.executionId)).readback, 'live');
  const applied = await f.call('operations.apply', { executionId: planned.execution.executionId, ...fill }, { confirm: true }) as DraftResult;
  assert.equal(applied.requestId, saved.requestId);
  assert.equal(applied.readback, 'live');
  assert.equal(f.creates.length, 1);
});

test('a returned department option must identify exactly one matching formal entity even after a lost readback', async t => {
  const f = await setup(t, true, false, 'Department'); await f.login();
  const input = { ...firstInput, fields: [...firstInput.fields, { fieldId: extraFieldId, value: { optionIds: ['32'] } }] };
  const prepared = await f.call('operations.prepare', { operation, ...input }, { idempotencyKey: 'directory-result' }) as DraftResult;
  const saved = { executionId: prepared.execution.executionId, ...input };
  f.controls.choiceReadback = { optionId: '32', type: 'user' };
  await assert.rejects(f.call('operations.apply', saved, { confirm: true }), RecoveryError);
  for (const value of [[{ optionId: '32' }, { optionId: '32' }], { optionId: '0' }, { optionId: '9223372036854775808' }]) {
    f.controls.choiceReadback = value;
    await assert.rejects(f.call('operations.reconcile', saved), RecoveryError);
  }
  f.controls.choiceReadback = { optionId: '32', type: 'department' };
  assert.equal((await f.call('operations.reconcile', saved) as DraftResult).readback, 'live');
  assert.equal(f.creates.length, 1);
});

test('inspecting a selected candidate after a lost create receipt checks its owner, form and facts without completing or resending the execution', async t => {
  const f = await setup(t); await f.login();
  f.controls.otherFields = [{ id: extraFieldId, title: '合同附件', componentKey: 'FileComponent', subFormId: '-1', required: false, delete: false }];
  f.controls.loseReceipt = true;
  const key = 'lost-candidate';
  const attachment = { fieldId: extraFieldId, value: { fileIds: [uploadedFileId] } };
  const input = { ...firstInput, fields: [...firstInput.fields, attachment] };
  const plan = await f.call('operations.prepare', { operation, ...input }, { idempotencyKey: key }) as DraftResult;
  const recorded = { ...input, executionId: plan.execution.executionId };
  await assert.rejects(f.call('operations.apply', recorded, { confirm: true }), error =>
    error instanceof RecoveryError && Boolean(error.hint?.includes('draft inspect')));
  const requestId = '9007199254740993191';
  const expected = { ...input, formId: first.formId };
  const inspect = (facts: typeof expected) => f.call('oa.workflow.draft.inspect', { requestId, expected: facts }) as Promise<{
    candidateCheck: { status: string; executionLinked: false };
  }>;
  const hit = await inspect(expected);
  assert.deepEqual(hit.candidateCheck, { status: 'facts-match', executionLinked: false });
  assert.equal(JSON.stringify(hit).includes(firstInput.fields[0]!.value), false);
  assert.equal((await inspect({ ...expected, formId: second.formId })).candidateCheck.status, 'facts-differ');
  assert.equal((await inspect({ ...expected, fields: [{ ...expected.fields[0]!, value: '不同原值' }] })).candidateCheck.status, 'facts-differ');
  assert.equal((await inspect({ ...expected, fields: [{ ...attachment, value: { fileIds: [nextFileId] } }] })).candidateCheck.status, 'facts-differ');
  assert.equal((await inspect({ ...expected, fields: [{ fieldId: '3500', value: '未知字段' }] })).candidateCheck.status, 'unverified');
  await assert.rejects(inspect({ ...expected, fields: [...expected.fields, ...expected.fields] }), { code: 'OA_WORKFLOW_INPUT_INVALID' });
  f.controls.wrongOwner = true;
  assert.equal((await inspect(expected)).candidateCheck.status, 'unverified');
  const before = f.calls.length;
  await assert.rejects(f.call('operations.reconcile', recorded), RecoveryError);
  await assert.rejects(f.call('operations.apply', recorded, { confirm: true }), RecoveryError);
  assert.equal(f.calls.length, before);
  const status = await f.call('operations.status', { executionId: plan.execution.executionId }) as PublicExecutionSummary;
  assert.equal(status.objectId, null);
  assert.equal(f.creates.length, 1);
});

function mcpData<T>(response: CallToolResult): T {
  const envelope = response.structuredContent as { ok?: boolean; error?: { code?: string } | null; data?: unknown } | undefined;
  assert.equal(response.isError, false, envelope?.error?.code);
  assert.equal(response._meta?.['huaqing/exitCode'], 0);
  assert.ok(envelope?.ok);
  assert.equal(JSON.stringify(envelope).includes(bodyCanary), false);
  return envelope.data as T;
}

test('MCP searches, saves and reads back two configured non-expense drafts through the same tools', async t => {
  const f = await setup(t);
  await f.login();
  const search = 'huaqing_oa_workflow_search', create = 'huaqing_oa_workflow_draft_create', detail = 'huaqing_oa_workflow_detail';
  const tools = ['oa.workflow.search', 'oa.workflow.detail'];
  const reader = await createToolExecutor({ config: f.config, tools });
  const writer = await createToolExecutor({ config: f.config, tools: [...tools, operation], allowWrite: true });
  const cards = await writer.list();
  assert.deepEqual(new Set(cards.map(tool => tool.name)), new Set([search, create, detail]));
  assert.match(cards.find(tool => tool.name === create)?.description ?? '', /verifiedMainFieldIds/);
  const beforeDenial = f.calls.length;
  await assert.rejects(reader.call(create, { input: firstInput }), { code: ProtocolErrorCode.InvalidParams });
  await assert.rejects(createToolExecutor({ config: f.config, tools: [operation] }), { code: 'MCP_TOOL_SELECTION_INVALID' });
  const unconfirmed = await writer.call(create, { input: firstInput });
  assert.equal(unconfirmed._meta?.['huaqing/exitCode'], 10);
  assert.equal(f.calls.length, beforeDenial);

  for (const [index, fixture] of [firstInput, secondInput].entries()) {
    const plan = plans[index]!;
    const beforeSearch = f.calls.length;
    const found = mcpData<{ matchCount: number; resolvedForm: { workflowId: string; formId: string; fields: { fieldId: string }[] } | null }>(
      await reader.call(search, { input: { keyword: workflowNames[index]!, resolveForm: true } }));
    assert.equal(found.matchCount, 1);
    const resolved = found.resolvedForm;
    assert.ok(resolved);
    assert.equal(resolved.workflowId, plan.workflowId);
    assert.equal(resolved.formId, plan.formId);
    assert.deepEqual(resolved.fields.map(field => field.fieldId), [fixture.fields[0]!.fieldId]);
    assert.equal(f.calls.length - beforeSearch, 4);
    const input = { workflowId: resolved.workflowId,
      fields: [{ fieldId: resolved.fields[0]!.fieldId, value: fixture.fields[0]!.value }] };
    const args = { input, execution: { confirm: true, idempotencyKey: `mcp-draft-${index}` } };
    const beforeSave = f.calls.length;
    const saved = mcpData<DraftResult>(await writer.call(create, args));
    assert.equal(saved.draftSaved, true);
    assert.equal(saved.readback, 'live');
    assert.equal(saved.execution.status, 'succeeded');
    assert.deepEqual(saved.draftAssessment?.verifiedMainFieldIds, [input.fields[0]!.fieldId]);
    assert.ok(saved.requestId);
    assert.equal(saved.formUrl, `${webBaseUrl}/sp/workflow/flowpage/view/${saved.requestId}`);
    assert.equal(f.calls.length - beforeSave, 5);
    assert.equal(f.creates.length, index + 1);
    const beforeDetail = f.calls.length;
    const observed = mcpData<{ requestId: string; workflowId: string; status: { label: string };
      formData: { dataDetails: { fieldId: string; content: string }[] } }>(
      await reader.call(detail, { input: { requestId: saved.requestId } }));
    assert.equal(observed.requestId, saved.requestId);
    assert.equal(observed.workflowId, plan.workflowId);
    assert.equal(observed.status.label, '待提交');
    assert.deepEqual(observed.formData.dataDetails.map(({ fieldId, content }) => ({ fieldId, value: content })), input.fields);
    assert.equal(f.calls.length - beforeDetail, 2);
    const beforeReplay = f.calls.length;
    const cached = mcpData<DraftResult>(await writer.call(create, args));
    assert.equal(cached.readback, 'cached');
    assert.equal(cached.draftAssessment, null);
    assert.equal(cached.requestId, saved.requestId);
    assert.equal(cached.formUrl, saved.formUrl);
    assert.equal(cached.execution.executionId, saved.execution.executionId);
    assert.equal(f.calls.length, beforeReplay);
  }
});

test('draft creation rejects an inaccessible workflow, unknown field and live component drift before dispatch', async t => {
  const f = await setup(t);
  await f.login();
  await assert.rejects(f.prepare({ ...firstInput, workflowId: '999' }, 'not-creatable'), { code: 'OA_WORKFLOW_RESOLVE_NOT_FOUND' });
  assert.equal(f.creates.length, 0);
  await assert.rejects(f.prepare({ ...firstInput, fields: [{ ...firstInput.fields[0]!, fieldId: '999' }] }, 'outside-field-list'),
    { code: 'OA_WORKFLOW_DRAFT_FIELD_NOT_ALLOWED' });
  await assert.rejects(f.prepare({ ...secondInput, fields: [{ ...secondInput.fields[0]!, value: '2026-02-30' }] }, 'invalid-date'),
    { code: 'OA_WORKFLOW_DRAFT_INPUT_INVALID' });
  const prepared = await f.prepare(firstInput, 'changed-form');
  f.controls.drift = true;
  await assert.rejects(f.apply(firstInput, prepared.execution.executionId), { code: 'OA_WORKFLOW_DRAFT_FIELD_NOT_ALLOWED' });
  assert.equal(f.creates.length, 0);
});

test('out-of-scope expense IDs cannot preview, prepare or save an ordinary draft, even with an explicit draft policy', async t => {
  const f = await setup(t);
  const configPath = f.config.configPath!;
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const ids = ['1284207930540441601', '1271963721612369920'];
  config.connections.oa.workflowDrafts.push({ ...first, workflowId: ids[0] });
  await writeFile(configPath, JSON.stringify(config));
  await f.login();
  const before = f.calls.length;
  for (const workflowId of ids) {
    const input = { ...firstInput, workflowId };
    const key = 'excluded-' + workflowId;
    const rejected = { code: 'OA_WORKFLOW_OUT_OF_SCOPE' };
    await assert.rejects(f.call(operation, input, { dryRun: true }), rejected);
    await assert.rejects(f.prepare(input, key), rejected);
    await assert.rejects(f.call(operation, input, { confirm: true, idempotencyKey: key }), rejected);
  }
  assert.equal(f.calls.length, before);
  assert.equal(f.creates.length, 0);
});

test('out-of-scope existing drafts cannot be filled or submitted even with a first-submit policy', async t => {
  const f = await setup(t);
  const configPath = f.config.configPath!;
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const target = { workflowId: '1271963721612369920', requestId: '777' };
  config.connections.oa.workflowDrafts.push({ ...first, workflowId: target.workflowId, firstSubmitNodeId: startNode });
  await writeFile(configPath, JSON.stringify(config));
  await f.login();
  const before = f.calls.length;
  const fill = { ...target, fields: [{ ...firstInput.fields[0]!, expected: null }] };
  for (const [name, input] of [['oa.workflow.form.fill', fill], [firstSubmit, target]] as const) {
    const rejected = { code: 'OA_WORKFLOW_OUT_OF_SCOPE' };
    await assert.rejects(f.call(name, input, { dryRun: true }), rejected);
    await assert.rejects(f.call(name, input, { confirm: true, idempotencyKey: 'denied-' + name }), rejected);
  }
  assert.equal(f.calls.length, before);
});

test('a returned ID with wrong field readback is uncertain and reconciles only the same draft', async t => {
  const f = await setup(t);
  await f.login();
  const prepared = await f.prepare(firstInput, 'bad-readback');
  const id = prepared.execution.executionId;
  f.controls.wrongValue = true;
  await assert.rejects(f.apply(firstInput, id), (error: unknown) => {
    assert.ok(error instanceof RecoveryError);
    assert.equal(error.summary.objectId, '9007199254740993191');
    return true;
  });
  f.controls.wrongValue = false;
  f.controls.wrongOwner = true;
  await assert.rejects(f.reconcile(firstInput, id), RecoveryError);
  f.controls.wrongOwner = false;
  const observed = await f.reconcile(firstInput, id);
  assert.equal(observed.requestId, '9007199254740993191');
  assert.equal(observed.formUrl, `${webBaseUrl}/sp/workflow/flowpage/view/${observed.requestId}`);
  assert.equal(observed.readback, 'live');
  assert.equal(observed.execution.status, 'uncertain');
  assert.deepEqual(observed.draftAssessment?.verifiedMainFieldIds, firstInput.fields.map(field => field.fieldId));
  assert.equal(f.creates.length, 1);
});

test('a missing create receipt keeps the execution uncertain without guessing an ID or creating again', async t => {
  const f = await setup(t);
  await f.login();
  const prepared = await f.prepare(secondInput, 'lost-create');
  const id = prepared.execution.executionId;
  f.controls.loseReceipt = true;
  await assert.rejects(f.apply(secondInput, id), (error: unknown) => {
    assert.ok(error instanceof RecoveryError);
    assert.equal(error.summary.objectId, null);
    return true;
  });
  f.controls.loseReceipt = false;
  const before = f.calls.length;
  await assert.rejects(f.reconcile(secondInput, id), RecoveryError);
  await assert.rejects(f.apply(secondInput, id), RecoveryError);
  assert.equal(f.calls.length, before);
  assert.equal(f.creates.length, 1);
});

test('an automatic image cell omitted from the field catalogue requires direct metadata on the same active form', async t => {
  const f = await setup(t); await f.login();
  f.controls.readbackRows = [{ fieldId: extraFieldId, content: 'OA display image' }];
  const plan = await f.prepare(firstInput, 'automatic-display');
  await assert.rejects(f.apply(firstInput, plan.execution.executionId), RecoveryError);
  f.controls.formInfoExtra = [{ id: extraFieldId, formId: first.formId, name: '规格说明', fieldType: 'ImageComponent',
    nativeType: 'ImageComponent', required: false, delete: true }];
  const observed = await f.reconcile(firstInput, plan.execution.executionId);
  assert.equal(observed.draftSaved, true);
  assert.equal(f.creates.length, 1);
});

test('a first-time draft accepts an OA-generated serial only after it is traced to the same form', async t => {
  const f = await setup(t); await f.login();
  f.controls.readbackRows = [{ fieldId: extraFieldId, content: 'OA-001' }];
  const definition = { id: extraFieldId, formId: first.formId, name: '自动流水号', fieldType: 'SerialNumber',
    nativeType: 'VARCHAR', required: true, delete: false };
  f.controls.formInfoExtra = [{ ...definition, formId: second.formId }];
  const plan = await f.prepare(firstInput, 'generated-number');
  await assert.rejects(f.apply(firstInput, plan.execution.executionId), RecoveryError);
  f.controls.formInfoExtra = [definition];
  const saved = await f.reconcile(firstInput, plan.execution.executionId);
  assert.equal(saved.readback, 'live');
  assert.equal(saved.draftAssessment?.missingRequiredFieldIds, null);
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0]?.formData.dataDetails.length, 1);
});

test('explicit incomplete save reports its missing field and the same authorized request can be resumed', async t => {
  const f = await setup(t, true);
  await f.login();
  const writer = await createToolExecutor({ config: f.config, tools: [operation], allowWrite: true });
  const refused = await writer.call('huaqing_oa_workflow_draft_create', {
    input: firstInput, execution: { confirm: true, idempotencyKey: 'required-field-default' },
  });
  const failure = refused.structuredContent as { error: { code: string; hint?: string } };
  assert.equal(failure.error.code, 'OA_WORKFLOW_DRAFT_REQUIRED_FIELDS_MISSING');
  assert.equal(failure.error.hint, `Missing required field IDs: ${extraFieldId}.`);
  assert.equal(f.creates.length, 0);
  const input = { ...firstInput, allowIncomplete: true as const };
  const saved = await f.call(operation, input, { confirm: true, idempotencyKey: 'incomplete' }) as DraftResult;
  assert.deepEqual(saved.draftAssessment, { workflowId: first.workflowId, formId: first.formId,
    continuation: 'editable', missingRequiredFieldIds: [extraFieldId], verifiedMainFieldIds: [firstInput.fields[0]!.fieldId] });
  assert.equal(f.creates[0]!.isVerifyPer, 1);
  assert.equal(f.creates[0]!.formData.dataDetails.length, 1);
  const patch = { requestId: saved.requestId!, workflowId: first.workflowId,
    fields: [{ fieldId: extraFieldId, expected: null, value: '后来确认的用途' }] };
  const filled = await f.call('oa.workflow.form.fill', patch, { confirm: true, idempotencyKey: 'resume-incomplete' }) as
    { requestId: string; saved: boolean; draftAssessment: DraftResult['draftAssessment'] };
  assert.equal(filled.requestId, saved.requestId);
  assert.equal(filled.saved, true);
  assert.deepEqual(filled.draftAssessment, { workflowId: first.workflowId, formId: first.formId,
    continuation: 'editable', missingRequiredFieldIds: [], verifiedMainFieldIds: [extraFieldId] });
  assert.equal(f.creates.length, 1);
});

test('an incomplete save reports a missing required native control without constructing a value for it', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.unsupportedRequired = true;
  const input = { ...firstInput, allowIncomplete: true as const };
  await assert.rejects(f.prepare(firstInput, 'complete-with-unsupported-required'), {
    code: 'OA_WORKFLOW_DRAFT_REQUIRED_FIELD_UNSUPPORTED', hint: `Unsupported required field ID: ${extraFieldId}.`,
  });
  const saved = await f.call(operation, input, { confirm: true, idempotencyKey: 'incomplete-native' }) as DraftResult;
  assert.deepEqual(saved.draftAssessment?.missingRequiredFieldIds, [extraFieldId]);
  assert.deepEqual(f.creates[0]?.formData.dataDetails, [{ fieldId: firstInput.fields[0]!.fieldId, content: firstInput.fields[0]!.value }]);
});

test('an unconfigured procurement template can save an empty draft explicitly and accept its live multiline control', async t => {
  const f = await setup(t, true, false, 'TextArea');
  const configPath = f.config.configPath!;
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  delete config.connections.oa.workflowDrafts;
  await writeFile(configPath, JSON.stringify(config));
  f.controls.omitListedForm = true;
  const empty = { workflowId: second.workflowId, fields: [], allowIncomplete: true as const };
  await assert.rejects(f.call(operation, { workflowId: second.workflowId, fields: [] }, { dryRun: true }));
  assert.equal((await f.call(operation, empty, { dryRun: true }) as DraftResult).draftSaved, false);
  assert.equal(f.calls.length, 0);
  await f.login();
  const plan = await f.prepare(empty, 'empty-procurement');
  const saved = await f.apply(empty, plan.execution.executionId);
  assert.deepEqual(f.creates[0]?.formData.dataDetails, []);
  assert.equal(saved.formUrl, webBaseUrl + '/sp/workflow/flowpage/view/' + saved.requestId);
  assert.equal(saved.draftAssessment?.continuation, 'editable');
  assert.deepEqual(saved.draftAssessment?.verifiedMainFieldIds, []);
  assert.deepEqual(saved.draftAssessment?.missingRequiredFieldIds, [secondInput.fields[0]!.fieldId, extraFieldId].sort());
  assert.equal((await f.apply(empty, plan.execution.executionId)).readback, 'cached');
  assert.equal((await f.reconcile(empty, plan.execution.executionId)).requestId, saved.requestId);
  assert.equal(f.creates.length, 1);
  const description = '准备采购的设备\n' + '用途说明'.repeat(32);
  const populated = { ...secondInput, fields: [...secondInput.fields, { fieldId: extraFieldId, value: description }] };
  const result = await f.call(operation, populated, { confirm: true, idempotencyKey: 'procurement-with-description' }) as DraftResult;
  assert.equal(result.readback, 'live');
  assert.deepEqual(f.creates[1]?.formData.dataDetails.find(cell => cell.fieldId === extraFieldId),
    { fieldId: extraFieldId, content: description });
});

test('execution records made by the configured v2 creator stay cached or reconcile without dispatch after upgrade', async t => {
  const f = await setup(t);
  await f.login();
  const saved = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'old-success' }) as DraftResult;
  const pending = await f.prepare(firstInput, 'old-prepared');
  const contract = 'oa-workflow-draft-v2';
  const fields = [{ ...first.fields[0], dataKey: 'fixtureField', required: true, deleted: false, subFormId: '-1' }];
  const fingerprint = hashWriteInput({ contract, target: first, fields, operatorId: actor });
  const hash = hashWriteInput({ contract, input: { ...firstInput, materials: [] }, files: [], target: first, planFingerprint: fingerprint });
  const database = new Database(join(f.config.env!.HUAQING_STATE_HOME!, 'state.sqlite3'));
  try {
    database.prepare('UPDATE execution SET input_hash = ?, operation_version = ? WHERE id IN (?, ?)')
      .run(hash, fingerprint, saved.execution.executionId, pending.execution.executionId);
  } finally { database.close(); }
  const before = f.calls.length;
  assert.equal((await f.apply(firstInput, saved.execution.executionId)).readback, 'cached');
  await assert.rejects(f.apply(firstInput, pending.execution.executionId), { code: 'OA_WORKFLOW_DRAFT_PLAN_CHANGED' });
  assert.equal(f.calls.length, before);
  assert.equal((await f.reconcile(firstInput, saved.execution.executionId)).requestId, saved.requestId);
  assert.equal(f.creates.length, 1);
});

test('saved receipts for a formerly supported workflow stay readable, but its outstanding plans cannot dispatch', async t => {
  const f = await setup(t);
  await f.login();
  const saved = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'before-scope-change' }) as DraftResult;
  const prepared = await f.prepare(firstInput, 'before-scope-change-pending');
  const workflowId = '1284207930540441601';
  const input = { ...firstInput, workflowId };
  // Seed the two execution records as they would have been persisted before the scope change.
  const database = new Database(join(f.config.env!.HUAQING_STATE_HOME!, 'state.sqlite3'));
  try {
    for (const record of [saved.execution, prepared.execution]) {
      const hash = hashWriteInput({ contract: 'oa-workflow-draft-v3', input: { ...input, materials: [] },
        files: [], target: { workflowId }, planFingerprint: record.operationVersion });
      database.prepare('UPDATE execution SET input_hash = ? WHERE id = ?').run(hash, record.executionId);
    }
  } finally { database.close(); }
  const before = f.calls.length;
  const receipt = await f.apply(input, saved.execution.executionId);
  assert.equal(receipt.readback, 'cached');
  assert.equal(receipt.requestId, saved.requestId);
  await assert.rejects(f.apply(input, prepared.execution.executionId), { code: 'OA_WORKFLOW_OUT_OF_SCOPE' });
  assert.equal(f.calls.length, before);
});

test('save receipts distinguish editable, blocked and unverified drafts', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.canEdit = false;
  const blocked = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'blocked-draft' }) as DraftResult;
  assert.equal(blocked.draftSaved, true);
  assert.equal(blocked.draftAssessment?.continuation, 'blocked');
  f.controls.canEdit = true;
  f.controls.logs = undefined;
  const unverified = await f.call(operation, secondInput, { confirm: true, idempotencyKey: 'unknown-draft' }) as DraftResult;
  assert.equal(unverified.draftSaved, true);
  assert.equal(unverified.draftAssessment?.continuation, 'unverified');
  const cached = await f.call(operation, secondInput, { confirm: true, idempotencyKey: 'unknown-draft' }) as DraftResult;
  assert.equal(cached.readback, 'cached');
  assert.equal(cached.draftAssessment, null);
});

test('a draft label with the supplier approval-state code cannot confirm a draft', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.flowStatus.code = 1;
  await assert.rejects(f.call(operation, firstInput, { confirm: true, idempotencyKey: 'contradictory-state' }), RecoveryError);
  assert.equal(f.creates.length, 1);
});

test('seal and purchase drafts keep OA defaults and physical detail rows from create through sparse fill and independent detail', async t => {
  const f = await setup(t, true);
  await f.login();
  f.controls.otherFields = [
    { id: '811', componentKey: 'Employee', subFormId: '-1', required: false, delete: false },
    { id: '812', componentKey: 'Text', subFormId: '880', required: false, delete: false },
  ];
  const autoRows = [{ fieldId: '811', dataOptions: [{ optionId: actor }] },
    { fieldId: '812', formField: { id: '812', subForm: { id: '880' } }, rowId: '883', dataIndex: 1, content: 'OA line' }];
  f.controls.readbackRows = structuredClone(autoRows);
  for (const [index, input] of [firstInput, secondInput].entries()) {
    const started = performance.now(), before = f.calls.length;
    const matched = await f.call('oa.workflow.search', { keyword: workflowNames[index], resolveForm: true }) as
      { matchCount: number; resolvedForm: { formId: string; workflowId: string } };
    assert.equal(matched.matchCount, 1);
    assert.equal(matched.resolvedForm.formId, plans[index]!.formId);
    assert.equal(matched.resolvedForm.workflowId, input.workflowId);
    const saved = await f.call(operation, { ...input, workflowId: matched.resolvedForm.workflowId, allowIncomplete: true }, { confirm: true, idempotencyKey: 'default-create-' + index }) as DraftResult;
    assert.deepEqual(saved.draftAssessment?.missingRequiredFieldIds, [extraFieldId]);
    assert.equal(f.creates[index]!.formData.dataDetails.length, 1);
    const update = { workflowId: input.workflowId, requestId: saved.requestId!, fields: [{ fieldId: extraFieldId, expected: null, value: '已核实用途' }] };
    const filled = await f.call('oa.workflow.form.fill', update, { confirm: true, idempotencyKey: 'default-fill-' + index }) as
      { readback: string; formUrl: string; draftAssessment: DraftResult['draftAssessment'] };
    assert.equal(filled.readback, 'live');
    assert.equal(filled.formUrl, saved.formUrl);
    assert.deepEqual(filled.draftAssessment?.missingRequiredFieldIds, []);
    const read = await f.call('oa.workflow.request.get', { requestId: saved.requestId }) as {
      requestId: string; formData: { dataDetails: { fieldId: string; content?: string; rowId?: string }[] } };
    assert.equal(read.requestId, saved.requestId);
    const http = f.calls.slice(before);
    assert.equal(http.filter(p => p.endsWith('/doCreateRequest')).length, 1);
    assert.equal(http.filter(p => p.endsWith('/saveFormData')).length, 1);
    assert.equal(http.filter(p => p.endsWith('/submitRequest')).length, 0);
    t.diagnostic(JSON.stringify({ fixture: workflowNames[index], requestId: read.requestId, oaRequests: http.length,
      elapsedMs: Math.round(performance.now() - started), creates: 1, fills: 1, sameObjectReadback: true }));
    assert.deepEqual(read.formData.dataDetails.map(row => [row.fieldId, row.content ?? null, row.rowId ?? null]), [
      [input.fields[0]!.fieldId, input.fields[0]!.value, null], [extraFieldId, '已核实用途', null], ['811', null, null], ['812', 'OA line', '883'],
    ]);
  }
  assert.equal(f.creates.length, 2);
  assert.equal(f.calls.filter(path => path.endsWith('/saveFormData')).length, 2);
});

test('readback derives missing fields from OA defaults and detects a replaced physical row after fill', async t => {
  const f = await setup(t, true);
  await f.login();
  f.controls.readbackRows = [{ fieldId: extraFieldId, content: 'OA supplied' }];
  const saved = await f.call(operation, { ...firstInput, allowIncomplete: true }, { confirm: true, idempotencyKey: 'default-required' }) as DraftResult;
  assert.deepEqual(saved.draftAssessment?.missingRequiredFieldIds, []);
  f.controls.otherFields = [{ id: '812', componentKey: 'Text', subFormId: '880', required: false, delete: false }];
  f.controls.readbackRows = [{ fieldId: '812', subFormId: '880', dataIndex: 1, rowId: '883', content: 'OA line' }];
  f.controls.changePhysicalRow = true;
  const update = { workflowId: first.workflowId, requestId: saved.requestId, fields: [{ fieldId: extraFieldId, expected: null, value: '申请用途' }] };
  const dispatch = () => f.call('oa.workflow.form.fill', update, { confirm: true, idempotencyKey: 'physical-row-lost' });
  await assert.rejects(dispatch(), RecoveryError);
  await assert.rejects(dispatch(), RecoveryError);
  assert.equal(f.calls.filter(p => p.endsWith('/saveFormData')).length, 1);
});

test('conflicting physical row identifiers cannot confirm creation or authorize a sparse fill', async t => {
  const f = await setup(t);
  await f.login();
  const good = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'before-rows' }) as DraftResult;
  f.controls.otherFields = [{ id: '812', componentKey: 'Text', subFormId: '880', required: false, delete: false }];
  f.controls.readbackRows = [1,2].map(index => ({ fieldId: '812', subFormId: '880', dataIndex: index, rowId: '883', content: 'same physical row' }));
  await assert.rejects(f.call(operation, secondInput, { confirm: true, idempotencyKey: 'ambiguous-rows' }), RecoveryError);
  const patch = { requestId: good.requestId, workflowId: first.workflowId, fields: [{ fieldId: first.fields[0]!.fieldId, expected: firstInput.fields[0]!.value, value: '更正内容' }] };
  await assert.rejects(f.call('oa.workflow.form.fill', patch, { confirm: true, idempotencyKey: 'invalid-row-binding' }), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  assert.equal(f.calls.filter(p => p.endsWith('/saveFormData')).length, 0);
});

type SubmitResult = { requestId: string; readback: string; submissionObserved: boolean; execution: PublicExecutionSummary; receipt: { state: string; formUrl: string } };
test('two configured start-node templates continue the same incomplete draft, validate node fields, and submit once with a verified receipt', async t => {
  const f = await setup(t, true, true);
  await f.login();
  for (const [index, fixture] of [firstInput, secondInput].entries()) {
    const initial = await f.call(operation, { ...fixture, allowIncomplete: true }, { confirm: true, idempotencyKey: 'start-draft-' + index }) as DraftResult;
    const input = { workflowId: fixture.workflowId, requestId: initial.requestId };
    const write = { confirm: true, idempotencyKey: 'node-submit-' + index };
    await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_REQUIRED_FIELDS' });
    await f.call('oa.workflow.form.fill', { ...input, fields: [{ fieldId: extraFieldId, expected: null, value: '已核实' }] },
      { confirm: true, idempotencyKey: 'node-fill-' + index });
    const prepared = await f.call('operations.prepare', { ...input, operation: firstSubmit }, { idempotencyKey: write.idempotencyKey }) as SubmitResult;
    assert.equal(prepared.execution.status, 'prepared');
    await assert.rejects(f.call('operations.apply', { ...input, executionId: prepared.execution.executionId }), { code: 'CONFIRMATION_REQUIRED' });
    const result = await f.call('operations.apply', { ...input, executionId: prepared.execution.executionId }, write) as SubmitResult;
    assert.equal(result.submissionObserved, true);
    assert.equal(result.requestId, initial.requestId);
    assert.equal(result.receipt.state, 'submitted');
    assert.equal(result.receipt.formUrl, initial.formUrl);
    assert.equal(result.readback, 'live');
    assert.equal((await f.call(firstSubmit, input, write) as SubmitResult).readback, 'cached');
    await assert.rejects(f.call(firstSubmit, input, { ...write, idempotencyKey: 'attempt-again-' + index }), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_TARGET_INVALID' });
    assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, index + 1);
  }
});

test('first submission requires opt-in and current node permission, definite required-field validation and routing', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const draft = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'gate-draft' }) as DraftResult;
  const input = { workflowId: first.workflowId, requestId: draft.requestId };
  const write = { confirm: true, idempotencyKey: 'gate-submit' };
  await assert.rejects(f.call(firstSubmit, input, {}), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(f.call(firstSubmit, input, { confirm: true }), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
  await assert.rejects(f.call(firstSubmit, { ...input, requestId: first.bindingRequestId }, write), { code: 'OA_WORKFLOW_REFERENCE_TARGET' });
  f.controls.approveNode = false;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_NODE_PERMISSION' });
  f.controls.approveNode = true;
  f.controls.includeMustField = false;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_REQUIRED_FIELDS' });
  f.controls.includeMustField = true;
  f.controls.conflictingRequiredEnvelope = true;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_PROTOCOL_ERROR' });
  f.controls.conflictingRequiredEnvelope = false;
  f.controls.chooseRoute = true;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_ROUTING_REQUIRED' });
  f.controls.chooseRoute = false;
  f.controls.canFlowNext = false;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_ROUTING_REQUIRED' });
  f.controls.canFlowNext = true;
  f.controls.routeConfirm = true;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_ROUTING_REQUIRED' });
  f.controls.routeConfirm = false;
  f.controls.wrongStart = true;
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_TARGET_INVALID' });
  f.controls.wrongStart = false;
  f.controls.logs = [{ logType: 'WITHDRAW', nodeId: startNode, userId: actor }];
  await assert.rejects(f.call(firstSubmit, input, write), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_TARGET_INVALID' });
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 0);
});

test('legacy allowlists keep existing draft-save permission without enabling formal submission', async t => {
  const f = await setup(t);
  await f.login();
  const draft = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'draft-only' }) as DraftResult;
  await assert.rejects(f.call(firstSubmit, { workflowId: first.workflowId, requestId: draft.requestId }, { confirm: true, idempotencyKey: 'disabled' }),
    { code: 'OA_WORKFLOW_DRAFT_SUBMIT_NOT_ALLOWED' });
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 0);
});

test('lost first submission response remains single dispatch across concurrent keys, retry and read-only reconciliation', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const draft = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'lost-draft' }) as DraftResult;
  const input = { workflowId: first.workflowId, requestId: draft.requestId };
  const a = await f.call('operations.prepare', { ...input, operation: firstSubmit }, { idempotencyKey: 'lost-a' }) as SubmitResult;
  const b = await f.call('operations.prepare', { ...input, operation: firstSubmit }, { idempotencyKey: 'lost-b' }) as SubmitResult;
  let enter!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.controls.heldSubmit = async () => { enter(); await held; };
  f.controls.lostSubmit = true;
  const apply = (executionId: string) => f.call('operations.apply', { ...input, executionId }, { confirm: true });
  const change = { ...input, fields: [{ fieldId: first.fields[0]!.fieldId, expected: firstInput.fields[0]!.value, value: '修订用途' }] };
  const fill = await f.call('operations.prepare', { ...change, operation: 'oa.workflow.form.fill' }, { idempotencyKey: 'contending-fill' }) as DraftResult;
  const firstFailed = assert.rejects(apply(a.execution.executionId), RecoveryError);
  await inside;
  try {
    await assert.rejects(apply(b.execution.executionId), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
    await assert.rejects(f.call('operations.apply', { ...change, executionId: fill.execution.executionId }, { confirm: true }),
      { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
    assert.equal(f.calls.filter(path => path.endsWith('/saveFormData')).length, 0);
  }
  finally { release(); }
  await firstFailed;
  await assert.rejects(apply(a.execution.executionId), RecoveryError);
  f.controls.wrongSubmitLog = true;
  const observe = () => f.call('operations.reconcile', { ...input, executionId: a.execution.executionId }) as Promise<SubmitResult>;
  await assert.rejects(observe(), RecoveryError);
  f.controls.wrongSubmitLog = false;
  f.controls.wrongLogRequest = true;
  await assert.rejects(observe(), RecoveryError);
  f.controls.wrongLogRequest = false;
  f.controls.wrongLogWorkflow = true;
  await assert.rejects(observe(), RecoveryError);
  f.controls.wrongLogWorkflow = false;
  const observed = await observe();
  assert.equal(observed.readback, 'live');
  assert.equal(observed.receipt.state, 'submitted');
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 1);
});

test('MCP requires an explicitly enabled submit tool and a separate write confirmation for the saved draft', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const saved = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'mcp-start-create' }) as DraftResult;
  const input = { workflowId: first.workflowId, requestId: saved.requestId };
  const args = { input, execution: { confirm: true, idempotencyKey: 'mcp-start-submit' } };
  const tool = 'huaqing_oa_workflow_draft_submit';
  const reader = await createToolExecutor({ config: f.config, tools: ['oa.workflow.draft.inspect'] });
  await assert.rejects(reader.call(tool, args), { code: ProtocolErrorCode.InvalidParams });
  await assert.rejects(createToolExecutor({ config: f.config, tools: [firstSubmit] }), { code: 'MCP_TOOL_SELECTION_INVALID' });
  const writer = await createToolExecutor({ config: f.config, tools: [firstSubmit], allowWrite: true });
  const before = f.calls.length;
  assert.equal((await writer.call(tool, { input }))._meta?.['huaqing/exitCode'], 10);
  assert.equal(f.calls.length, before);
  assert.equal(mcpData<SubmitResult>(await writer.call(tool, args)).receipt.state, 'submitted');
  assert.equal(mcpData<SubmitResult>(await writer.call(tool, args)).readback, 'cached');
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 1);
});

test('an updated row cancels the prepared first submission before dispatch and a different acknowledgement stays uncertain', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const saved = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'revision-draft' }) as DraftResult;
  const input = { workflowId: first.workflowId, requestId: saved.requestId };
  const prepare = (idempotencyKey: string) => f.call('operations.prepare', { ...input, operation: firstSubmit }, { idempotencyKey }) as Promise<SubmitResult>;
  const apply = (executionId: string) => f.call('operations.apply', { ...input, executionId }, { confirm: true }) as Promise<SubmitResult>;
  const a = await prepare('revision-a');
  f.controls.wrongValue = true;
  await assert.rejects(apply(a.execution.executionId), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_PLAN_CHANGED' });
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 0);
  f.controls.wrongAck = true;
  const b = await prepare('revision-b');
  await assert.rejects(apply(b.execution.executionId), RecoveryError);
  await assert.rejects(apply(b.execution.executionId), RecoveryError);
  assert.equal(f.calls.filter(path => path.endsWith('/submitRequest')).length, 1);
});

test('approved numeric controls retain exact decimal values across creation, missing fields, continuation and OA scale normalization', async t => {
  const f = await setup(t, true, false, 'NumberComponent');
  await f.login();
  const fields = (value: string) => [...firstInput.fields, { fieldId: extraFieldId, value }];
  for (const invalid of ['1e3', '01', '1,100.10', 'NaN', '1.']) {
    await assert.rejects(f.prepare({ ...firstInput, fields: fields(invalid) }, 'invalid-number'), { code: 'OA_WORKFLOW_DRAFT_INPUT_INVALID' });
  }
  const number = '9007199254740993192.020100';
  f.controls.normalizedNumber = '9007199254740993192.0201';
  const saved = await f.call(operation, { ...firstInput, fields: fields(number) }, { confirm: true, idempotencyKey: 'large-number' }) as DraftResult;
  assert.equal(saved.draftSaved, true);
  assert.equal(f.creates[0]!.formData.dataDetails.find(row => row.fieldId === extraFieldId)?.content, number);
  const target = { workflowId: first.workflowId, requestId: saved.requestId };
  const update = (expected: string, value: string) => ({ ...target, fields: [{ fieldId: extraFieldId, expected, value }] });
  const prepare = (change: ReturnType<typeof update>) => f.call('operations.prepare', { ...change, operation: 'oa.workflow.form.fill' }) as Promise<DraftResult>;
  await assert.rejects(prepare(update('9007199254740993192.0202', '4')), { code: 'OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH' });
  await assert.rejects(prepare(update('9007199254740993192.02010', number)), { code: 'OA_WORKFLOW_FORM_FILL_INPUT_INVALID' });
  await assert.rejects(prepare(update(number, '1e3')), { code: 'OA_WORKFLOW_FORM_FILL_INPUT_INVALID' });
  const patch = update(number, '-0.062500');
  const plan = await prepare(patch);
  f.controls.normalizedNumber = null;
  const changed = await f.call('operations.apply', { ...patch, executionId: plan.execution.executionId }, { confirm: true }) as { saved: boolean };
  assert.equal(changed.saved, true);
  const partial = await f.call(operation, { ...secondInput, allowIncomplete: true }, { confirm: true, idempotencyKey: 'missing-number' }) as DraftResult;
  assert.deepEqual(partial.draftAssessment?.missingRequiredFieldIds, [extraFieldId]);
  const supplied = await f.call('oa.workflow.form.fill', { workflowId: second.workflowId, requestId: partial.requestId,
    fields: [{ fieldId: extraFieldId, expected: null, value: '0.00' }] }, { confirm: true, idempotencyKey: 'zero-count' }) as DraftResult;
  assert.deepEqual(supplied.draftAssessment?.missingRequiredFieldIds, []);
  f.controls.normalizedNumber = '9007199254740993192.0202';
  await assert.rejects(f.call(operation, { ...firstInput, fields: fields(number) }, { confirm: true, idempotencyKey: 'rounded-number' }), RecoveryError);
});

test('a bound Money field saves exact decimal text and continues with a confirmed zero budget', async t => {
  const f = await setup(t, true, false, 'Money');
  await f.login();
  const amount = '1.100';
  const input = { ...firstInput, fields: [...firstInput.fields, { fieldId: extraFieldId, value: amount }] };
  f.controls.normalizedNumber = '1.1';
  const draft = await f.call(operation, input, { confirm: true, idempotencyKey: 'budget' }) as DraftResult;
  assert.equal(draft.draftSaved, true);
  assert.deepEqual(f.creates[0]!.formData.dataDetails.find(row => row.fieldId === extraFieldId), { fieldId: extraFieldId, content: amount });
  const target = { workflowId: first.workflowId, requestId: draft.requestId };
  const context = await f.call('oa.workflow.form.context', target) as { fields: { fieldId: string; value: unknown }[] };
  assert.equal(context.fields.find(field => field.fieldId === extraFieldId)?.value, '1.1');
  const fill = 'oa.workflow.form.fill';
  const change = (value: unknown) => ({ ...target, fields: [{ fieldId: extraFieldId, expected: amount, value }] });
  for (const value of [1.25, '1e3', '+1', '1,200.00', 'NaN', { amount: '1.00', currency: 'USD' }]) {
    await assert.rejects(f.call('operations.prepare', { ...change(value), operation: fill }));
  }
  assert.equal(f.calls.filter(path => path.endsWith('/saveFormData')).length, 0);
  f.controls.normalizedNumber = null;
  const zero = await f.call(fill, change('0.00'), { confirm: true, idempotencyKey: 'zero-budget' }) as { saved: boolean };
  assert.equal(zero.saved, true);
  const inspect = (value: string) => f.call('oa.workflow.draft.inspect', { requestId: draft.requestId,
    expected: { workflowId: first.workflowId, formId: first.formId, fields: [{ fieldId: extraFieldId, value }] } }) as
    Promise<{ candidateCheck: { status: string } }>;
  f.controls.normalizedNumber = '0';
  assert.equal((await inspect('0.00')).candidateCheck.status, 'facts-match');
  f.controls.normalizedNumber = '9007199254740993.01';
  assert.equal((await inspect('9007199254740993.02')).candidateCheck.status, 'facts-differ');
  f.controls.normalizedNumber = '1.101';
  await assert.rejects(f.call(operation, input, { confirm: true, idempotencyKey: 'changed-budget' }), RecoveryError);
});

test('an explicit currency on a Money row cannot be edited or verified using an amount alone', async t => {
  const f = await setup(t, true, false, 'Money'); await f.login();
  const draft = await f.call(operation, { ...firstInput, allowIncomplete: true }, { confirm: true, idempotencyKey: 'currency' }) as DraftResult;
  const target = { workflowId: first.workflowId, requestId: draft.requestId };
  f.controls.readbackRows = [{ fieldId: extraFieldId, content: '8.00', extendParams: { moneyType: 'USD' } }];
  const context = await f.call('oa.workflow.form.context', target) as { fields: { fieldId: string; cliInput: string; value: unknown }[] };
  const currencyField = context.fields.find(field => field.fieldId === extraFieldId);
  assert.equal(currencyField?.cliInput, 'blocked');
  assert.equal(currencyField?.value, null);
  await assert.rejects(f.call('operations.prepare', { ...target, operation: 'oa.workflow.form.fill',
    fields: [{ fieldId: extraFieldId, expected: '8.00', value: '2.00' }] }), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  assert.equal(f.calls.filter(path => path.endsWith('/saveFormData')).length, 0);
  const inspected = await f.call('oa.workflow.draft.inspect', { requestId: draft.requestId,
    expected: { workflowId: first.workflowId, formId: first.formId, fields: [{ fieldId: extraFieldId, value: '8.00' }] } }) as
    { candidateCheck: { status: string } };
  assert.equal(inspected.candidateCheck.status, 'unverified');
  const outsideField = '733109';
  f.controls.otherFields = [{ id: outsideField, componentKey: 'Money', subFormId: '-1', delete: false, required: false }];
  f.controls.readbackRows = [{ fieldId: outsideField, content: '8.00' }];
  const outside = await f.call('oa.workflow.draft.inspect', { requestId: draft.requestId,
    expected: { workflowId: first.workflowId, formId: first.formId, fields: [{ fieldId: outsideField, value: '8.00' }] } }) as
    { candidateCheck: { status: string } };
  assert.equal(outside.candidateCheck.status, 'unverified');
});

test('a compound Money field in live metadata or the reference prevents creating an amount-only draft', async t => {
  const f = await setup(t, true, false, 'Money'); await f.login();
  const input = { ...firstInput, fields: [...firstInput.fields, { fieldId: extraFieldId, value: '0.00' }] };
  const saved = await f.call(operation, input, { confirm: true, idempotencyKey: 'plain' }) as DraftResult;
  for (const evidence of ['reference', 'options', 'native', 'compound']) {
    f.controls.moneyNativeType = evidence === 'native' ? 'DifferentFieldType' : 'Money';
    f.controls.compoundMoney = evidence === 'compound';
    f.controls.referenceRows = evidence === 'reference' ? [{ fieldId: extraFieldId, content: '2.00', extendParams: { moneyType: 'USD' } }] :
      evidence === 'options' ? [{ fieldId: extraFieldId, dataOptions: [{ optionId: '19' }] }] : [];
    await assert.rejects(f.prepare(input, 'money-' + evidence), { code: 'OA_WORKFLOW_DRAFT_METADATA_INVALID' });
    const context = await f.call('oa.workflow.form.context', { workflowId: first.workflowId }) as
      { fields: { fieldId: string; cliInput: string; value: unknown }[] };
    assert.equal(context.fields.find(field => field.fieldId === extraFieldId)?.cliInput, 'blocked');
    const candidate = await f.call('oa.workflow.draft.inspect', { requestId: saved.requestId, expected: { ...input, formId: first.formId } }) as
      { candidateCheck: { status: string } };
    assert.equal(candidate.candidateCheck.status, 'unverified');
  }
  assert.equal(f.creates.length, 1);
});

test('enabling first submission on an existing deployment preserves prepared draft create and fill plans', async t => {
  const f = await setup(t, true);
  await f.login();
  const input = { ...firstInput, allowIncomplete: true as const };
  const saved = await f.call(operation, input, { confirm: true, idempotencyKey: 'before-enable' }) as DraftResult;
  const create = await f.prepare(input, 'pending-before-enable');
  const patch = { workflowId: first.workflowId, requestId: saved.requestId, fields: [{ fieldId: extraFieldId, expected: null, value: '用途' }] };
  const fill = await f.call('operations.prepare', { ...patch, operation: 'oa.workflow.form.fill' }) as DraftResult;
  const path = f.config.configPath!;
  const deployment = JSON.parse(await readFile(path, 'utf8')) as { connections: { oa: { workflowDrafts: { firstSubmitNodeId?: string }[] } } };
  deployment.connections.oa.workflowDrafts[0]!.firstSubmitNodeId = startNode;
  await writeFile(path, JSON.stringify(deployment));
  assert.equal((await f.call(operation, input, { confirm: true, idempotencyKey: 'before-enable' }) as DraftResult).readback, 'cached');
  assert.equal((await f.apply(input, create.execution.executionId)).draftSaved, true);
  assert.equal((await f.call('operations.apply', { ...patch, executionId: fill.execution.executionId }, { confirm: true }) as { saved: boolean }).saved, true);
});

test('generic first submission reserves both identifiers of specialized templates even without any specialized configuration', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const path = f.config.configPath!;
  const deployment = JSON.parse(await readFile(path, 'utf8'));
  const config = deployment.connections.oa;
  const input = { workflowId: first.workflowId, requestId: '9007199254740993191' };
  const before = f.calls.length;
  for (const [workflowId, formId] of [
    ['1302769933046546435', first.formId], ['1279393955010846720', first.formId], [first.workflowId, '1253299138274254854'],
    ['1290510326722355255', first.formId], [first.workflowId, '1253331513746121491'],
    ['1252645225185501195', first.formId], [first.workflowId, '1252645220705984513'],
    ['1253310704453410893', first.formId], [first.workflowId, '1253310704453410816'],
  ] as const) {
    config.workflowDrafts[0] = { ...first, workflowId, formId, firstSubmitNodeId: startNode };
    await writeFile(path, JSON.stringify(deployment));
    await assert.rejects(f.call(firstSubmit, { ...input, workflowId }, { confirm: true, idempotencyKey: 'reserved' }),
      { code: 'OA_WORKFLOW_DRAFT_SUBMIT_NOT_ALLOWED' });
  }
  assert.equal(f.calls.length, before);
});

test('a newly reserved template cannot dispatch an old prepared submit and its earlier submitted execution stays observable', async t => {
  const f = await setup(t, false, true);
  await f.login();
  const create = (idempotencyKey: string) => f.call(operation, firstInput, { confirm: true, idempotencyKey }) as Promise<DraftResult>;
  const savedA = await create('old-a'), savedB = await create('old-b');
  const a = { workflowId: first.workflowId, requestId: savedA.requestId }, b = { ...a, requestId: savedB.requestId };
  const prepared = await f.call('operations.prepare', { ...a, operation: firstSubmit }, { idempotencyKey: 'reserved-prepared' }) as SubmitResult;
  const submitted = await f.call(firstSubmit, b, { confirm: true, idempotencyKey: 'reserved-completed' }) as SubmitResult;
  const path = f.config.configPath!;
  const deployment = JSON.parse(await readFile(path, 'utf8'));
  deployment.connections.oa.travelApplication = { workflowId: second.workflowId, formId: first.formId, bindingRequestId: second.bindingRequestId };
  await writeFile(path, JSON.stringify(deployment));
  await assert.rejects(f.call('operations.apply', { ...a, executionId: prepared.execution.executionId }, { confirm: true }),
    { code: 'OA_WORKFLOW_DRAFT_SUBMIT_NOT_ALLOWED' });
  assert.equal((await f.call('operations.status', { executionId: submitted.execution.executionId }) as PublicExecutionSummary).status, 'succeeded');
  const observed = await f.call('operations.reconcile', { ...b, executionId: submitted.execution.executionId }) as SubmitResult;
  assert.equal(observed.readback, 'live');
  assert.equal(observed.receipt.state, 'submitted');
  assert.equal(f.calls.filter(route => route.endsWith('/submitRequest')).length, 1);
});


test('form context returns labelled create inputs through MCP without implying default values or field permissions', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.otherFields.push({ id: '88401', componentKey: 'Money', required: true, delete: false,
    subFormId: '88400', title: '预算', subFormTitle: '明细' });
  const mcp = await createToolExecutor({ config: f.config, tools: ['oa.workflow.form.context'] });
  const before = f.calls.length;
  const result = mcpData<{ workflowId: string; formId: string; mode: string; fields: Record<string, unknown>[] }>(
    await mcp.call('huaqing_oa_workflow_form_context', { input: { workflowId: first.workflowId } }));
  assert.equal(result.workflowId, first.workflowId);
  assert.equal(result.formId, first.formId);
  assert.equal(result.mode, 'create');
  assert.deepEqual(result.fields.map(field => [field.name, field.sectionName, field.cliInput, field.valueSource, field.value]),
    [['填单名称', null, 'supported', 'unknown', null], ['预算', '明细', 'unsupported', 'withheld', null]]);
  assert.equal(f.calls.length - before, 4);
  assert.ok(f.calls.slice(before).every(path => !path.endsWith('/getWorkflowRequest')));
});

test('MCP resolves one text match into the same editable context with a single identity and scope scan', async t => {
  const f = await setup(t);
  await f.login();
  const mcp = await createToolExecutor({ config: f.config, tools: ['oa.workflow.search', 'oa.workflow.form.context'] });
  const context = 'huaqing_oa_workflow_form_context';
  const search = 'huaqing_oa_workflow_search';
  const keyword = '采购';
  async function measure(steps: [string, Record<string, unknown>][]) {
    const start = performance.now(), before = f.calls.length;
    let bytes = 0;
    let last: Record<string, unknown> = {};
    for (const [tool, input] of steps) {
      const response = await mcp.call(tool, { input });
      last = mcpData(response);
      bytes += Buffer.byteLength(JSON.stringify(response));
    }
    return { last, stats: { toolCalls: steps.length, oaReads: f.calls.length - before, bytes, elapsedMs: +(performance.now() - start).toFixed(2) } };
  }
  const separate = () => measure([[search, { keyword }], [context, { workflowId: second.workflowId }]]);
  const combined = () => measure([[context, { keyword }]]);
  await separate();
  await combined();
  for (const baselineFirst of [true, false, true]) {
    const first = await (baselineFirst ? separate() : combined());
    const secondRun = await (baselineFirst ? combined() : separate());
    const [baseline, fast] = baselineFirst ? [first, secondRun] : [secondRun, first];
    assert.deepEqual(fast.last, { ...baseline.last, workflowName: workflowNames[1] });
    assert.equal(fast.stats.oaReads, 4);
    assert.equal(baseline.stats.oaReads, 7);
    assert.ok(fast.stats.bytes < baseline.stats.bytes);
    t.diagnostic(JSON.stringify({ baseline: baseline.stats, combined: fast.stats }));
  }
  const byName = await measure([[context, { workflowName: workflowNames[1] }]]);
  assert.equal(byName.last.workflowId, second.workflowId);
  assert.equal(byName.stats.oaReads, 4);
});

test('context returns bounded visible candidates or no matches without reading fields or writing', async t => {
  const f = await setup(t);
  await f.login();
  const name = workflowNames[0]!;
  f.controls.otherCreatable = [
    { id: '777', workflowName: name, formId: '222' },
    { id: '778', workflowName: name, formId: '223', curAccountCreateAble: false },
  ];
  const load = (input: Record<string, unknown>) => f.call('oa.workflow.form.context', input);
  const start = f.calls.length;
  for (const selector of [{ workflowName: name }, { keyword: '用印' }]) {
    assert.deepEqual(await load({ ...selector, limit: 1 }), { mode: 'select', matchCount: 2, truncated: true,
      items: [{ workflowId: '777', workflowName: name, formId: '222' }] });
  }
  assert.deepEqual(await load({ workflowName: '用印' }), { mode: 'select', matchCount: 0, truncated: false, items: [] });
  f.controls.otherCreatable.push({ id: first.workflowId, workflowName: '冲突名称' });
  await assert.rejects(load({ workflowName: name }), { code: 'OA_WORKFLOW_RESOLVE_AMBIGUOUS' });
  assert.ok(f.calls.slice(start).every(path => path.endsWith('/queryEmployee') || path.endsWith('/getCreateWorkflowList')));
  const beforeInvalid = f.calls.length;
  for (const input of [{ workflowName: name, keyword: name }, { keyword: name, requestId: '123' }, { keyword: name, limit: 0 }]) {
    await assert.rejects(load(input), { code: 'INVALID_INPUT' });
  }
  assert.equal(f.calls.length, beforeInvalid);
});

test('context verifies a missing list form ID live, rejects stale bindings before requesting fields', async t => {
  const f = await setup(t);
  await f.login();
  f.controls.omitListedForm = true;
  const load = () => f.call('oa.workflow.form.context', { workflowId: first.workflowId });
  const good = await load() as { formId: string };
  assert.equal(good.formId, first.formId);
  assert.ok(f.calls.some(path => path.endsWith('/getFormInfo')));
  f.controls.wrongLinkedForm = true;
  const before = f.calls.length;
  await assert.rejects(load(), { code: 'OA_WORKFLOW_FORM_CONTEXT_CONFLICT' });
  assert.equal(f.calls.slice(before).some(path => path.endsWith('/getFieldById')), false);
});

test('continuation context reads only the selected owned draft and withholds hidden or unverified values', async t => {
  const f = await setup(t, true);
  await f.login();
  const saved = await f.call(operation, { ...secondInput, allowIncomplete: true }, { confirm: true, idempotencyKey: 'continue-context' }) as DraftResult;
  const selected = { workflowId: second.workflowId, requestId: saved.requestId };
  f.controls.otherFields.push({ id: '88401', componentKey: 'Text', required: true, delete: false,
    subFormId: '88400', title: '账号', subFormTitle: '账户信息', hidden: true });
  f.controls.readbackRows.push({ fieldId: '88401', subFormId: '88400', rowId: '88311', dataIndex: 1, content: bodyCanary });
  const load = () => f.call('oa.workflow.form.context', selected) as Promise<{
    mode: string; draftContinuation: string; nodeFieldAccess: string; fields: Record<string, unknown>[] }>;
  const before = f.calls.length;
  const result = await load();
  assert.deepEqual([result.mode, result.draftContinuation, result.nodeFieldAccess], ['continue', 'editable', 'unknown']);
  assert.deepEqual(result.fields.map(field => [field.value, field.valueSource, field.cliInput, field.needsInput]),
    [['2026-11-09', 'current-draft', 'supported', false], [null, 'current-draft', 'supported', true],
      [null, 'withheld', 'blocked', null]]);
  assert.deepEqual(f.calls.slice(before).map(path => path.split('/').at(-1)), ['queryEmployee', 'getWorkflowRequest', 'getFieldById']);
  for (const canEdit of [false, undefined]) {
    f.controls.canEdit = canEdit;
    const restricted = await load();
    assert.equal(restricted.draftContinuation, canEdit === false ? 'blocked' : 'unverified');
    assert.ok(restricted.fields.every(field => field.value === null && field.valueSource === 'withheld'));
  }
  f.controls.canEdit = true;
  const conflict = { code: 'OA_WORKFLOW_FORM_CONTEXT_CONFLICT' };
  const start = f.calls.length;
  await assert.rejects(f.call('oa.workflow.form.context', { ...selected, workflowId: first.workflowId }), conflict);
  f.controls.wrongOwner = true;
  await assert.rejects(load(), conflict);
  assert.equal(f.calls.slice(start).some(route => route.endsWith('/getFieldById')), false);
  f.controls.wrongOwner = false;
  f.controls.drift = true;
  const changed = await load();
  assert.ok(changed.fields.every(field => field.value === null && field.valueSource === 'withheld'));
});

test('measure form context against separate public reads for the same synthetic templates', async t => {
  const f = await setup(t);
  await f.login();
  const saved = await f.call(operation, secondInput, { confirm: true, idempotencyKey: 'metrics-setup' }) as DraftResult;
  type Step = [string, Record<string, unknown>];
  const create = { workflowId: first.workflowId }, resume = { workflowId: second.workflowId, requestId: saved.requestId };
  const mcp = await createToolExecutor({ config: f.config, tools: ['oa.workflow.form.resolve', 'oa.workflow.form.info',
    'oa.workflow.draft.inspect', 'oa.workflow.detail', 'oa.workflow.form.context'] });
  async function measure(steps: Step[]) {
    const before = f.calls.length, start = performance.now();
    let bytes = 0;
    for (const [operation, input] of steps) {
      const response = await mcp.call('huaqing_' + operation.replaceAll('.', '_'), { input });
      mcpData(response);
      bytes += Buffer.byteLength(JSON.stringify(response));
    }
    return { toolCalls: steps.length, oaReads: f.calls.length - before, bytes, elapsedMs: +(performance.now() - start).toFixed(2) };
  }
  for (const [mode, input, oldSteps] of [
    ['create', create, [['oa.workflow.form.resolve', create], ['oa.workflow.form.info', create]]],
    ['continue', resume, [['oa.workflow.draft.inspect', { requestId: saved.requestId }], ['oa.workflow.detail', { requestId: saved.requestId }],
      ['oa.workflow.form.info', { workflowId: second.workflowId }]]],
  ] as [string, Record<string, unknown>, Step[]][]) {
    const baseline = await measure(oldSteps);
    const context = await measure([['oa.workflow.form.context', input]]);
    assert.equal(context.toolCalls, 1);
    assert.ok(context.oaReads < baseline.oaReads);
    t.diagnostic(JSON.stringify({ mode, baseline, context }));
  }
});

test('authorized detail rows append, correct the exact physical row, and reject stale untouched rows before saving', async t => {
  const f = await setup(t);
  await f.login();
  const base = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'detail-base' }) as DraftResult;
  const target = { requestId: base.requestId, workflowId: first.workflowId };
  const subFormId = '880', category = '881', quantity = '882';
  const path = f.config.configPath!, config = JSON.parse(await readFile(path, 'utf8'));
  config.connections.oa.workflowDrafts[0].detailFields = [{ fieldId: category, subFormId, componentKey: 'Text' },
    { fieldId: quantity, subFormId, componentKey: 'NumberComponent' }];
  await writeFile(path, JSON.stringify(config));
  f.controls.otherFields = config.connections.oa.workflowDrafts[0].detailFields.map((field: {fieldId: string; componentKey: string}) =>
    ({ id: field.fieldId, subFormId, componentKey: field.componentKey, required: false, delete: false }));
  const fill = 'oa.workflow.form.fill';
  const add = (dataIndex: number) => ({ action: 'add', subFormId, dataIndex, fields: [
    { fieldId: category, expected: null, value: '验收品' }, { fieldId: quantity, expected: null, value: '2' }] });
  const input = { ...target, detailRows: [add(1), add(2)] };
  const saved = await f.call(fill, input, { confirm: true, idempotencyKey: 'detail-add' }) as DraftResult;
  assert.equal(saved.requestId, base.requestId);
  assert.equal(saved.readback, 'live');
  assert.deepEqual(saved.draftAssessment?.verifiedMainFieldIds, []);
  const view = () => f.call('oa.workflow.form.context', target) as Promise<{
    detailRows: { rowId: string; dataIndex: number; fields: {fieldId: string; value: string}[] }[] }>;
  const rows = (await view()).detailRows;
  assert.deepEqual(rows.map(row => [row.rowId, row.dataIndex]), [['88501', 1], ['88502', 2]]);
  const update = { action: 'update', subFormId, rowId: rows[0]!.rowId, dataIndex: 1,
    fields: [{ fieldId: quantity, expected: '2', value: '3' }] };
  const amend = { ...target, detailRows: [update] };
  await assert.rejects(f.call(fill, { ...target, detailRows: [{ ...update, rowId: rows[1]!.rowId }] },
    { confirm: true, idempotencyKey: 'wrong-row' }), { code: 'OA_WORKFLOW_DETAIL_ROW_CHANGED' });
  const prepared = await f.call('operations.prepare', { ...amend, operation: fill }, { idempotencyKey: 'detail-correct-old' }) as DraftResult;
  f.controls.otherFields.push({ id: '883', subFormId, componentKey: 'Text', required: false, delete: false });
  f.controls.readbackRows.push({ fieldId: '883', subFormId, rowId: '88502', dataIndex: 2, content: '用户补填' });
  const writes = () => f.calls.filter(route => route.endsWith('/saveFormData')).length;
  const before = writes();
  await assert.rejects(f.call('operations.apply', { ...amend, executionId: prepared.execution.executionId }, { confirm: true }));
  assert.equal(writes(), before);
  const corrected = await f.call(fill, amend, { confirm: true, idempotencyKey: 'detail-correct-fresh' }) as {
    detailReview: { subFormId: string; dataIndex: number; linkage: string; otherFieldIds: string[] }[] };
  assert.deepEqual(corrected.detailReview, [{ subFormId, dataIndex: 1, linkage: 'manual-review', otherFieldIds: [category, '883'] }]);
  const after = (await view()).detailRows;
  assert.equal(after[0]!.fields.find(field => field.fieldId === quantity)!.value, '3');
  assert.deepEqual(after[1], { ...rows[1], fields: [...rows[1]!.fields, { fieldId: '883', value: '用户补填' }] });
  assert.equal(writes(), before + 1);
  f.controls.changePhysicalRow = true;
  const lost = { ...target, detailRows: [{ ...update, fields: [{ fieldId: quantity, expected: '3', value: '4' }] }] };
  const apply = () => f.call(fill, lost, { confirm: true, idempotencyKey: 'detail-unexpected-reorder' });
  await assert.rejects(apply(), RecoveryError);
  await assert.rejects(apply(), RecoveryError);
  assert.equal(writes(), before + 2);
});

for (const kind of ['node', 'free-choice'] as const) {
  test('explicit first-submit routing validates the current ' + kind + ' choice, receipt and actual recipient', async t => {
    const f = await setup(t, false, true);
    await f.login();
    const draft = await f.call(operation, firstInput, { confirm: true, idempotencyKey: 'sample-route' }) as DraftResult;
    const input = { workflowId: first.workflowId, requestId: draft.requestId };
    f.controls.chooseRoute = kind === 'node'; f.controls.routeConfirm = !f.controls.chooseRoute;
    f.controls.routePeople = ['333'];
    const routes = await f.call('oa.workflow.draft.routes', input) as { mode: string; options: { selection: Record<string,string> }[] };
    assert.equal(routes.mode, kind);
    const selection = routes.options[0]!.selection;
    const selected = { ...input, selection };
    const plan = await f.call('operations.prepare', { operation: firstSubmit, ...selected }, { idempotencyKey: 'stale-route' }) as SubmitResult;
    await assert.rejects(f.call(firstSubmit, input, { confirm: true, idempotencyKey: 'missing-route' }), { code: 'OA_WORKFLOW_DRAFT_SUBMIT_ROUTING_REQUIRED' });
    f.controls.routePeople = ['444'];
    await assert.rejects(f.call('operations.apply', { executionId: plan.execution.executionId, ...selected }, { confirm: true }));
    assert.equal(f.calls.filter(p => p.endsWith('/submitRequest')).length, 0);
    f.controls.routePeople = ['333']; f.controls.nextReceiver = '999';
    const attempt = await f.call('operations.prepare', { operation: firstSubmit, ...selected }, { idempotencyKey: 'valid-route' }) as SubmitResult;
    const replay = { ...selected, executionId: attempt.execution.executionId };
    await assert.rejects(f.call('operations.apply', replay, { confirm: true }), RecoveryError);
    await assert.rejects(f.call('operations.reconcile', replay), RecoveryError);
    f.controls.nextReceiver = '333';
    assert.equal((await f.call('operations.reconcile', replay) as SubmitResult).submissionObserved, true);
    assert.equal(f.calls.filter(p => p.endsWith('/submitRequest')).length, 1);
  });
}

test('form fill reserves readback capacity for new main and detail cells together', async t => {
  const f = await setup(t);
  await f.login();
  const draft = await f.call(operation, { workflowId: first.workflowId, fields: [], allowIncomplete: true },
    { confirm: true, idempotencyKey: 'capacity-draft' }) as DraftResult;
  const target = { workflowId: first.workflowId, requestId: draft.requestId };
  const detailField = { fieldId: '881', subFormId: '880', componentKey: 'Text' };
  const path = f.config.configPath!, config = JSON.parse(await readFile(path, 'utf8'));
  config.connections.oa.workflowDrafts[0].detailFields = [detailField];
  await writeFile(path, JSON.stringify(config));
  f.controls.otherFields.push({ id: detailField.fieldId, subFormId: detailField.subFormId, componentKey: 'Text', required: false, delete: false });
  f.controls.readbackRows = Array.from({ length: 1000 }, (_, index) => ({
    fieldId: detailField.fieldId, subFormId: detailField.subFormId, dataIndex: index + 1, rowId: String(5000 + index), content: '已有明细'
  }));
  const main = { ...target, fields: [{ ...firstInput.fields[0]!, expected: null }] };
  const mixed = () => ({ ...main, detailRows: [{ action: 'add', subFormId: detailField.subFormId, dataIndex: f.controls.readbackRows.length + 1,
    fields: [{ fieldId: detailField.fieldId, expected: null, value: '新增明细' }] }] });
  const fill = 'oa.workflow.form.fill';
  const writes = () => f.calls.filter(route => route.endsWith('/saveFormData')).length;
  await assert.rejects(f.call(fill, main, { confirm: true, idempotencyKey: 'main-overflow' }), { code: 'OA_WORKFLOW_FORM_FILL_TARGET_INVALID' });
  f.controls.readbackRows.pop();
  await assert.rejects(f.call(fill, mixed(), { confirm: true, idempotencyKey: 'mixed-overflow' }), { code: 'OA_WORKFLOW_DETAIL_ROW_CHANGED' });
  assert.equal(writes(), 0);
  f.controls.readbackRows.pop();
  const saved = await f.call(fill, mixed(), { confirm: true, idempotencyKey: 'mixed-at-capacity' }) as DraftResult;
  assert.equal(saved.readback, 'live');
  assert.equal(writes(), 1);
});
