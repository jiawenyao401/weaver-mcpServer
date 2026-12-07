import assert from 'node:assert/strict';
import { test } from 'node:test';
import { homeExpenseFieldMappings as fields, homeExpenseFormId as formId } from '../src/compat/oa-expense/home-expense-form.js';
import { homeFillMissingFields, inspectHomeFill, parseHomeFill } from '../src/compat/oa-expense/home-fill-form.js';
import type { ExpenseSnapshotRow, ExpenseTargetSnapshot } from '../src/compat/oa-expense/expense-amend-form.js';

const revision = 'a'.repeat(64);
const base = { targetRequestId: '100', expectedRevision: revision };
function row(name: keyof typeof fields, dataIndex: number | null, content: string | null = null, optionId?: string): ExpenseSnapshotRow {
  return { ...fields[name], dataIndex, content, dataOptions: optionId ? [{ optionId }] : [],
    detailId: null, formDataId: '987', rowId: null, extra: {} };
}
const snapshot: ExpenseTargetSnapshot = { targetRequestId: '100', operatorId: '200', workflowId: '1290510326722355255', formId,
  revision, formDataId: '987', statusLabel: '草稿', statusCode: '6', canEdit: true, logs: [], rows: [
    row('applicant', null, null, '200'), row('reimbursee', 2, null, '300'), row('invoice', 3, null, '400'),
    row('invoiceAmount', 3, '6.33'), row('transport', 2, '旧值'), row('reason', null, '保留'),
  ] };
test('续填原有行，用已确认费用归属和实报金额更新 home 发票、行合计、主额与收款', () => {
  const input = parseHomeFill({ ...base, rows: [{ dataIndex: 2, transport: '自驾' }],
    finance: { policyConfirmed: true, rows: [{ dataIndex: 2, otherAmount: '6.00', total: '6.00',
      invoiceClaims: [{ infoId: '400', amount: '6.00' }] }], total: '6.00' },
    payment: { bank: '已确认银行', account: '900000000123', payee: '报销人' } });
  const plan = inspectHomeFill(snapshot, input, { payment: input.payment! }, false);
  const expected = (name: keyof typeof fields, value: string, index?: number) => assert.deepEqual(
    plan.patch.dataDetails.find(cell => cell.fieldId === fields[name].fieldId),
    { fieldId: fields[name].fieldId, ...(index ? { dataIndex: index } : {}), content: value });
  expected('transport', '自驾', 2);
  expected('otherAmount', '6.00', 2);
  expected('claimedInvoiceAmount', '6.00', 3);
  expected('rowTotal', '6.00', 2);
  expected('totalAmount', '6.00');
  expected('paymentAmount', '6.00', 1);
  assert.ok(!plan.patch.dataDetails.some(cell => cell.fieldId === fields.invoiceAmount.fieldId || cell.fieldId === fields.legacyAccount.fieldId));
  assert.throws(() => inspectHomeFill(snapshot, input, { payment: input.payment! }, true), { code: 'OA_HOME_FILL_READBACK_MISMATCH' });
});

test('往返居住地收款支持最多二十行，要求闭合总额并保留已录入的收款字段', () => {
  const payments = Array.from({ length: 20 }, (_, i) => ({
    payee: `测试收款人${i}`, bank: '测试银行', account: (900000001110 + i).toString(), amount: '1.00',
  }));
  const input = parseHomeFill({ ...base, payments });
  const target = { ...snapshot, rows: [...snapshot.rows, row('rowTotal', 2, '20.00'),
    row('totalAmount', null, '20.00'), row('payee', 4, payments[0]!.payee)] };
  const patch = inspectHomeFill(target, input, {}, false).patch.dataDetails;
  assert.deepEqual(patch.filter(c => c.fieldId === fields.paymentAmount.fieldId).map(c => c.dataIndex),
    Array.from({ length: 20 }, (_, i) => i + 4));
  assert.ok(!patch.some(c => c.fieldId === fields.payee.fieldId && c.dataIndex === 4));
  const { amount, ...payment } = payments[0]!;
  for (const accountSource of [
    { payments: [] }, { payments: [...payments, { ...payments[0]!, payee: '第 21 人' }] },
    { payments: [payments[0], payments[0]] }, { payments, payment },
    { payments, sourceRequestId: '110' }, { payments, paymentFromHistory: true },
    { payments, finance: { policyConfirmed: true, rows: [{ dataIndex: 2, otherAmount: amount, total: amount,
      invoiceClaims: [{ infoId: '400', amount }] }], total: amount } },
  ]) assert.throws(() => parseHomeFill({ ...base, ...accountSource }), { code: 'OA_HOME_FILL_INPUT_INVALID' });
  assert.throws(() => inspectHomeFill(snapshot, input, {}, false), { code: 'OA_HOME_FILL_TARGET_CONFLICT' });
  assert.throws(() => inspectHomeFill(target,
    parseHomeFill({ ...base, payments: [{ ...payments[0]!, amount: '19.99' }] }), {}, false),
  { code: 'OA_HOME_FILL_TARGET_CONFLICT' });
  const occupied = { ...target, rows: [...target.rows, row('account', 4, payments[1]!.account)] };
  assert.throws(() => inspectHomeFill(occupied, input, {}, false), { code: 'OA_HOME_FILL_TARGET_CONFLICT' });
});

test('仅补往返居住地财务时核对已保存的多行收款合计并保持收款字段', () => {
  const target = { ...snapshot, rows: [...snapshot.rows, row('payee', 1, '第一收款人'),
    row('paymentAmount', 1, '4.00'), row('payee', 3, '第二收款人'), row('paymentAmount', 3, '2.00')] };
  const financial = (amount: string) => parseHomeFill({ ...base,
    finance: { policyConfirmed: true, rows: [{ dataIndex: 2, otherAmount: amount, total: amount,
      invoiceClaims: [{ infoId: '400', amount }] }], total: amount },
  });
  const { patch } = inspectHomeFill(target, financial('6.00'), {}, false);
  assert.ok(!patch.dataDetails.some(c => c.fieldId === fields.paymentAmount.fieldId));
  assert.throws(() => inspectHomeFill(target, financial('6.33'), {}, false), { code: 'OA_HOME_FILL_TARGET_CONFLICT' });
});

test('合格铁路正票按票面与已确认低额退改费用来计算，费用单只计一次', () => {
  const target = { ...snapshot, rows: [...snapshot.rows.filter(r => r.fieldId !== fields.transport.fieldId), row('invoice', 4, null, '401'), row('invoiceAmount', 4, '2.00')] };
  const input = parseHomeFill({ ...base, finance: { basis: 'eligible-rail', rows: [
    { dataIndex: 2, ticket: { infoId: '400' }, associatedFees: [{ infoId: '401', amount: '1.50' }] },
  ] } });
  const plan = inspectHomeFill(target, input, {}, false);
  const value = (k: keyof typeof fields) => plan.patch.dataDetails.find(cell => cell.fieldId === fields[k].fieldId)?.content;
  assert.equal(value('transportationAmount'), '6.33');
  assert.equal(value('otherAmount'), '1.50');
  assert.equal(value('documentCount'), '2');
  assert.equal(value('totalAmount'), '7.83');
  assert.throws(() => inspectHomeFill({ ...target, rows: [...target.rows, row('lodgingAmount', 2, '5.00')] }, input, {}, false));
});

test('同程三张已确认可报的铁路票据，保留带车次席别的原交通工具，一次算款并核对回读', () => {
  const rows = [...snapshot.rows.filter(r => r.fieldId !== fields.transport.fieldId),
    row('transport', 2, '火车T254硬座'), row('invoice', 4, null, '401'), row('invoiceAmount', 4, '2.00'),
    row('invoice', 5, null, '402'), row('invoiceAmount', 5, '1.00')];
  const input = parseHomeFill({ ...base, finance: { basis: 'eligible-rail', rows: [
    { dataIndex: 2, ticket: { infoId: '400' }, associatedFees: [{ infoId: '401' }, { infoId: '402' }] },
  ] } });
  const plan = inspectHomeFill({ ...snapshot, rows }, input, {}, false);
  assert.ok(!plan.patch.dataDetails.some(c => c.fieldId === fields.transport.fieldId));
  const amount = (name: keyof typeof fields) => plan.patch.dataDetails.find(c => c.fieldId === fields[name].fieldId)?.content;
  assert.equal(amount('documentCount'), '3');
  assert.equal(amount('transportationAmount'), '6.33');
  assert.equal(amount('otherAmount'), '3.00');
  assert.equal(amount('totalAmount'), '9.33');
  const stored = plan.patch.dataDetails.map(c => row(Object.keys(fields).find(
    k => fields[k as keyof typeof fields].fieldId === c.fieldId) as keyof typeof fields, c.dataIndex ?? null, c.content));
  const readback = inspectHomeFill({ ...snapshot, rows: [...rows, ...stored] }, input, {}, true);
  assert.deepEqual(readback.patch.dataDetails, []);
  assert.equal(readback.preserved, plan.preserved);
  for (const ambiguous of ['火车T254硬座转出租车', '飞机T254', '火车站打车']) {
    const target = { ...snapshot, rows: rows.map(r => r.fieldId === fields.transport.fieldId ? { ...r, content: ambiguous } : r) };
    assert.throws(() => inspectHomeFill(target, input, {}, false), { code: 'OA_HOME_FILL_TARGET_CONFLICT' });
  }
});

test('同一张 home 草稿准备、按修订保存、现场回读与丢回执恢复', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execute } = await import('../src/runtime/execute.js');
  const { runOaAuth } = await import('../src/providers/oa/session.js');
  const { runHomeFill } = await import('../src/compat/oa-expense/home-fill.js');
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-home-fill-'));
  t.after(() => rm(directory, { recursive:true, force:true }));
  const configPath = join(directory, 'config.json');
  const target = '100', actor = '200', traveler = '300', workflowId = snapshot.workflowId;
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'expense',
    profiles: { expense: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      webBaseUrl:'https://oa.example.invalid', tenantKey:'fixture',corpId:'fixture',appKeyRef:'env:APP_KEY',appSecretRef:'env:APP_SECRET',
      operatorId:actor, homeTravelExpense:{ workflowId,formId,bindingRequestId:'19' } } } }), { mode: 0o600 });
  const context = { config: { configPath, env:{ HUAQING_STATE_HOME: join(directory,'state'), HUAQING_CREDENTIAL_STORE:'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32,51).toString('base64'), APP_KEY:'fixture',APP_SECRET:'fixture' } },
    profile:'expense',signal:new AbortController().signal,timeoutMs:3000 };
  let lose = false, saves = 0;
  const rows = structuredClone(snapshot.rows.filter(r => r.subFormId !== fields.invoice.subFormId));
  const detail = () => ({ workflowBaseInfo:{ requestId:target,workflowId,userId:actor,canEdit:true,flowStatus:{code:'6',desc:'待提交'} },
    workflowRequestLogs:[],formData:{ formId,module:'workflow',id:'987',
      dataDetails: rows.map(({fieldId,subFormId,dataIndex,dataOptions,content}) => ({fieldId,subFormId,dataIndex,dataOptions,content})) } });
  t.mock.method(globalThis,'fetch',async (address: string, init: RequestInit) => {
    const url = new URL(String(address)), path = url.pathname, ok = (data: unknown) => Response.json({message:{errcode:0},data});
    if (path.endsWith('/oauth2/authorize')) return Response.json({errcode:0,code:'synthetic-code'});
    if (path.endsWith('/oauth2/access_token')) return Response.json({errcode:0,accessToken:'test-access',refreshToken:'test-refresh',expires_in:7200});
    if (path.endsWith('/queryEmployee')) {
      const id = String(init.body).includes(traveler) ? traveler : actor;
      return ok({current:1,pageSize:100,total:1,data:[{ id,username:id===actor?'申请人':'报销人',department:id===actor?'501':'502' }]});
    }
    if (path.endsWith('/getFieldById')) return Response.json({message:{errcode:0},formFields: Object.values(fields)
      .map(({fieldId:id,dataKey,componentKey,subFormId}) => ({id,dataKey,componentKey,subFormId,required:false,delete:false})) });
    if (path.endsWith('/queryOrg')) {
      const requested = JSON.parse(String(init.body)).ids[0];
      return ok({current:1,total:1,pageSize:2,data:[requested===501 ? {id:'501',type:'department',subcompanyid:'601'} : {id:'601',type:'subcompany'}]});
    }
    if (path.endsWith('/getWorkflowRequest') && url.searchParams.get('requestId')==='110') {
      const source = detail();
      source.workflowBaseInfo = {...source.workflowBaseInfo,requestId:'110',canEdit:false,flowStatus:{code:'3',desc:'已归档'}};
      source.formData.dataDetails = [row('reimbursee',2,null,traveler),row('payee',1,'报销人'),row('bank',1,'已确认银行'),row('account',1,'900000000123'),
        row('paymentAmount',1,'999.99')];
      return ok(source);
    }
    if (path.endsWith('/getMyWorkflowRequestList')) return ok([{requestId:'110',workflowId,formId,flowStatus:'3',creatorId:actor}]);
    if (path.endsWith('/getWorkflowRequest')) return ok(detail());
    const invoice = { id:'400', number:'26317000000000000017', comm_info:{ pro:{ date:'2026-06-17', sreim:'0',valid:true },
      price:{total:'6.33',treim:'0',zreim:'0'},buyer:{company:'单位'} },modify_info:{del:'0'} };
    if (path.endsWith('/api/inc/biz/v1/sync')) return ok({total:1,infos:[invoice]});
    if (path.endsWith('/api/inc/biz/v1/get')) return ok({infos:[{ret:{ret:0},info:invoice}]});
    if (path.endsWith('/saveFormData')) {
      const body = JSON.parse(String(init.body));
      assert.equal(String(body.requestId), target); assert.equal(body.formData.formId, formId);
      saves++;
      for (const put of body.formData.dataDetails) {
        const mapping = Object.entries(fields).find(([,f])=> f.fieldId===put.fieldId)![0] as keyof typeof fields;
        const r = rows.find(v=> v.fieldId===put.fieldId && v.dataIndex===(put.dataIndex??null)) ?? row(mapping,put.dataIndex??null);
        if (!rows.includes(r)) rows.push(r);
        r.content = put.content ?? null; r.dataOptions = put.dataOptions ?? [];
        if (mapping === 'departureTime') r.content = put.content + ':00:00';
      }
      if (lose) throw Error('synthetic lost acknowledgement');
      return ok(null);
    }
    assert.fail('unexpected OA route ' + path);
  });
  await runOaAuth('login',context);
  const inspect = async () => await execute('oa.expense.inspect',{targetRequestId:target,expenseType:'home-travel'},context) as {revision:string};
  const linked = await execute('oa.expense.invoice.link', { mode:'invoice-link',expenseType:'home-travel',targetRequestId:target,
    expectedRevision:(await inspect()).revision,invoices:[{infoId:'400',number:'26317000000000000017',date:'2026-06-17',buyer:'单位',
      totalAmount:'6.33',description:'行程过路费用'}] }, {...context,execution:{confirm:true,idempotencyKey:'home-invoice'}}) as {linkedToDraft:boolean};
  assert.equal(linked.linkedToDraft,true);
  const initial = await inspect();
  const input = { targetRequestId:target,expectedRevision:initial.revision,fillApplicantOrganization:true, rows:[{dataIndex:2,departureTime:'2026-11-18 08',transport:'自驾'}],
    finance:{policyConfirmed:true,total:'6.00',rows:[{dataIndex:2,total:'6.00',otherAmount:'6.00',invoiceClaims:[{infoId:'400',amount:'6.00'}]}]},
    paymentFromHistory:true };
  const confirmed = { ...context,execution:{confirm:true,idempotencyKey:'home-fill-test'} };
  type FillResult = Awaited<ReturnType<typeof runHomeFill>>;
  const plan = await execute('operations.prepare',{operation:'oa.expense.home.fill',...input},confirmed) as FillResult;
  assert.equal(saves,1);
  const saved = await execute('operations.apply',{executionId:plan.execution!.executionId,...input},confirmed) as FillResult;
  assert.equal(saved.readback,'live');
  assert.equal(saved.preservedFieldsMatched,true);
  assert.deepEqual(rows.find(r=>r.fieldId===fields.department.fieldId)?.dataOptions, [{optionId:'501',type:'department'}]);
  assert.deepEqual(rows.find(r=>r.fieldId===fields.subcompany.fieldId)?.dataOptions, [{optionId:'601',type:'subcompany'}]);
  assert.equal(rows.find(r=>r.fieldId===fields.paymentAmount.fieldId)?.content,'6.00');
  assert.ok(!saved.missingFields?.includes('申请单位') && saved.missingFields?.some(v=>v.includes('居住地')));
  assert.equal(saved.formUrl,'https://oa.example.invalid/sp/workflow/flowpage/view/100');
  assert.equal(saved.revision,(await inspect()).revision);
  assert.notEqual(saved.revision,initial.revision);
  assert.equal(JSON.stringify(saved).includes('900000000123'),false);
  assert.equal((await runHomeFill('direct',input,confirmed)).readback,'cached');
  assert.equal(saves,2);
  await assert.rejects(runHomeFill('direct',input,{...context,execution:{confirm:true,idempotencyKey:'stale'}}),{code:'OA_HOME_FILL_REVISION_CHANGED'});
  const change={targetRequestId:target,expectedRevision:saved.revision!,rows:[{dataIndex:2,transport:'已确认方式'}]};
  const key={...context,execution:{confirm:true,idempotencyKey:'lost'}};
  const prepared=await runHomeFill('prepare',change,key);
  lose=true;
  await assert.rejects(runHomeFill('apply',change,key,prepared.execution!.executionId));
  assert.equal((await runHomeFill('reconcile',change,context,prepared.execution!.executionId)).readback,'live');
  assert.equal(saves,3);
});

test('更新已知行程后移除本工具旧待补提示并保留用户原备注', () => {
  const old = '原备注；待补：到达时间、交通工具；金额、票据资格及收款信息待核实；不完整草稿，不得提交';
  const target = { ...snapshot, rows: [...snapshot.rows, row('pending', 2, old)] };
  const input = parseHomeFill({ ...base, rows: [{ dataIndex: 2, transport: '自驾' }] });
  const { patch } = inspectHomeFill(target, input, {}, false);
  assert.equal(patch.dataDetails.find(r => r.fieldId === fields.pending.fieldId)?.content, '原备注；草稿进度以本单回执为准');
});

test('已确认经济舱行程按机票票面计算，其他交通方式及相互矛盾的费用分项需先核对', () => {
  const input = parseHomeFill({ ...base, finance:{basis:'eligible-flight',rows:[{dataIndex:2,ticket:{infoId:'400'}}]} });
  const withTransport = (value: string) => ({...snapshot, rows:snapshot.rows.map(r =>
    r.fieldId===fields.transport.fieldId?{...r,content:value}:r)});
  const result = inspectHomeFill(withTransport('飞机'),input,{},false);
  assert.equal(result.patch.dataDetails.find(r=>r.fieldId===fields.totalAmount.fieldId)?.content,'6.33');
  assert.throws(()=>inspectHomeFill(withTransport('自驾'),input,{},false),{code:'OA_HOME_FILL_TARGET_CONFLICT'});
  assert.throws(()=>parseHomeFill({...base,finance:{policyConfirmed:true,total:'7.00',rows:[
    {dataIndex:2,otherAmount:'2.00',lodgingAmount:'50.00',total:'7.00',invoiceClaims:[{infoId:'400',amount:'7.00'}]}]}}),
    {code:'OA_HOME_FILL_INPUT_INVALID'});
});

test('未明确的默认零不能替代真实实报，用户明确零与标准全额均可继续', () => {
  const target = { ...snapshot, rows:[...snapshot.rows.filter(r => r.fieldId !== fields.transport.fieldId),row('claimedInvoiceAmount',3,'0.00')] };
  const fare = (amount?: string) => parseHomeFill({ ...base, finance:{basis:'eligible-rail', rows:[
    {dataIndex:2, ticket:{infoId:'400',...(amount===undefined?{}:{amount})}}]} });
  assert.throws(()=>inspectHomeFill(target,fare(),{},false),{code:'OA_HOME_FILL_CLAIM_AMOUNT_REQUIRED'});
  for (const amount of ['0.00','6.33']) assert.equal(
    inspectHomeFill(target,fare(amount),{},false).patch.dataDetails.find(r=>r.fieldId===fields.totalAmount.fieldId)?.content,amount);
});

test('保留空的 OA 子表占位行和零默认值，有金额但缺票据实体的孤立行须阻止核算', () => {
  const template = {...snapshot, rows:[...snapshot.rows, row('invoice',1,''), row('invoiceAmount',1,'0.00'),
    row('reimbursee',1,''), row('rowTotal',1,'0.00')]};
  const input=parseHomeFill({...base,finance:{policyConfirmed:true,total:'6.00',rows:[
    {dataIndex:2,otherAmount:'6.00',total:'6.00',invoiceClaims:[{infoId:'400',amount:'6.00'}]}]}});
  assert.ok(inspectHomeFill(template,input,{},false).patch.dataDetails.every(c => c.dataIndex !== 1));
  const dirty = {...template,rows:template.rows.map(r=>r.fieldId===fields.invoiceAmount.fieldId && r.dataIndex===1 ? {...r,content:'1.00'}:r)};
  assert.throws(()=>inspectHomeFill(dirty,input,{},false),{code:'OA_HOME_FILL_TARGET_CONFLICT'});
});

test('部分补填后的回执区分财务默认零、明确实报零及可对上的已有正额', () => {
  const financialFields = (target: ExpenseTargetSnapshot, input = parseHomeFill({ ...base, reason: '补正事由' })) =>
    homeFillMissingFields(target, input).filter(label => /发票实报金额|行程合计|报销总额|付款金额/u.test(label));
  function recorded(amount: string): ExpenseTargetSnapshot {
    return { ...snapshot, rows: [...snapshot.rows, row('claimedInvoiceAmount', 3, amount), row('rowTotal', 2, amount),
      row('totalAmount', null, amount), row('payee', 1, '测试收款人'), row('bank', 1, '测试银行'),
      row('account', 1, '900000001111'), row('paymentAmount', 1, amount)] };
  }
  const zeros = recorded('0.00');
  assert.deepEqual(financialFields(zeros), ['第 2 段行程合计', '发票实报金额', '报销总额', '付款金额']);
  const confirmedZero = parseHomeFill({ ...base, finance: { policyConfirmed: true, total: '0.00', rows: [
    { dataIndex: 2, total: '0.00', transportAmount: '0.00', invoiceClaims: [{ infoId: '400', amount: '0.00' }] }] } });
  assert.deepEqual(financialFields(zeros, confirmedZero), []);
  const positive = recorded('6.00');
  assert.deepEqual(financialFields(positive), []);
  const noRow = { ...positive, rows: positive.rows.filter(r => r.fieldId !== fields.rowTotal.fieldId) };
  assert.ok(financialFields(noRow).includes('第 2 段行程合计'));
  const wrongPayment = { ...positive, rows: positive.rows.map(r => r.fieldId === fields.paymentAmount.fieldId ? { ...r, content: '7.00' } : r) };
  assert.ok(financialFields(wrongPayment).includes('付款金额'));
});
