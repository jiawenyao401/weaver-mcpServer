import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { resolveExpensePaymentSource } from '../src/compat/oa-expense/payment-source.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaBudget, type OaClient } from '../src/providers/oa/session.js';

const operatorId = '9007199254740993011', travelerId = '9007199254740993012';
const targetRequestId = '9007199254740993013', workflowId = '9007199254740993014';
const first = '9007199254740993015', second = '9007199254740993016';
const travelerName = '林甲', bank = '北岸银行支行', account = '0012 3456-7890';
const input = { targetRequestId, travelerId, travelerName };

function listRow(requestid: string) {
  return { requestid, workflowId, formId: expenseFormId, creatorId: operatorId, flowStatus: '3' };
}
function detail(requestId: string, options: { subject?: string; status?: string; bankIndex?: number; account?: string; title?: string } = {}) {
  return { data: {
    workflowBaseInfo: { requestId, workflowId, userId: operatorId, canEdit: false, flowStatus: { code: '3', desc: options.status ?? '正常归档' },
      requestName: options.title ?? '旧差旅报销' },
    workflowRequestLogs: [{ logType: 'SUBMIT' }],
    formData: { formId: expenseFormId, module: 'workflow', dataDetails: [
      { fieldId: fields.traveler.fieldId, subFormId: fields.traveler.subFormId, dataIndex: 1, dataOptions: [{ optionId: options.subject ?? travelerId }] },
      { fieldId: fields.payee.fieldId, subFormId: fields.payee.subFormId, dataIndex: 1, content: travelerName },
      { fieldId: fields.bank.fieldId, subFormId: fields.bank.subFormId, dataIndex: options.bankIndex ?? 1, content: bank },
      { fieldId: fields.account.fieldId, subFormId: fields.account.subFormId, dataIndex: 1, content: options.account ?? account },
      { fieldId: fields.paymentAmount.fieldId, subFormId: fields.paymentAmount.subFormId, dataIndex: 1, content: '9999.99' },
    ] },
  } };
}
function fixture(t: TestContext, pages: Record<string, unknown>[], details: Record<string, unknown>) {
  const budget = new OaBudget(5000); t.after(() => budget.dispose());
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER,
    json: values => ({ ...values, userid: (JSON as JSON & { rawJSON(text: string): object }).rawJSON(operatorId) }),
    query: values => ({ ...values, userid: operatorId }) };
  const calls: Parameters<OaClient['request']>[0][] = [];
  const request: OaClient['request'] = async (value, options) => {
    calls.push(value);
    assert.equal(options?.preserveNumbers, true);
    assert.equal(options?.signal, budget.signal);
    if (value.method === 'POST' && value.path.endsWith('/getMyWorkflowRequestList')) {
      return { message: { errcode: '0' }, ...pages[Number(value.json?.pageNo) - 1]! };
    }
    assert.equal(value.method, 'GET');
    assert.match(value.path, /\/getWorkflowRequest$/u);
    assert.equal(value.query?.userid, operatorId);
    const response = details[value.query!.requestId!];
    assert.ok(response && typeof response === 'object');
    return response as Record<string, unknown>;
  };
  const client = { budget, request, profile: { connection: { travelExpense: { workflowId, formId: expenseFormId } } } } as OaClient;
  return { calls, resolve: (sourceRequestId?: string) => resolveExpensePaymentSource(client, operator,
    { ...input, ...(sourceRequestId === undefined ? {} : { sourceRequestId }) }) };
}

test('one explicit archived expense supplies the exact same traveler account without history search or historical amount', async t => {
  const f = fixture(t, [], { [first]: detail(first) });
  assert.deepEqual(await f.resolve(first), { sourceRequestId: first, payee: travelerName, bank, account });
  assert.deepEqual(f.calls.map(value => value.method), ['GET']);
});

test('archived payment search requests exact workflow and status and deduplicates equivalent accounts', async t => {
  const f = fixture(t, [{ data: [listRow(second), listRow(first)] }], {
    [first]: detail(first), [second]: detail(second, { account: '001234567890' }),
  });
  assert.deepEqual(await f.resolve(), { sourceRequestId: first, payee: travelerName, bank, account });
  assert.deepEqual(f.calls[0]!.json?.condition, { workflowid: workflowId, flowStatusList: [3], excludeRequestIdList: [targetRequestId],
    resultDataParam: { needSpecificWfIds: true, needFormId: true } });
  assert.equal(f.calls[0]!.json?.mergeShow, false);
  assert.match(JSON.stringify(f.calls[0]!.json), new RegExp(`"userid":${operatorId}(?=[,}])`, 'u'));
  assert.deepEqual(f.calls.map(value => value.method), ['POST', 'GET', 'GET']);
});

test('explicit history refuses other travelers, conflicting archive status, and test requests', async t => {
  const f = fixture(t, [], { [first]: detail(first, { subject: operatorId }),
    '2': detail('2', { status: '待提交' }), '3': detail('3', { bankIndex: 2 }), '4': detail('4', { title: '模拟报销' }) });
  for (const id of [first, '2', '4', targetRequestId]) {
    await assert.rejects(f.resolve(id), { code: 'OA_EXPENSE_PAYMENT_SOURCE_REQUIRED' });
  }
  await assert.rejects(f.resolve('3'), { code: 'OA_EXPENSE_PAYMENT_SOURCE_AMBIGUOUS' });
  assert.equal(f.calls.length, 4);
  assert.ok(f.calls.every(value => value.method === 'GET'));
});

test('different verified historical accounts fail closed without exposing account details', async t => {
  const f = fixture(t, [{ data: [listRow(first), listRow(second)] }], {
    [first]: detail(first), [second]: detail(second, { account: '003456789012' }),
  });
  await assert.rejects(f.resolve(), error => {
    assert.ok(error instanceof Error && 'code' in error);
    assert.equal(error.code, 'OA_EXPENSE_PAYMENT_SOURCE_AMBIGUOUS');
    for (const privateValue of [account, bank, travelerName, '003456789012']) {
      assert.ok(!(`${error.message}${JSON.stringify(error)}`).includes(privateValue));
    }
    return true;
  });
});

test('a split payment row for the same traveler prevents automatic selection of another archived account', async t => {
  const f = fixture(t, [{ data: [listRow(first), listRow(second)] }], {
    [first]: detail(first), [second]: detail(second, { bankIndex: 2 }),
  });
  await assert.rejects(f.resolve(), { code: 'OA_EXPENSE_PAYMENT_SOURCE_AMBIGUOUS' });
});

test('a short page with contradictory total, status or envelope never resolves an account', async t => {
  const incomplete = fixture(t, [{ data: [listRow(first)], total: '2' }], {});
  await assert.rejects(incomplete.resolve(), { code: 'OA_EXPENSE_PAYMENT_HISTORY_INCOMPLETE' });
  const inconsistent = fixture(t, [{ data: [{ ...listRow(first), flowStatus: '6' }] }], {});
  await assert.rejects(inconsistent.resolve(), { code: 'OA_EXPENSE_PAYMENT_HISTORY_INCOMPLETE' });
  const malformed = fixture(t, [{ message: {}, data: [listRow(first)] }], {});
  await assert.rejects(malformed.resolve(), { code: 'OA_EXPENSE_PAYMENT_HISTORY_INCOMPLETE' });
  assert.equal(incomplete.calls.length, 1);
  assert.equal(inconsistent.calls.length, 1);
  assert.equal(malformed.calls.length, 1);
});

test('a full page must finish the scan within the candidate bound before any detail reads', async t => {
  const f = fixture(t, [{ data: Array.from({ length: 20 }, (_, i) => listRow(String(i + 100))) },
    { data: [listRow(first)] }], {});
  await assert.rejects(f.resolve(), { code: 'OA_EXPENSE_PAYMENT_HISTORY_INCOMPLETE' });
  assert.deepEqual(f.calls.map(value => [value.method, value.json?.pageNo]), [['POST', 1], ['POST', 2]]);
});
