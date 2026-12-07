import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError } from '../src/runtime/write-execution.js';

const request = '904', workflow = '900', ref = '903', form = '902', node = '905', actor = '906';
const approval = { workflowId: workflow, formId: form, bindingRequestId: ref, nodes: [{ nodeId: node, approveMenuId: '121', rejectMenuId: '122' }] };
const input = { workflowId: workflow, requestId: request, nodeId: node };
type Decision = 'approve' | 'reject';
const targets = { approve: '907', reject: '908' };
type Result = {
  execution: { executionId: string }; opinion: string; targetNodeId: string; action: Decision; requestId: string;
  observed: boolean; readback: string; formUrl: string | null
};

async function setup(t: TestContext, enabled = true) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-approval-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: {
      oa: {
        provider: 'oa', environment: 'test', baseUrl: 'https://approval.invalid', webBaseUrl: 'https://approval-web.invalid',
        tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:KEY', appSecretRef: 'env:SECRET', operatorId: actor,
        ...(enabled ? { workflowApprovals: [approval] } : {
          workflowDrafts: [{
            workflowId: workflow, formId: form, bindingRequestId: ref,
            firstSubmitNodeId: node, fields: [{ fieldId: '331', componentKey: 'Text' }]
          }]
        })
      }
    }
  }), { mode: 0o600 });
  const context: ExecutionContext = {
    config: {
      configPath, env: {
        HUAQING_STATE_HOME: join(directory, 'state'),
        HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 22).toString('base64'), KEY: 'fixture-key', SECRET: 'fixture-secret'
      }
    },
    timeoutMs: 3000, signal: new AbortController().signal
  };
  const control = {
    currentNode: node, currentOperator: actor, rejectTarget: targets.reject, menu: true, dynamic: false, wrongLog: false,
    logType: undefined as string | null | undefined, commentType: undefined as string | null | undefined,
    afterStatus: { code: 1, desc: '审批中' }, duplicateCommentId: false, priorLogCount: 1, priorLogCommentId: undefined as string | undefined,
    wrongSignature: false, dropResponse: false, alteredForm: false, directoryTruncated: false, decision: undefined as Decision | undefined, opinion: '', writes: [] as string[],
    hold: undefined as undefined | (() => Promise<void>)
  };
  const call = (op: string, args: Record<string, unknown>, options?: ExecutionContext['execution']) =>
    execute(op, args, { ...context, ...(options ? { execution: options } : {}) });
  t.mock.method(globalThis, 'fetch', async (source: string | URL, opts: RequestInit) => {
    const url = new URL(String(source)); assert.equal(url.hostname, 'approval.invalid');
    const endpoint = url.pathname.split('/').pop();
    const body = opts.body ? JSON.parse(String(opts.body)) : {};
    const nodeData = (value: unknown) => Response.json({ code: 200, status: true, fail: false, data: value });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value });
    switch (endpoint) {
      case 'authorize': return Response.json({ errcode: 0, code: 'fixture-code' });
      case 'access_token': return Response.json({ errcode: 0, accessToken: 'fixture-token', refreshToken: 'fixture-renewal', expires_in: 7200 });
      case 'queryEmployee': {
        if (!body.nameLikeList) return data({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, username: 'test operator' }] });
        assert.deepEqual(body.userStatusList, ['normal']);
        assert.equal(body.needReturnBrowserInfo, true);
        const people = [{ id: '321', username: '同名', department: '411', departmentInfo: { id: '411', name: '甲部门' } },
        { id: '322', username: '同名', department: '412', departmentInfo: { id: '412', name: '乙部门' } }, { id: '323', username: '同名甲' }];
        return data({ current: 1, pageSize: 100, total: control.directoryTruncated ? 4 : 3, data: people });
      }
      case 'queryOrg': {
        assert.deepEqual(body.typeList, ['department']); assert.equal(body.containDisableOrg, false);
        const departments = ['111', '112'].map((id, index) => ({
          id, type: 'department', status: true, is_delete: false, invisible: false,
          name: body.nameList[0], parent: String(500 + index), subcompanyid: String(400 + index)
        }));
        return data({ current: 1, pageSize: 100, total: control.directoryTruncated ? 3 : 2, data: departments });
      }
      case 'getWorkflowRequest': {
        const id = url.searchParams.get('requestId'); assert.ok(id === ref || id === request);
        const base = { requestId: id, workflowId: workflow, flowStatus: id === request && control.decision ? control.afterStatus : { code: 1, desc: '审批中' } };
        const logs: Record<string, unknown>[] = Array.from({ length: control.priorLogCount }, (_, index) => ({
          id: String(2000 + index), requestId: id, workflowId: workflow, nodeId: '100', userId: '101',
          commentId: control.priorLogCommentId, remark: '已提交'
        }));
        if (id === request && control.decision) logs.unshift({
          id: '1002', commentId: '1003', nodeId: node, requestId: request, workflowId: workflow,
          logType: control.logType === undefined ? (control.decision === 'approve' ? 'SUBMIT' : 'REJECT') : control.logType ?? undefined,
          userId: control.wrongLog ? '777' : actor, isAgent: 0, beAgentUserId: 0, remark: control.opinion
        });
        const pageSize = Number(url.searchParams.get('pageSize'));
        return data({ workflowBaseInfo: base, formData: { formId: form, dataDetails: [{ fieldId: '315', content: control.alteredForm ? '已变化' : '已确认' }] }, workflowRequestLogs: logs.slice(0, pageSize) });
      }
      case 'getNodeContextInfo': {
        assert.equal(body.requestId, request); assert.equal(body.onlyOperator, true);
        return data({
          currentNode: {
            nodeId: body.userCurrentNodeId, nodeType: body.userCurrentNodeId === targets.reject ? 'START' : 'APPROVE', nodeAttr: 'COMMON',
            isCurrentNode: body.userCurrentNodeId === control.currentNode, operatorUsers: [{ userId: control.currentOperator }], nextNodeIds: [targets.approve]
          },
          nextNode: [{ nodeId: targets.approve, nodeName: '财务审批', nodeAttr: 'COMMON', nodeType: 'APPROVE' }]
        });
      }
      case 'rightMenu': return nodeData({
        nodeMenus: control.menu ? [
          { menuId: '121', menuKey: 2, menuType: 'SUBMIT', menuName: '批准', nodeId: node },
          { menuId: '122', menuKey: 4, menuType: 'REJECT', menuName: '退回', nodeId: node }] : []
      });
      case 'canFlowNextNode': return nodeData({ status: true, canFlowNextNode: true, canSelectFlow: control.dynamic });
      case 'getRejectNodes': return nodeData({
        rejectType: 'FREE', rejectNodes: [
          { id: control.rejectTarget, nodeType: 'START', nodeAttr: 'COMMON', nodeName: '发起节点' },
          { id: '771', nodeType: 'APPROVE', nodeAttr: 'FORK_MIDDLE', nodeName: '分支中间节点' }]
      });
      case 'submitRequest':
      case 'rejectRequest': {
        const decision = endpoint === 'rejectRequest' ? 'reject' : 'approve';
        assert.equal(body.requestId, Number(request)); assert.equal(body.userCurrentNodeId, Number(node)); assert.equal(body.userid, Number(actor));
        assert.equal(body.useMaxWeightUser, false); assert.equal(body.skipFlowPointVerify, 0);
        if (decision === 'approve') assert.equal(body.isVerifyFormRequired, true);
        else { assert.equal(body.RejectToType, 0); assert.equal(body.RejectToNodeid, Number(targets.reject)); }
        control.writes.push(endpoint);
        await control.hold?.();
        control.opinion = body.remark; control.decision = decision; control.currentNode = targets[decision];
        if (control.dropResponse) throw new TypeError('fixture lost response');
        return Response.json({ message: { errcode: 0, requestId: request } });
      }
      case 'getRequestLog': {
        const note = {
          id: '1003', targetId: request, nodeId: node, commentor: { id: actor }, flowLog: true, deleteType: 0, agent: false,
          commentType: control.commentType === undefined ? (control.decision === 'approve' ? 'submit' : 'reject') : control.commentType ?? undefined,
          originContent: control.wrongSignature ? '另一个意见' : control.opinion, commentName: control.decision === 'approve' ? '批准' : '退回'
        };
        return data(control.duplicateCommentId ? [note, { ...note, commentType: 'withdraw', commentName: '撤回' }] : [note]);
      }
      default: assert.fail('Unexpected fixture endpoint ' + endpoint);
    }
  });
  await call('auth.login', {});
  return { control, call };
}

for (const decision of ['approve', 'reject'] as const) {
  test('single request ' + decision + ' prepares an exact decision and requires both fresh menu rights and independent observation', async t => {
    const f = await setup(t);
    const options = await f.call('oa.workflow.request.decision.options', input) as { approve: unknown[]; reject: unknown[] };
    assert.deepEqual(options.approve, [{ targetNodeId: targets.approve, nodeName: '财务审批' }]);
    assert.deepEqual(options.reject, [{ targetNodeId: targets.reject, nodeName: '发起节点' }]);
    const operation = 'oa.workflow.request.' + decision;
    const args = { ...input, targetNodeId: targets[decision], opinion: '按测试要求处理' };
    const prepare = (key: string) => f.call('operations.prepare', { ...args, operation }, { idempotencyKey: key }) as Promise<Result>;
    const plan = await prepare('menu-changes');
    assert.deepEqual([plan.requestId, plan.action, plan.opinion, plan.targetNodeId, plan.observed], [request, decision, args.opinion, args.targetNodeId, false]);
    const apply = (id: string) => f.call('operations.apply', { ...args, executionId: id }, { confirm: true });
    f.control.menu = false;
    await assert.rejects(apply(plan.execution.executionId)); assert.equal(f.control.writes.length, 0);
    f.control.menu = true; f.control.currentOperator = '800'; await assert.rejects(prepare('wrong-actor'), { code: 'OA_WORKFLOW_DECISION_NOT_ALLOWED' });
    f.control.currentOperator = actor; await assert.rejects(f.call(operation, { ...args, nodeId: '808' }, { confirm: true, idempotencyKey: 'wrong-node' }));
    assert.equal(f.control.writes.length, 0);
    const ready = await prepare('one-decision');
    f.control.wrongSignature = true; await assert.rejects(apply(ready.execution.executionId), RecoveryError);
    const recover = () => f.call('operations.reconcile', { ...args, executionId: ready.execution.executionId }) as Promise<Result>;
    await assert.rejects(recover(), RecoveryError); f.control.wrongSignature = false; f.control.wrongLog = true;
    await assert.rejects(recover(), RecoveryError); f.control.wrongLog = false;
    const observed = await recover(); assert.equal(observed.observed, true); assert.equal(observed.readback, 'live');
    assert.equal(observed.formUrl, 'https://approval-web.invalid/sp/workflow/flowpage/view/' + request);
    assert.equal(f.control.writes.length, 1);
  });
}
for (const decision of ['approve', 'reject'] as const) {
  test('reconciles ' + decision + ' only when both machine action types agree on the signed event', async t => {
    const f = await setup(t);
    const args = { ...input, targetNodeId: targets[decision], opinion: '签字与流转须一致' };
    const plan = await f.call('operations.prepare', { ...args, operation: 'oa.workflow.request.' + decision }, { idempotencyKey: 'action-types' }) as Result;
    const original = { ...args, executionId: plan.execution.executionId };
    f.control.logType = 'WITHDRAW';
    await assert.rejects(f.call('operations.apply', original, { confirm: true }), RecoveryError);
    const reconcile = () => f.call('operations.reconcile', original) as Promise<Result>;
    const opposite = decision === 'approve' ? 'REJECT' : 'SUBMIT';
    for (const wrong of [null, 'SAVE', 'ANOTHER_ACTION', opposite]) {
      f.control.logType = wrong;
      await assert.rejects(reconcile(), RecoveryError);
    }
    f.control.logType = undefined;
    for (const wrong of [null, 'withdraw', 'another_action', opposite.toLowerCase()]) {
      f.control.commentType = wrong;
      await assert.rejects(reconcile(), RecoveryError);
    }
    f.control.commentType = undefined;
    f.control.duplicateCommentId = true;
    await assert.rejects(reconcile(), RecoveryError);
    f.control.duplicateCommentId = false;
    assert.equal((await reconcile()).observed, true);
    assert.equal(f.control.writes.length, 1);
  });
}
test('an unchanged older log and the new decision cannot share a signature', async t => {
  const f = await setup(t);
  f.control.priorLogCommentId = '1003';
  const args = { ...input, targetNodeId: targets.approve, opinion: '核对签字归属' };
  const plan = await f.call('operations.prepare', { ...args, operation: 'oa.workflow.request.approve' }, { idempotencyKey: 'shared-signature' }) as Result;
  const original = { ...args, executionId: plan.execution.executionId };
  await assert.rejects(f.call('operations.apply', original, { confirm: true }), RecoveryError);
  await assert.rejects(f.call('operations.reconcile', original), RecoveryError);
  assert.deepEqual(f.control.writes, ['submitRequest']);
});

test('an approval with 99 prior logs reconciles its 100th entry after a lost response', async t => {
  const f = await setup(t);
  const operation = 'oa.workflow.request.approve';
  const args = { ...input, targetNodeId: targets.approve, opinion: '核验边界记录' };
  f.control.priorLogCount = 100;
  await assert.rejects(f.call(operation, args, { confirm: true, idempotencyKey: 'full-history' }), { code: 'OA_WORKFLOW_DECISION_NOT_ALLOWED' });
  assert.equal(f.control.writes.length, 0);
  f.control.priorLogCount = 99;
  const plan = await f.call('operations.prepare', { operation, ...args }, { idempotencyKey: 'last-history-slot' }) as Result;
  const original = { ...args, executionId: plan.execution.executionId };
  f.control.dropResponse = true;
  await assert.rejects(f.call('operations.apply', original, { confirm: true }), RecoveryError);
  f.control.priorLogCount = 100;
  await assert.rejects(f.call('operations.reconcile', original), RecoveryError);
  f.control.priorLogCount = 99;
  const recovered = await f.call('operations.reconcile', original) as Result;
  assert.equal(recovered.observed, true);
  assert.equal(recovered.readback, 'live');
  assert.deepEqual(f.control.writes, ['submitRequest']);
});
test('return to the start node accepts the OA pending-submission status only with the matching destination and signature', async t => {
  const f = await setup(t);
  const args = { ...input, targetNodeId: targets.reject, opinion: '原单待补' };
  const plan = await f.call('operations.prepare', { ...args, operation: 'oa.workflow.request.reject' }, { idempotencyKey: 'pending-at-start' }) as Result;
  const original = { ...args, executionId: plan.execution.executionId };
  f.control.afterStatus = { code: 6, desc: '待提交' };
  f.control.wrongSignature = true;
  await assert.rejects(f.call('operations.apply', original, { confirm: true }), RecoveryError);
  f.control.wrongSignature = false;
  f.control.currentNode = node;
  await assert.rejects(f.call('operations.reconcile', original), RecoveryError);
  f.control.currentNode = targets.reject;
  f.control.afterStatus = { code: 6, desc: '审批中' };
  await assert.rejects(f.call('operations.reconcile', original), RecoveryError);
  f.control.afterStatus = { code: 6, desc: '待提交' };
  const observed = await f.call('operations.reconcile', original) as Result;
  assert.equal(observed.observed, true);
  assert.equal(observed.readback, 'live');
  assert.deepEqual(f.control.writes, ['rejectRequest']);
});
test('draft template permission cannot approve a request and simple approvals decline dynamic or stale destinations', async t => {
  await t.test('independent approval grant', async t => {
    const f = await setup(t, false);
    await assert.rejects(f.call('oa.workflow.request.approve', { ...input, targetNodeId: targets.approve, opinion: '已确认' }, { confirm: true, idempotencyKey: 'wrong-grant' }),
      { code: 'OA_WORKFLOW_DECISION_NOT_ALLOWED' }); assert.equal(f.control.writes.length, 0);
  });
  await t.test('current destinations and template reference', async t => {
    const f = await setup(t);
    f.control.dynamic = true; f.control.rejectTarget = '777';
    for (const decision of ['approve', 'reject'] as const) await assert.rejects(f.call('oa.workflow.request.' + decision,
      { ...input, targetNodeId: targets[decision], opinion: '已确认' }, { confirm: true, idempotencyKey: decision + '-stale' }), { code: 'OA_WORKFLOW_DECISION_NOT_ALLOWED' });
    await assert.rejects(f.call('oa.workflow.request.reject', { ...input, requestId: ref, targetNodeId: targets.reject, opinion: '已确认' },
      { confirm: true, idempotencyKey: 'protected-ref' }), { code: 'OA_WORKFLOW_REFERENCE_TARGET' }); assert.equal(f.control.writes.length, 0);
  });
});
test('one request lock excludes concurrent approve and return and a lost acknowledgment is only reconciled', async t => {
  const f = await setup(t);
  const prep = async (act: Decision) => {
    const args = { ...input, targetNodeId: targets[act], opinion: '并发处理' };
    const p = await f.call('operations.prepare', { operation: 'oa.workflow.request.' + act, ...args }, { idempotencyKey: 'same-' + act }) as Result;
    return { ...args, executionId: p.execution.executionId };
  };
  const approve = await prep('approve'), reject = await prep('reject');
  let started!: () => void, resume!: () => void;
  const entered = new Promise<void>(r => { started = r; });
  const hold = new Promise<void>(r => { resume = r; });
  f.control.hold = () => { started(); return hold; }; f.control.dropResponse = true;
  const first = assert.rejects(f.call('operations.apply', approve, { confirm: true }), RecoveryError);
  await entered;
  try { await assert.rejects(f.call('operations.apply', reject, { confirm: true })); } finally { resume(); }
  await first;
  const observed = await f.call('operations.reconcile', approve) as Result;
  assert.equal(observed.observed, true); assert.deepEqual(f.control.writes, ['submitRequest']);
});

test('exact-name field candidates distinguish people and departments with complete OA IDs and never dispatch', async t => {
  const f = await setup(t);
  const lookup = (kind: 'person' | 'department', name: string) => f.call('oa.workflow.form.candidates', { kind, name }) as Promise<{
    match: string; candidates: { id: string; departmentName: string | null; subcompanyId: string | null }[]
  }>;
  const people = await lookup('person', '同名');
  assert.equal(people.match, 'multiple'); assert.deepEqual(people.candidates.map(p => [p.id, p.departmentName]), [['321', '甲部门'], ['322', '乙部门']]);
  assert.equal((await lookup('person', '另一名字')).match, 'none');
  const depts = await lookup('department', '综合部');
  assert.equal(depts.match, 'multiple'); assert.deepEqual(depts.candidates.map(d => [d.id, d.subcompanyId]), [['111', '400'], ['112', '401']]);
  f.control.directoryTruncated = true;
  await assert.rejects(lookup('person', '同名'), { code: 'OA_PERSON_PAGINATION_INCOMPLETE' });
  await assert.rejects(lookup('department', '综合部'), { code: 'OA_DEPARTMENT_CANDIDATES_INCOMPLETE' });
  assert.deepEqual(f.control.writes, []);
});
