import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { createToolExecutor } from '../src/mcp-server/operations.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import type { ExpenseWorkflowResult } from '../src/compat/oa-expense/expense-workflow.js';

const operation = 'oa.expense.draft';
const actor = '9007199254740993123', traveler = '9007199254740993124', workflow = '9007199254740993125';
const reference = '9007199254740993126', target = '9007199254740993127', secondTarget = '9007199254740993130', invoiceId = '9007199254740993128', anotherInvoice = '9007199254740993129';
const number = '12345678901234567890', buyer = 'Synthetic workflow buyer', date = '2026-05-18';
const TOKEN = 'SYNTHETIC_WORKFLOW_ACCESS', PRIVATE = 'SYNTHETIC_WORKFLOW_UPSTREAM';
const invoiceFields = new Set<string>([fields.invoice.fieldId, fields.invoiceDate.fieldId, fields.invoiceAmount.fieldId, fields.buyer.fieldId, fields.description.fieldId]);
interface Row { fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string; content?: string }[] }
interface Fact { value: string; evidence: { page: number; quote: string }[] }
interface Material { path: string; kind: 'support' | 'invoice'; sha256?: string; invoice?: {
  format: 'cn-20-digit'; currency: 'CNY'; number: Fact; date: Fact; buyer: Fact; totalAmount: Fact;
}; description?: string; claimedAmount?: string }
function wire(body: string): Record<string, unknown> {
  return JSON.parse(body, (key, value, context?: { source?: string }) => ['requestId', 'userid', 'workflowId'].includes(key) && typeof value === 'number' ? context!.source : value);
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-expense-workflow-')); t.after(() => rm(home, { recursive: true, force: true }));
  const supportPath = join(home, 'application.pdf'), invoicePath = join(home, 'invoice.pdf');
  const supportBytes = Buffer.from('%PDF-1.7\nSynthetic support original\n%%EOF\n'), invoiceBytes = Buffer.from('%PDF-1.7\nSynthetic invoice original\n%%EOF\n');
  await writeFile(supportPath, supportBytes, { mode: 0o600 }); await writeFile(invoicePath, invoiceBytes, { mode: 0o600 });
  const fact = (value: string): Fact => ({ value, evidence: [{ page: 1, quote: value }] });
  const input = { mode: 'incomplete' as const, travelerName: 'Synthetic reimbursee', applicationDate: '2026-11-08',
    reason: 'Known workflow trip purpose', destination: 'Known trip destination', travelDates: { start: date, end: '2026-05-21' },
    materials: [{ path: supportPath, kind: 'support' }, { path: invoicePath, kind: 'invoice', sha256: createHash('sha256').update(invoiceBytes).digest('hex'),
      invoice: { format: 'cn-20-digit', currency: 'CNY', number: fact(number), date: fact(date), buyer: fact(buyer), totalAmount: fact('10.00') } }] as Material[] };
  const controls = { existing: false, duplicate: false, used: false, badFacts: false, loseCreate: false, loseSave: false, loseLink: false,
    dropFinalReference: false, mutateSources: false, mutated: false, previewReject: false, targetEditable: true, savedReadbackFailure: false, invoiceUploadWait: undefined as Promise<void> | undefined,
    invoiceUploadReached: undefined as ((count: number) => void) | undefined };
  const rows: Row[] = [], history: { route: string; body: string }[] = [], ordinaryUploads: Buffer[] = [], invoiceUploads: Buffer[] = [], creates: Record<string, unknown>[] = [], links: Row[][] = [];
  const targetRows = new Map<string, Row[]>([[target, rows]]);
  const pool = new Set<string>(), verified = new Set<string>(), uploadMaterials = new Map<string, Material>();
  const invoiceMaterials = () => input.materials.filter(material => material.kind === 'invoice');
  const entityId = (material: Material) => invoiceMaterials().indexOf(material) === 0 ? invoiceId : anotherInvoice;
  const mappings = new Map<string, (typeof fields)[keyof typeof fields]>(Object.values(fields).map(field => [field.fieldId, field]));
  const info = (id: string, original = invoiceMaterials()[id === anotherInvoice ? 1 : 0] ?? invoiceMaterials()[0]!) => ({ id, number: original.invoice!.number.value, comm_info: { pro: { date: original.invoice!.date.value, sreim: controls.used ? '1' : '0', valid: verified.has(id) },
    buyer: { company: controls.badFacts ? 'Wrong synthetic buyer' : original.invoice!.buyer.value }, price: { total: original.invoice!.totalAmount.value, treim: controls.used ? '10.00' : '0', zreim: '0' } }, modify_info: { del: '0' } });
  const raw = (requestId: string) => ({ workflowBaseInfo: { requestId, workflowId: workflow, userId: actor, canEdit: controls.targetEditable, flowStatus: { code: '6', desc: '待提交' } },
    workflowRequestLogs: [], formData: { formId: expenseFormId, module: 'workflow', id: requestId, dataDetails: targetRows.get(requestId)!.map(row => ({ ...structuredClone(row),
      id: `${requestId}${row.fieldId}${row.dataIndex ?? 0}`, rowId: `${requestId}${mappings.get(row.fieldId)?.subFormId === '-1' ? 0 : 1}${row.dataIndex ?? 0}`,
      formData: { id: requestId }, formField: { id: row.fieldId, subFormId: mappings.get(row.fieldId)?.subFormId ?? '-1' },
      ...(controls.dropFinalReference && links.length > 0 && row.fieldId === fields.invoice.fieldId ? { dataOptions: [] } : {}) })) } });
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(address)), route = url.pathname.slice('/papi/openapi'.length), body = typeof init.body === 'string' ? init.body : '';
    history.push({ route, body });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value, private: PRIVATE });
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'SYNTHETIC_WORKFLOW_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken: TOKEN, refreshToken: 'SYNTHETIC_WORKFLOW_REFRESH', expires_in: 7200 });
    if (route === '/api/hrm/restful/queryEmployee') {
      if (controls.mutateSources && !controls.mutated) { controls.mutated = true; await writeFile(supportPath, '%PDF-1.7\nChanged support\n%%EOF\n'); await writeFile(invoicePath, '%PDF-1.7\nChanged invoice\n%%EOF\n'); }
      const query = JSON.parse(body); return data({ current: 1, pageSize: 100, total: 1,
        data: [{ id: query.ids ? actor : traveler, username: query.ids ? 'Synthetic operator' : input.travelerName }] });
    }
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 }, formFields: [...mappings.values()].map(field => ({ id: field.fieldId,
      dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: false, delete: false })) });
    if (route === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') {
      if (url.searchParams.get('requestId') === reference) return data({ workflowBaseInfo: { requestId: reference, workflowId: workflow }, formData: { formId: expenseFormId } });
      const requestId = url.searchParams.get('requestId')!; assert.ok(targetRows.has(requestId)); return data(raw(requestId));
    }
    if (route === '/api/file/v2/common/upload') {
      assert.ok(init.body instanceof FormData); const file = init.body.get('file'); assert.ok(file instanceof Blob);
      ordinaryUploads.push(Buffer.from(await file.arrayBuffer())); return data({ fileid: 'support:file', name: 'application.pdf', extName: 'pdf' });
    }
    if (route === '/api/workflow/core/paService/v1/doCreateRequest') {
      const request = wire(body); assert.equal(request.userid, actor); assert.equal(request.workflowId, workflow); assert.equal(request.isnextflow, 0);
      const requestId = creates.length === 0 ? target : secondTarget; creates.push(request);
      const createdRows = requestId === target ? rows : []; targetRows.set(requestId, createdRows);
      createdRows.push(...structuredClone((request.formData as { dataDetails: Row[] }).dataDetails));
      if (controls.loseCreate) throw Error('Synthetic lost create receipt');
      return Response.json({ message: { errcode: 0, requestId } });
    }
    if (route === '/api/inc/biz/v1/sync') {
      const ids = controls.existing ? [invoiceId, ...(controls.duplicate ? [anotherInvoice] : [])] : [...pool];
      return data({ total: ids.length, infos: ids.map(id => info(id)) });
    }
    if (route === '/api/inc/biz/v1/get' && controls.savedReadbackFailure && pool.size > 0) return Response.json({message:{errcode:4992},data:{}});
    if (route === '/api/inc/biz/v1/get') return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: info(JSON.parse(body).ids[0]) }] });
    if (route === '/sapi/inc/biz/v1/valid') {
      const request = wire(body), { id } = request.info as { id: string };
      assert.equal(request.userid, actor); assert.ok(pool.has(id)); assert.equal(verified.has(id), false);
      verified.add(id);
      return data({ info: info(id) });
    }
    if (route === '/api/inc/file/v1/uploadFileSpilit') {
      assert.ok(init.body instanceof FormData); assert.equal(init.body.get('ocr'), '1'); assert.equal(init.body.get('userid'), actor);
      const file = init.body.get('file'); assert.ok(file instanceof Blob); const bytes = Buffer.from(await file.arrayBuffer()); invoiceUploads.push(bytes);
      const source = invoiceMaterials().find(material => material.sha256 === createHash('sha256').update(bytes).digest('hex')); assert.ok(source);
      const receipt = `invoice:upload:${invoiceUploads.length}`; uploadMaterials.set(receipt, source);
      controls.invoiceUploadReached?.(invoiceUploads.length); await controls.invoiceUploadWait;
      return data({ id: receipt, ids: [receipt], fileType: 'pdf', ocrMap: '{"synthetic":true}' });
    }
    if (route === '/api/inc/biz/v1/ocr') {
      const request = JSON.parse(body); assert.equal(request.userid, actor); const original = uploadMaterials.get(request.image_index); assert.ok(original);
      assert.equal(request.is_save, 0); assert.equal(Object.hasOwn(request, 'is_sync'), false);
      const id = entityId(original); assert.equal(request.is_save, 0);
      if (controls.loseSave) return Response.json({message:{errcode:4991},data:{}});
      pool.add(id);
      return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: info(id, original) }] });
    }
    if (route === '/api/workflow/core/paService/v1/saveFormData') {
      const request = wire(body); assert.equal(request.userid, actor); assert.ok(typeof request.requestId === 'string' && targetRows.has(request.requestId));
      const patch = (request.formData as { dataDetails: Row[] }).dataDetails;
      assert.equal(patch.length, invoiceMaterials().reduce((count, material) => count + (material.claimedAmount === undefined ? 4 : 5), 0));
      assert.ok(patch.every(row => invoiceFields.has(row.fieldId) && typeof row.dataIndex === 'number' && row.dataIndex >= 1 && row.dataIndex <= invoiceMaterials().length));
      invoiceMaterials().forEach((material, index) => assert.deepEqual(patch.find(row => row.fieldId === fields.invoice.fieldId && row.dataIndex === index + 1)!.dataOptions, [{ optionId: entityId(material) }]));
      targetRows.get(request.requestId as string)!.push(...structuredClone(patch)); links.push(structuredClone(patch));
      if (controls.loseLink) throw Error('Synthetic lost link receipt'); return data({});
    }
    throw Error(`Unexpected workflow route ${route}`);
  });
  const configPath = join(home, 'config.json'); await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'workflow',
    profiles: { workflow: { connections: { oa: 'oa' } }, parallel: { connections: { oa: 'oa' } } }, connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'synthetic-workflow-tenant', corpId: 'synthetic-workflow-corp', appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET', operatorId: actor,
      travelExpense: { workflowId: workflow, formId: expenseFormId, bindingRequestId: reference } } } }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 123).toString('base64'), APP_KEY: 'SYNTHETIC_WORKFLOW_KEY', APP_SECRET: 'SYNTHETIC_WORKFLOW_SECRET' } },
    profile: 'workflow', signal: new AbortController().signal, timeoutMs: 10000 };
  await runOaAuth('login', context); history.length = 0;
  const call = (id: string, value: unknown, execution?: ExecutionContext['execution']) => execute(id, value as Record<string, unknown>, { ...context, ...(execution ? { execution } : {}) });
  const direct = (key: string) => call(operation, input, { confirm: true, idempotencyKey: key }) as Promise<ExpenseWorkflowResult>;
  const prepare = (key: string) => call('operations.prepare', { operation, ...input }, { idempotencyKey: key }) as Promise<ExpenseWorkflowResult>;
  const reconcile = (id: string) => call('operations.reconcile', { executionId: id, ...input }) as Promise<ExpenseWorkflowResult>;
  const writes = () => history.filter(item => /\/common\/upload$|uploadFileSpilit$|\/ocr$|doCreateRequest$|saveFormData$/.test(item.route));
  return { home, configPath, input, context, controls, rows, targetRows, history, ordinaryUploads, invoiceUploads, creates, links, supportPath, invoicePath, supportBytes, invoiceBytes, direct, prepare, reconcile, call, writes };
}

// Diagnostic fixture uses synthetic files, identity, session and an in-memory fake OA.
// No trace commands or production materials are executed.
test('leaf admission must not bypass a default workflow unknown-save reservation', async t => {
 const f=await fixture(t);f.controls.loseSave=true;
 const failed=await f.direct('root-unknown-save').then(()=>assert.fail('Expected root failure'),e=>e);
 assert.ok(failed instanceof RecoveryError);assert.equal(failed.summary.failureCode,'OA_BUSINESS_ERROR');
 assert.equal(failed.summary.objectId,target);assert.equal(f.creates.length,1);
 assert.equal(failed.summary.steps.find(s=>s.stepId==='invoice.1.save')?.status,'uncertain');
 const uploadsBefore=f.invoiceUploads.length;
 f.controls.loseSave=false;
 let leafResult:unknown,leafError:unknown;
 try {leafResult=await f.call('oa.expense.invoice.save',{targetRequestId:target,material:f.input.materials[1]}, {confirm:true,idempotencyKey:'different-leaf-key'});}
 catch(error) {leafError=error;}
 assert.equal(f.invoiceUploads.length,uploadsBefore,'A standalone leaf must dispatch zero uploads while the root owns an unknown invoice save');
 assert.ok(leafError instanceof Error && 'code' in leafError);assert.equal(leafError.code,'OA_EXPENSE_RESOURCE_CONFLICT');
});

async function createBase(f: Awaited<ReturnType<typeof fixture>>, key = 'base') {
  const saved = await f.call('oa.expense.draft', { ...f.input, materials: f.input.materials.filter(material => material.kind === 'support') },
    { confirm: true, idempotencyKey: key }) as { requestId: string };
  return saved.requestId;
}
const leafInput = (f: Awaited<ReturnType<typeof fixture>>, requestId = target) => ({ targetRequestId: requestId, material: f.input.materials[1]! });
async function linkAdmitted(f: Awaited<ReturnType<typeof fixture>>, key: string) {
  const invoice = { infoId: invoiceId, number, date, buyer, totalAmount: '10.00' };
  const verified = await f.call('oa.expense.invoice.verify', { targetRequestId: target, invoice },
    { confirm: true, idempotencyKey: `${key}-verify` }) as { authenticityVerified: boolean };
  assert.equal(verified.authenticityVerified, true);
  const inspected = await f.call('oa.expense.inspect', { targetRequestId: target }) as { revision: string };
  return f.call('oa.expense.invoice.link', { mode: 'invoice-link', targetRequestId: target, expectedRevision: inspected.revision,
    invoices: [{ ...invoice, description: f.input.reason }] },
  { confirm: true, idempotencyKey: key }) as Promise<{ linkedToDraft: boolean }>;
}

test('a leaf prepared before the root failure is checked again at apply without uploading', async t => {
  const f = await fixture(t); await createBase(f);
  const prepared = await f.call('operations.prepare', { operation: 'oa.expense.invoice.save', ...leafInput(f) }, { idempotencyKey: 'before-root' }) as { execution: PublicExecutionSummary };
  // A default task creates its distinct target and retains this same invoice after an unknown save.
  f.controls.loseSave = true;
  await f.direct('later-root').then(() => assert.fail('Expected uncertainty'), error => { assert.ok(error instanceof RecoveryError); });
  const uploads = f.invoiceUploads.length;
  await assert.rejects(f.call('operations.apply', { executionId: prepared.execution.executionId, ...leafInput(f) }, { confirm: true }), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.equal(f.invoiceUploads.length, uploads);
  await assert.rejects(f.call('operations.prepare', { operation: 'oa.expense.invoice.save', ...leafInput(f) }, { idempotencyKey: 'new-prepare' }), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.equal(f.invoiceUploads.length, uploads);
});

test('successful leaf admission transfers to same-target invoice link without repeating the upload', async t => {
  const f = await fixture(t); await createBase(f);
  const saved = await f.call('oa.expense.invoice.save', leafInput(f), { confirm: true, idempotencyKey: 'leaf-once' }) as { invoiceSaved: boolean; execution: PublicExecutionSummary };
  assert.equal(saved.invoiceSaved, true); assert.ok(saved.execution.steps.some(step => step.stepId === 'invoice-verified' && step.objectId === invoiceId));
  const before = f.history.length;
  await f.call('oa.expense.invoice.save', leafInput(f), { confirm: true, idempotencyKey: 'leaf-once' });
  assert.equal(f.history.length, before, 'The original successful key remains an offline cache.');
  const linked = await linkAdmitted(f, 'link-after-leaf'); assert.equal(linked.linkedToDraft, true);
  assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 1);
});

test('an earlier saved invoice reconciles read-only after a second invoice takes the draft reservation', async t => {
  const f = await fixture(t);
  await createBase(f);
  const first = leafInput(f);
  const secondBytes = Buffer.from('%PDF-1.7\nSecond synthetic invoice original\n%%EOF\n');
  const secondPath = join(f.home, 'second-invoice.pdf');
  await writeFile(secondPath, secondBytes, { mode: 0o600 });
  const secondNumber = '12345678901234567891';
  const second: Material = { ...first.material, path: secondPath, sha256: createHash('sha256').update(secondBytes).digest('hex'),
    invoice: { ...first.material.invoice!, number: { value: secondNumber, evidence: [{ page: 1, quote: secondNumber }] } } };
  f.input.materials.push(second);
  const save = (value: typeof first, key: string) => f.call('oa.expense.invoice.save', value, { confirm: true, idempotencyKey: key }) as
    Promise<{ infoId: string; execution: PublicExecutionSummary }>;
  const savedFirst = await save(first, 'first-sequential-leaf');
  const savedSecond = await save({ targetRequestId: target, material: second }, 'second-sequential-leaf');
  assert.equal(savedFirst.infoId, invoiceId);
  assert.equal(savedSecond.infoId, anotherInvoice);
  const writes = f.writes().length;
  const reconciled = await f.call('operations.reconcile', { executionId: savedFirst.execution.executionId, ...first }) as { infoId: string; readback: string };
  assert.equal(reconciled.infoId, invoiceId);
  assert.equal(reconciled.readback, 'live');
  await assert.rejects(save(first, 'duplicate-sequential-leaf'), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  assert.equal(f.writes().length, writes);
});

test('two leaf targets in the same application cannot concurrently admit the same absent invoice', { timeout: 10000 }, async t => {
  const f = await fixture(t); await createBase(f, 'base-first'); await createBase(f, 'base-second');
  await runOaAuth('login', { ...f.context, profile: 'parallel' });
  let release!: () => void, reached!: () => void, duplicate!: () => void;
  f.controls.invoiceUploadWait = new Promise<void>(resolve => { release = resolve; });
  const firstUpload = new Promise<void>(resolve => { reached = resolve; });
  const secondUpload = new Promise<'duplicate'>(resolve => { duplicate = () => resolve('duplicate'); });
  f.controls.invoiceUploadReached = count => count === 1 ? reached() : duplicate();
  const first = f.call('oa.expense.invoice.save', leafInput(f), { confirm: true, idempotencyKey: 'first-leaf' }); await firstUpload;
  const second = execute('oa.expense.invoice.save', leafInput(f, secondTarget), { ...f.context, profile: 'parallel', execution: { confirm: true, idempotencyKey: 'second-leaf' } });
  try {
    const outcome = await Promise.race([second.then(() => 'unexpected-success', error => error as unknown), secondUpload]);
    assert.ok(outcome instanceof Error && 'code' in outcome); assert.equal(outcome.code, 'OA_EXPENSE_RESOURCE_CONFLICT');
    assert.equal(f.invoiceUploads.length, 1);
  } finally { release(); }
  const result = await first as { invoiceSaved: boolean }; assert.equal(result.invoiceSaved, true);
  assert.equal(f.invoiceUploads.length, 1);
});

test('an unknown leaf save blocks a new key and the default entry for the same invoice', async t => {
  const f = await fixture(t); await createBase(f); f.controls.loseSave = true;
  await f.call('oa.expense.invoice.save', leafInput(f), { confirm: true, idempotencyKey: 'unknown-leaf' })
    .then(() => assert.fail('Expected uncertainty'), error => { assert.ok(error instanceof RecoveryError); });
  const uploads = f.invoiceUploads.length;
  await assert.rejects(f.call('oa.expense.invoice.save', leafInput(f), { confirm: true, idempotencyKey: 'different-leaf' }), { code: 'OA_EXPENSE_RESOURCE_CONFLICT' });
  await f.direct('new-default').then(() => assert.fail('Expected protected invoice'), error => { assert.ok(error instanceof RecoveryError); assert.equal(error.summary.failureCode, 'OA_EXPENSE_RESOURCE_CONFLICT'); });
  assert.equal(f.invoiceUploads.length, uploads);
});


test('a known saved leaf ID can reconcile read-only and then hand off to the invoice link', async t => {
 const f=await fixture(t);await createBase(f);f.controls.savedReadbackFailure=true;
 const failed=await f.call('oa.expense.invoice.save',leafInput(f),{confirm:true,idempotencyKey:'saved-readback-fails'})
   .then(()=>assert.fail('Expected unresolved readback'),error=>error);
 assert.ok(failed instanceof RecoveryError);assert.equal(failed.summary.objectId,invoiceId);
 const before=f.writes().length;f.controls.savedReadbackFailure=false;
 const reconciled=await f.call('operations.reconcile',{executionId:failed.summary.executionId,...leafInput(f)}) as {invoiceSaved:boolean;execution:PublicExecutionSummary};
 assert.equal(reconciled.invoiceSaved,true);assert.equal(reconciled.execution.status,'uncertain');
 assert.ok(reconciled.execution.steps.some(step=>step.stepId==='invoice-verified'&&step.objectId===invoiceId));
 assert.equal(f.writes().length,before,'Reconciliation issues only bounded reads.');
 assert.equal((await linkAdmitted(f,'link-after-positive-readback')).linkedToDraft,true);
 assert.equal(f.invoiceUploads.length,1);
});

test('a leaf that fails target revalidation before dispatch releases its reservation for a corrected task', async t => {
 const f=await fixture(t);await createBase(f);
 const prepared=await f.call('operations.prepare',{operation:'oa.expense.invoice.save',...leafInput(f)},{idempotencyKey:'before-target-change'}) as {execution:PublicExecutionSummary};
 f.controls.targetEditable=false;
 await assert.rejects(f.call('operations.apply',{executionId:prepared.execution.executionId,...leafInput(f)},{confirm:true}),{code:'OA_EXPENSE_INVOICE_TARGET_INVALID'});
 assert.equal(f.invoiceUploads.length,0);
 f.controls.targetEditable=true;
 const saved=await f.call('oa.expense.invoice.save',leafInput(f),{confirm:true,idempotencyKey:'corrected-leaf'}) as {invoiceSaved:boolean};
 assert.equal(saved.invoiceSaved,true);assert.equal(f.invoiceUploads.length,1);
});
