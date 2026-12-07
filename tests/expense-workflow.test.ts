import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import type { Envelope } from '../src/runtime/envelope.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { withOaClient } from '../src/compat/oa-expense/session.js';
import { createToolExecutor } from '../src/mcp-server/operations.js';
import { expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { expenseCompleteFieldMappings as fields } from '../src/compat/oa-expense/expense-complete-form.js';
import { RecoveryError, TrackedExecution, deriveWriteScope, deriveRecoveryBinding, hashWriteInput, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import type { ExpenseWorkflowResult } from '../src/compat/oa-expense/expense-workflow.js';
import { prepareTravelWorkflowDraft } from '../src/compat/oa-expense/expense.js';
import { validateExpenseWorkflowInput } from '../src/compat/oa-expense/expense-workflow-input.js';
import { validateInvoiceLinkMetadata } from '../src/compat/oa-expense/expense-invoice-link-form.js';
import { invoiceAdmissionProtocolHash } from '../src/compat/oa-expense/expense-invoice.js';
import { OaFormReader } from '../src/providers/oa/form.js';
import { snapshotOaAttachments } from '../src/providers/oa/attachments.js';
import { syntheticDocx } from './fixtures/oa/word.js';
import { syntheticOfd } from './fixtures/oa/zip.js';
import { CliError } from '../src/runtime/errors.js';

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
async function fixture(t: TestContext, confirmedNotes?: string) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-expense-workflow-')); t.after(() => rm(home, { recursive: true, force: true }));
  const supportPath = join(home, 'application.pdf'), invoicePath = join(home, 'invoice.pdf');
  const supportBytes = Buffer.from('%PDF-1.7\nSynthetic support original\n%%EOF\n'), invoiceBytes = Buffer.from('%PDF-1.7\nSynthetic invoice original\n%%EOF\n');
  await writeFile(supportPath, supportBytes, { mode: 0o600 }); await writeFile(invoicePath, invoiceBytes, { mode: 0o600 });
  const fact = (value: string): Fact => ({ value, evidence: [{ page: 1, quote: value }] });
  const input = { mode: 'incomplete' as const, travelerName: 'Synthetic reimbursee', applicationDate: '2026-11-08',
    reason: 'Known workflow trip purpose', destination: 'Known trip destination', travelDates: { start: date, end: '2026-05-21' },
    ...(confirmedNotes === undefined ? {} : { confirmedNotes }),
    materials: [{ path: supportPath, kind: 'support' }, { path: invoicePath, kind: 'invoice', sha256: createHash('sha256').update(invoiceBytes).digest('hex'),
      invoice: { format: 'cn-20-digit', currency: 'CNY', number: fact(number), date: fact(date), buyer: fact(buyer), totalAmount: fact('10.00') } }] as Material[] };
  const controls = { existing: false, duplicate: false, used: false, badFacts: false, badLinkFields: false, loseCreate: false, loseSave: false, loseLink: false,
    dropFinalReference: false, mutateSources: false, mutated: false, saveReject: false, savedFactsMismatch: false, invoiceUploadWait: undefined as Promise<void> | undefined,
    invoiceUploadReached: undefined as ((count: number) => void) | undefined, missingPerson: null as 'operator' | 'reimbursee' | null,
    loseVerify: false as boolean | string, unverifiable: false, verificationRejection: null as number | null };
  const rows: Row[] = [], history: { route: string; body: string }[] = [], ordinaryUploads: Buffer[] = [], invoiceUploads: Buffer[] = [], creates: Record<string, unknown>[] = [], links: Row[][] = [];
  const targetRows = new Map<string, Row[]>([[target, rows]]);
  const pool = new Set<string>(), verified = new Set<string>(), uploadMaterials = new Map<string, Material>();
  const invoiceMaterials = () => input.materials.filter(material => material.kind === 'invoice');
  const entityId = (material: Material) => invoiceMaterials().indexOf(material) === 0 ? invoiceId : anotherInvoice;
  const mappings = new Map<string, (typeof fields)[keyof typeof fields]>(Object.values(fields).map(field => [field.fieldId, field]));
  const info = (id: string, original = invoiceMaterials()[id === anotherInvoice ? 1 : 0] ?? invoiceMaterials()[0]!) => ({ id, number: original.invoice!.number.value, comm_info: { pro: { date: original.invoice!.date.value, sreim: controls.used ? '1' : '0', valid: verified.has(id) },
    buyer: { company: controls.badFacts ? 'Wrong synthetic buyer' : original.invoice!.buyer.value }, price: { total: original.invoice!.totalAmount.value, treim: controls.used ? '10.00' : '0', zreim: '0' } }, modify_info: { del: '0' } });
  const raw = (requestId: string) => ({ workflowBaseInfo: { requestId, workflowId: workflow, userId: actor, canEdit: true, flowStatus: { code: '6', desc: '待提交' } },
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
      const query = JSON.parse(body);
      const records = controls.missingPerson === (query.ids ? 'operator' : 'reimbursee') ? []
        : [query.ids ? { id: actor, username: 'Synthetic operator', department: '9007199254740993141' }
          : { id: traveler, username: input.travelerName }];
      return data({ current: 1, pageSize: 100, total: records.length, data: records });
    }
    if (route === '/api/hrm/restful/queryOrg') {
      const id = /"ids":\[(\d+)\]/u.exec(body)?.[1];
      const departmentId = '9007199254740993141', subcompanyId = '9007199254740993142';
      assert.ok(id === departmentId || id === subcompanyId);
      return data({ current: 1, pageSize: 2, total: 1, data: [id === departmentId
        ? { id, type: 'department', subcompanyid: subcompanyId } : { id, type: 'subcompany' }] });
    }
    if (route === '/workflow/v2/getFieldById') return Response.json({ message: { errcode: 0 }, formFields: [...mappings.values()]
      .filter(field => !controls.badLinkFields || field.fieldId !== fields.invoice.fieldId)
      .map(field => ({ id: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: false, delete: false })) });
    if (route === '/api/fna/workflow/core/paService/v1/getWorkflowRequest') {
      if (url.searchParams.get('requestId') === reference) return data({ workflowBaseInfo: { requestId: reference, workflowId: workflow }, formData: { formId: expenseFormId } });
      const requestId = url.searchParams.get('requestId')!; assert.ok(targetRows.has(requestId)); return data(raw(requestId));
    }
    if (route === '/api/file/v2/common/upload') {
      assert.ok(init.body instanceof FormData); const file = init.body.get('file'); assert.ok(file instanceof Blob);
      ordinaryUploads.push(Buffer.from(await file.arrayBuffer()));
      const extName = file.type === 'application/pdf' ? 'pdf' : 'docx';
      return data({ fileid: 'support:file', name: `application.${extName}`, extName });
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
      const ids = controls.existing ? [...new Set([invoiceId, ...(controls.duplicate ? [anotherInvoice] : []), ...pool])] : [...pool];
      return data({ total: ids.length, infos: ids.map(id => info(id)) });
    }
    if (route === '/api/inc/biz/v1/get') return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: info(JSON.parse(body).ids[0]) }] });
    if (route === '/api/inc/file/v1/uploadFileSpilit') {
      assert.ok(init.body instanceof FormData); assert.equal(init.body.get('ocr'), '1'); assert.equal(init.body.get('userid'), actor);
      const file = init.body.get('file'); assert.ok(file instanceof Blob); const bytes = Buffer.from(await file.arrayBuffer()); invoiceUploads.push(bytes);
      const source = invoiceMaterials().find(material => material.sha256 === createHash('sha256').update(bytes).digest('hex')); assert.ok(source);
      const receipt = `invoice:upload:${invoiceUploads.length}`; uploadMaterials.set(receipt, source);
      controls.invoiceUploadReached?.(invoiceUploads.length); await controls.invoiceUploadWait;
      return data({ id: receipt, ids: [receipt], fileType: file.type === 'application/ofd' ? 'ofd' : 'pdf', ocrMap: '{"synthetic":true}' });
    }
    if (route === '/api/inc/biz/v1/ocr') {
      const request = JSON.parse(body); assert.equal(request.userid, actor); const original = uploadMaterials.get(request.image_index); assert.ok(original);
      if (request.is_save === 1) {
        assert.equal(request.is_sync, 1);
        return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: info('0', original) }] });
      }
      assert.equal(request.is_save, 0); assert.equal(Object.hasOwn(request, 'is_sync'), false);
      if (controls.saveReject) return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 2059 }, info: info('0', original) }] });
      const id = entityId(original); pool.add(id);
      if (controls.loseSave) throw Error('Synthetic lost invoice-save receipt');
      return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: { ...info(id, original),
        ...(controls.savedFactsMismatch ? { number: '99999999999999999999' } : {}) } }] });
    }
    if (route === '/sapi/inc/biz/v1/valid') {
      const request = wire(body);
      assert.equal(request.userid, actor);
      assert.equal(request.flag, 100);
      const id = (request.info as { id: string }).id;
      assert.ok(pool.has(id) || controls.existing && id === invoiceId);
      if (controls.verificationRejection !== null) return Response.json({ message: { errcode: controls.verificationRejection } });
      if (!controls.unverifiable) verified.add(id);
      if (controls.loseVerify === true || controls.loseVerify === id) throw Error('Synthetic lost invoice-verification receipt');
      const acknowledgement = info(id);
      acknowledgement.comm_info.pro.valid = true;
      return data({ res_base: { ret: 0 }, info: acknowledgement });
    }
    if (route === '/api/workflow/core/paService/v1/saveFormData') {
      const request = wire(body); assert.equal(request.userid, actor); assert.ok(typeof request.requestId === 'string' && targetRows.has(request.requestId));
      const patch = (request.formData as { dataDetails: Row[] }).dataDetails;
      assert.equal(patch.length, invoiceMaterials().reduce((count, material) => count + (material.claimedAmount === undefined ? 4 : 5), 0));
      assert.ok(patch.every(row => invoiceFields.has(row.fieldId) && typeof row.dataIndex === 'number' && row.dataIndex >= 1 && row.dataIndex <= invoiceMaterials().length));
      invoiceMaterials().forEach((material, index) => assert.deepEqual(patch.find(row => row.fieldId === fields.invoice.fieldId && row.dataIndex === index + 1)!.dataOptions, [{ optionId: entityId(material) }]));
      assert.ok(invoiceMaterials().every(material => verified.has(entityId(material))));
      targetRows.get(request.requestId as string)!.push(...structuredClone(patch)); links.push(structuredClone(patch));
      if (controls.loseLink) throw Error('Synthetic lost link receipt'); return data({});
    }
    throw Error(`Unexpected workflow route ${route}`);
  });
  const configPath = join(home, 'config.json'); await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'workflow',
    profiles: { workflow: { connections: { oa: 'oa' } }, parallel: { connections: { oa: 'oa' } } }, connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      webBaseUrl: 'https://oa-web.example.invalid/portal/',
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
  const writes = () => history.filter(item => /\/common\/upload$|uploadFileSpilit$|\/(?:ocr|valid)$|doCreateRequest$|saveFormData$/.test(item.route));
  return { home, configPath, input, context, controls, rows, targetRows, history, verified, ordinaryUploads, invoiceUploads, creates, links, supportPath, invoicePath, supportBytes, invoiceBytes, direct, prepare, reconcile, call, writes };
}
function assertComplete(f: Awaited<ReturnType<typeof fixture>>, result: ExpenseWorkflowResult) {
  assert.deepEqual(result.oaContext, { environment: 'test', origin: 'https://oa.example.invalid', operatorId: actor, uiVisibilityVerified: false });
  assert.equal(result.formUrl, `https://oa-web.example.invalid/portal/sp/workflow/flowpage/view/${target}`);
  assert.equal(result.workflowComplete, true); assert.equal(result.draftSaved, true); assert.equal(result.invoicesLinkedToDraft, true);
  assert.equal(result.businessComplete, false); assert.equal(result.requestId, target); assert.equal(result.readback, 'live');
  const invoiceMaterials = f.input.materials.filter(material => material.kind === 'invoice'), pending = invoiceMaterials.filter(material => material.claimedAmount === undefined).length;
  assert.deepEqual(result.invoiceInfoIds, invoiceMaterials.map((_, index) => index === 0 ? invoiceId : anotherInvoice));
  assert.equal(result.pendingClaimCount, pending); assert.equal(result.claimAmountsConfirmed, pending === 0);
  assert.equal(result.execution!.status, 'succeeded');
  const hasSupport = f.input.materials.some(material => material.kind === 'support');
  assert.deepEqual(f.ordinaryUploads, hasSupport ? [f.supportBytes] : []);
  if (hasSupport) assert.deepEqual(f.rows.find(row => row.fieldId === fields.attachments.fieldId)!.dataOptions, [{ optionId: 'support:file' }]);
  else assert.equal(f.rows.some(row => row.fieldId === fields.attachments.fieldId), false);
  assert.deepEqual(f.rows.find(row => row.fieldId === fields.invoice.fieldId)!.dataOptions, [{ optionId: invoiceId }]);
  invoiceMaterials.forEach((material, index) => {
    const amount = f.rows.find(row => row.fieldId === fields.invoiceAmount.fieldId && row.dataIndex === index + 1);
    if (material.claimedAmount === undefined) assert.equal(amount, undefined); else assert.equal(amount?.content, material.claimedAmount);
  });
  for (const secret of [TOKEN, PRIVATE, number, buyer]) assert.equal(JSON.stringify(result).includes(secret), false);
}
async function uncertain(promise: Promise<unknown>): Promise<RecoveryError> {
  const value = await promise.then(() => assert.fail('Expected uncertainty instead of workflow success'), error => error as unknown);
  assert.ok(value instanceof RecoveryError); assert.equal(value.exitCode, 11); assert.equal(value.retryable, false); return value;
}

test('an out-of-scope travel binding blocks both draft paths before uploading materials', async t => {
  const f = await fixture(t);
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  config.connections.oa.travelExpense.workflowId = '1284207930540441601';
  await writeFile(f.configPath, JSON.stringify(config));
  const before = f.history.length;
  for (const materials of [f.input.materials, f.input.materials.filter(item => item.kind === 'support')]) {
    await assert.rejects(f.call(operation, { ...f.input, materials }, { confirm: true, idempotencyKey: 'excluded-' + materials.length }),
      { code: 'OA_WORKFLOW_OUT_OF_SCOPE' });
  }
  assert.equal(f.history.length, before);
  assert.equal(f.writes().length, 0);
});

for (const extension of ['pdf', 'ofd']) test(`mixed travel draft uploads Word to attachments and ${extension} to invoice admission`, async t => {
  const f = await fixture(t);
  const path = join(f.home, 'application.docx');
  const word = syntheticDocx();
  await writeFile(path, word);
  f.input.materials[0] = { path, kind: 'support', sha256: createHash('sha256').update(word).digest('hex') };
  const bytes = extension === 'pdf' ? f.invoiceBytes : syntheticOfd();
  const original = f.input.materials[1]!;
  original.path = join(f.home, 'invoice.' + extension);
  original.sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(original.path, bytes);
  const result = await f.direct('mixed-travel');
  assert.equal(result.draftSaved, true);
  assert.equal(result.readback, 'live');
  assert.equal(result.invoicesLinkedToDraft, true);
  const inspected = await f.call('oa.expense.inspect', { targetRequestId: target }) as { revision: string; travelRowIndices: number[] };
  assert.equal(result.revision, inspected.revision);
  assert.deepEqual(result.travelRowIndices, inspected.travelRowIndices);
  assert.deepEqual(result.travelRowIndices, [1]);
  assert.deepEqual(f.ordinaryUploads, [word]);
  assert.deepEqual(f.invoiceUploads, [bytes]);
  assert.equal(JSON.parse(f.history.find(r => r.route.endsWith('/ocr'))!.body).fileTypeStr, extension);
  assert.deepEqual(f.rows.find(row => row.fieldId === fields.attachments.fieldId)?.dataOptions, [{ optionId: 'support:file' }]);
  assert.deepEqual(f.rows.find(row => row.fieldId === fields.invoice.fieldId)?.dataOptions, [{ optionId: invoiceId }]);
  const dispatches = f.writes().length;
  const cached = await f.direct('mixed-travel');
  assert.equal(cached.readback, 'cached'); assert.equal(cached.revision, null); assert.deepEqual(cached.travelRowIndices, []);
  assert.equal(f.writes().length, dispatches);
});

test('OA invoice matching can be called without a draft and fails closed on a mismatched or occupied invoice', async t => {
  const f = await fixture(t);
  const facts = { number, buyer, date, totalAmount: '10.00' };
  assert.deepEqual(await f.call('oa.invoice.match', facts), { status: 'absent', infoId: null, scope: 'operator-visible' });
  f.controls.existing = true;
  assert.deepEqual(await f.call('oa.invoice.match', facts), { status: 'matched', infoId: invoiceId, scope: 'operator-visible' });
  f.controls.badFacts = true;
  await assert.rejects(f.call('oa.invoice.match', facts), { code: 'OA_EXPENSE_INVOICE_FACT_MISMATCH' });
  f.controls.badFacts = false;
  f.controls.used = true;
  await assert.rejects(f.call('oa.invoice.match', facts), { code: 'OA_EXPENSE_INVOICE_IN_USE' });
  assert.deepEqual(f.writes(), []);
});

for (const existing of [false, true]) test(`standard travel OFD admission ${existing ? 'reuses a matching invoice' : 'saves a new invoice'} from its original`, async t => {
  const f = await fixture(t);
  const material = f.input.materials[1]!;
  const bytes = syntheticOfd();
  material.path = join(f.home, 'standard.ofd');
  material.sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(material.path, bytes);
  const draft = await f.call(operation, { ...f.input, materials: [] }, { confirm: true, idempotencyKey: 'ofd-draft' }) as ExpenseWorkflowResult;
  f.controls.existing = existing;
  await assert.rejects(f.call('oa.expense.invoice.save', { targetRequestId: draft.requestId,
    material: { kind: 'invoice', source: 'oa-ocr', path: f.invoicePath, sha256: material.sha256 } }, { dryRun: true }), { code: 'INVALID_INPUT' });
  const save = () => f.call('oa.expense.invoice.save', { targetRequestId: draft.requestId,
    material: { kind: 'invoice', source: 'oa-ocr', path: material.path, sha256: material.sha256 } },
    { confirm: true, idempotencyKey: 'ofd-leaf-save' }) as Promise<{ infoId: string; facts: object; readback: string }>;
  const result = await save();
  assert.equal(result.infoId, invoiceId);
  assert.deepEqual(result.facts, { number, buyer, date, totalAmount: '10.00' });
  assert.deepEqual(f.invoiceUploads, [bytes]);
  assert.deepEqual(f.history.filter(r => r.route.endsWith('/ocr')).map(r => JSON.parse(r.body).is_save), existing ? [1] : [1, 0]);
  const reads = f.history.length;
  assert.equal((await save()).readback, 'cached');
  assert.equal(f.history.length, reads);
});

test('standalone draft preparation refuses support bytes replaced since the Skill checked its materials', async t => {
  const f = await fixture(t);
  const draftInput = { ...f.input, materials: [{ path: f.supportPath, kind: 'support', sha256: createHash('sha256').update(f.supportBytes).digest('hex') }] };
  await writeFile(f.supportPath, f.invoiceBytes);
  await assert.rejects(f.call('operations.prepare', { operation, ...draftInput }, { idempotencyKey: 'changed-support' }),
    { code: 'OA_MATERIAL_SOURCE_MISMATCH' });
  assert.deepEqual(f.history, []);
});

test('invoice-form preflight checks live dedicated fields before the Agent creates any draft or invoice', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call('oa.expense.invoice.preflight', {}), { formId: expenseFormId, workflowId: workflow, invoiceFieldsVerified: true });
  f.controls.badLinkFields = true;
  await assert.rejects(f.call('oa.expense.invoice.preflight', {}), { code: 'OA_EXPENSE_INVOICE_LINK_METADATA_INVALID' });
  assert.deepEqual(f.writes(), []);
});

test('missing travel binding stops invoice-form preflight before credentials or OA requests', async t => {
  const f = await fixture(t);
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  delete config.connections.oa.travelExpense;
  await writeFile(f.configPath, JSON.stringify(config));
  await assert.rejects(execute('oa.expense.invoice.preflight', {}, {
    ...f.context, config: { ...f.context.config, env: { ...f.context.config.env, APP_SECRET: undefined } },
  }), { code: 'OA_EXPENSE_BINDING_REQUIRED', retryable: false });
  assert.deepEqual(f.history, []);
});

for (const [role, hint] of [['operator', /configured OA operator/u], ['reimbursee', /reimbursee/u]] as const) {
  test(`direct MCP expense draft identifies a missing ${role} before dispatch`, async t => {
    const f = await fixture(t);
    f.controls.missingPerson = role;
    const mcp = await createToolExecutor({ config: f.context.config, profile: 'workflow',
      tools: ['oa.person.resolve', 'oa.expense.draft', 'operations.status'], allowWrite: true, fileRoots: [f.home] });
    if (role === 'reimbursee') {
      const lookup = await mcp.call('huaqing_oa_person_resolve', { input: { name: f.input.travelerName } });
      const lookupEnvelope = lookup.structuredContent as Envelope;
      assert.equal(lookupEnvelope.ok, false);
      assert.equal(lookupEnvelope.error.code, 'OA_OPERATOR_NOT_FOUND');
      assert.deepEqual(f.history.map(({ route }) => route), ['/api/hrm/restful/queryEmployee']);
    }
    const idempotencyKey = `missing-${role}`;
    const response = await mcp.call('huaqing_oa_expense_draft', {
      input: { ...f.input, fillApplicantOrganization: true, materials: f.input.materials.filter(material => material.kind === 'support') },
      execution: { confirm: true, idempotencyKey },
    });
    assert.equal(response.isError, true);
    assert.equal(response._meta?.['huaqing/exitCode'], 6);
    const envelope = response.structuredContent as Envelope;
    assert.equal(envelope.ok, false);
    assert.equal(envelope.meta.status, 'failed');
    assert.equal(envelope.data, null);
    assert.equal(envelope.error.code, 'OA_OPERATOR_NOT_FOUND');
    assert.equal(envelope.error.retryable, false);
    assert.match(envelope.error.hint ?? '', hint);
    for (const privateValue of [actor, traveler, f.input.travelerName, PRIVATE]) {
      assert.equal(JSON.stringify(envelope.error).includes(privateValue), false);
    }
    assert.deepEqual(f.writes(), []);
    assert.equal(f.history.some(({ route }) => route.endsWith('/queryOrg') || route.endsWith('/getFieldById')), false);

    const status = await mcp.call('huaqing_operations_status', { input: { operation, idempotencyKey } });
    const statusEnvelope = status.structuredContent as Envelope;
    assert.equal(statusEnvelope.ok, false);
    assert.equal(statusEnvelope.error.code, 'EXECUTION_NOT_FOUND');
  });
}

test('the draft-only MCP allowlist supports expense draft, invoice admission, verification, linking and read-only recovery', async t => {
  const f = await fixture(t);
  const [support, original] = f.input.materials;
  const bytes = Buffer.from('%PDF-1.7\nSynthetic second invoice\n%%EOF\n');
  const fresh = structuredClone(original!);
  fresh.path = join(f.home, 'second-invoice.pdf');
  fresh.sha256 = createHash('sha256').update(bytes).digest('hex');
  fresh.invoice!.number = { value: '12345678901234567891', evidence: [{ page: 1, quote: '12345678901234567891' }] };
  await writeFile(fresh.path, bytes, { mode: 0o600 });
  f.input.materials.push(fresh);
  f.controls.existing = true;

  const operations = ['oa.person.resolve', 'oa.invoice.materials.check', 'oa.expense.invoice.preflight', 'oa.invoice.match', 'oa.expense.draft',
    'oa.expense.inspect', 'oa.expense.invoice.save', 'oa.expense.invoice.verify', 'oa.expense.invoice.link', 'operations.status', 'operations.reconcile'];
  const mcp = await createToolExecutor({ config: f.context.config, profile: 'workflow', tools: operations, allowWrite: true, fileRoots: [f.home] });
  const toolName = (id: string) => `huaqing_${id.replaceAll('.', '_')}`;
  assert.deepEqual((await mcp.list()).map(tool => tool.name).sort(), operations.map(toolName).sort());
  const call = async <T>(id: string, input: object, idempotencyKey?: string, expectedExitCode = 0): Promise<T> => {
    const response = await mcp.call(toolName(id), { input, ...(idempotencyKey ? { execution: { confirm: true, idempotencyKey } } : {}) });
    const envelope = response.structuredContent as Envelope;
    assert.equal(response._meta?.['huaqing/exitCode'], expectedExitCode);
    assert.equal(envelope.ok, expectedExitCode === 0);
    return envelope.data as T;
  };
  const facts = (material: Material) => ({ number: material.invoice!.number.value, date: material.invoice!.date.value,
    buyer: material.invoice!.buyer.value, totalAmount: material.invoice!.totalAmount.value });
  const reimbursee = await call<{ operatorId: string; name: string }>('oa.person.resolve', { name: f.input.travelerName });
  assert.deepEqual(reimbursee, { operatorId: traveler, name: f.input.travelerName });
  assert.deepEqual(f.writes(), []);
  const checked = await call<{ status: string; invoiceCount: number }>('oa.invoice.materials.check', { materials: [
    { ...support, sha256: createHash('sha256').update(f.supportBytes).digest('hex') }, original, fresh,
  ] });
  assert.equal(checked.status, 'consistent');
  assert.equal(checked.invoiceCount, 2);
  await call('oa.expense.invoice.preflight', {});
  const reused = await call('oa.invoice.match', facts(original!));
  assert.deepEqual(reused, { status: 'matched', infoId: invoiceId, scope: 'operator-visible' });
  assert.deepEqual(await call('oa.invoice.match', facts(fresh)), { status: 'absent', infoId: null, scope: 'operator-visible' });
  const draftInput = { ...f.input, materials: [{ ...support, sha256: createHash('sha256').update(f.supportBytes).digest('hex') }] };
  await call('oa.expense.draft', draftInput, undefined, 10);
  assert.equal(f.writes().length, 0);
  const draft = await call<{ requestId: string; draftSaved: boolean; readback: string }>('oa.expense.draft', draftInput, 'task-draft');
  assert.equal(draft.requestId, target);
  assert.equal(draft.draftSaved, true);
  assert.equal(draft.readback, 'live');
  const beforeReplay = f.history.length;
  assert.equal((await call<{ readback: string }>('oa.expense.draft', draftInput, 'task-draft')).readback, 'cached');
  assert.equal(f.history.length, beforeReplay);
  assert.equal(f.invoiceUploads.length, 0);
  assert.equal(f.links.length, 0);

  const inspected = await call<{ revision: string }>('oa.expense.inspect', { targetRequestId: draft.requestId });
  const saveInput = { targetRequestId: target, material: fresh };
  const saved = await call<{ infoId: string; readback: string }>('oa.expense.invoice.save', saveInput, 'task-new-ticket');
  assert.equal(saved.infoId, anotherInvoice);
  assert.equal(saved.readback, 'live');
  assert.equal(f.links.length, 0);

  for (const invoice of [{ ...facts(original!), infoId: invoiceId }, { ...facts(fresh), infoId: saved.infoId }]) {
    const verified = await call<{ authenticityVerified: boolean; readback: string }>('oa.expense.invoice.verify',
      { targetRequestId: target, invoice }, `task-verify-${invoice.infoId}`);
    assert.deepEqual({ verified: verified.authenticityVerified, readback: verified.readback }, { verified: true, readback: 'live' });
  }

  const linkInput = { mode: 'invoice-link', targetRequestId: target, expectedRevision: inspected.revision, invoices: [
    { ...facts(original!), infoId: invoiceId, description: 'Reused original' },
    { ...facts(fresh), infoId: saved.infoId, description: 'New original' },
  ] };
  f.controls.loseLink = true;
  await call('oa.expense.invoice.link', linkInput, 'task-link', 11);
  const before = f.writes().length;
  const status = await call<PublicExecutionSummary>('operations.status', { operation: 'oa.expense.invoice.link', idempotencyKey: 'task-link' });
  assert.equal(status.status, 'uncertain');
  const observed = await call<{ linkedToDraft: boolean; readback: string; pendingClaimCount: number; businessComplete: boolean }>(
    'operations.reconcile', { ...linkInput, executionId: status.executionId });
  assert.deepEqual({ linked: observed.linkedToDraft, readback: observed.readback, pending: observed.pendingClaimCount, complete: observed.businessComplete },
    { linked: true, readback: 'live', pending: 2, complete: false });
  const independentlyRead = await call<{ referencedInvoiceIds: string[] }>('oa.expense.inspect', { targetRequestId: draft.requestId });
  assert.deepEqual(independentlyRead.referencedInvoiceIds, [invoiceId, anotherInvoice]);
  assert.equal(f.writes().length, before);
  assert.equal(f.creates.length, 1);
  assert.equal(f.links.length, 1);
  assert.deepEqual(f.ordinaryUploads, [f.supportBytes]);
  assert.deepEqual(f.invoiceUploads, [bytes]);
  assert.deepEqual(f.rows.filter(row => row.fieldId === fields.invoice.fieldId).map(row => row.dataOptions![0]!.optionId), [invoiceId, anotherInvoice]);
});

/** Reproduce the historical mixed plan formats without the new verification policy. */
async function legacyWorkflow(f: Awaited<ReturnType<typeof fixture>>, key: string, completed?: PublicExecutionSummary,
  lost: false | 'link' | 'save' = false, protocol: 1 | 2 = 1) {
  const input = validateExpenseWorkflowInput(f.input), snapshots = await snapshotOaAttachments(input.materials.map(material => material.path));
  return withOaClient(f.context, async client => {
    const main = await prepareTravelWorkflowDraft(client, { ...input, materials: input.materials.filter(material => material.kind === 'support') }, true);
    const invoiceMetadata = validateInvoiceLinkMetadata(await new OaFormReader({ request: client.request, operator: main.operator, budget: client.budget }).fields({ formId: expenseFormId }));
    const contract = `travel-invoice-workflow-v${protocol}`, targetBinding = client.profile.connection.travelExpense!;
    const version = hashWriteInput({ contract, main: main.fingerprint, invoiceMetadata, target: targetBinding,
      ...(protocol === 2 ? { invoiceProtocolHash: invoiceAdmissionProtocolHash } : {}) });
    const inputHash = hashWriteInput({ contract, input, target: targetBinding, version,
      files: snapshots.map(({ path, name, byteLength, sha256 }) => ({ path, name, byteLength, sha256 })) });
    const scope = deriveWriteScope({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash,
      operatorId: actor, applicationScope: client.scope });
    const prepared = TrackedExecution.prepare(client.state, scope, { operation, operationVersion: version, inputHash, idempotencyKey: key,
      recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash, operatorId: actor }) }).execution;
    if (!completed) return prepared;
    try { return await TrackedExecution.apply(client.state, scope, { operation, operationVersion: version, inputHash, executionId: prepared.executionId }, async tracker => {
      for (const step of completed.steps.filter(step => !step.stepId.endsWith('.authenticity'))) {
        if (protocol === 1 && /^invoice\.[0-9]\.save$/u.test(step.stepId)) {
          const prefix = step.stepId.slice(0, -'save'.length);
          await tracker.step(prefix + 'preview', async () => completed.steps.find(item => item.stepId === prefix + 'upload')!.objectId!);
        }
        await tracker.step(step.stepId, async () => {
          if (lost && step.stepId === (lost === 'link' ? 'workflow-link' : 'invoice.1.save')) throw new CliError('OA_HTTP_ERROR', 'Synthetic v1 lost write.', { exitCode: 5 });
          return step.objectId!;
        }, { primary: step.stepId === 'workflow-create' });
        if (step.stepId === 'workflow-create') client.state.claimExpenseResources(client.scope, prepared.executionId, completed.objectId!,
          [{ kind: 'invoice', resourceKey: hashWriteInput(['invoice', number]) }]);
      }
      client.state.confirmExpenseResources(client.scope, prepared.executionId, completed.objectId!, 'linked');return completed.objectId!;
    }); } catch (error) { assert.ok(error instanceof RecoveryError);return error.summary; }
  });
}

for (const protocol of [1, 2] as const) test(`legacy v${protocol} prepared plans cannot dispatch, while historical cache and status remain readable`, async t => {
  const f = await fixture(t), prepared = await legacyWorkflow(f, 'legacy-prepared', undefined, false, protocol), before = f.history.length;
  await assert.rejects(f.call('operations.apply', { executionId: prepared.executionId, ...f.input }, { confirm: true }), { code: 'OA_EXPENSE_WORKFLOW_PLAN_CHANGED' });
  await assert.rejects(f.direct('legacy-prepared'), { code: 'OA_EXPENSE_WORKFLOW_PLAN_CHANGED' });
  assert.equal(f.history.length, before);
  const current = await f.direct('produce-legacy-readback'), old = await legacyWorkflow(f, 'legacy-success', current.execution!, false, protocol);
  const cachedAt = f.history.length, cached = await f.direct('legacy-success');
  assert.equal(cached.readback, 'cached');assert.equal(cached.workflowComplete, true);assert.deepEqual(cached.execution, old);
  assert.ok(cached.missingFacts.includes('发票验真与最终报销资格待核实'));
  assert.deepEqual(await f.call('operations.status', { executionId: old.executionId }), old);assert.equal(f.history.length, cachedAt);
});

for (const protocol of [1, 2] as const) test(`legacy v${protocol} lost-link executions remain read-only recoverable`, async t => {
  const f = await fixture(t), current = await f.direct('produce-readback'), old = await legacyWorkflow(f, 'legacy-lost-link', current.execution!, 'link', protocol);
  f.verified.clear();
  const before = f.history.length;await uncertain(f.direct('legacy-lost-link'));assert.equal(f.history.length, before);
  const writes = f.writes().length, observed = await f.reconcile(old.executionId);
  assert.equal(observed.workflowComplete, true);assert.equal(observed.execution!.status, 'uncertain');assert.equal(f.writes().length, writes);
  assert.equal(f.creates.length, 1);assert.equal(f.invoiceUploads.length, 1);assert.equal(f.links.length, 1);
  const unknownSave = await legacyWorkflow(f, 'legacy-unknown-save', current.execution!, 'save', protocol), noReplayAt = f.history.length;
  await uncertain(f.direct('legacy-unknown-save'));assert.equal(f.history.length, noReplayAt);
  await uncertain(f.reconcile(unknownSave.executionId));assert.equal(f.writes().length, writes);
});

test('direct save fact mismatch preserves the saved entity but never links or releases it for another key', async t => {
  const f = await fixture(t);f.controls.savedFactsMismatch = true;
  const failed = await uncertain(f.direct('saved-facts-mismatch'));
  assert.equal(failed.summary.failureCode, 'OA_INVOICE_FACT_MISMATCH');
  assert.equal(failed.summary.steps.find(step => step.stepId === 'invoice.1.save')!.objectId, invoiceId);
  assert.equal(failed.summary.steps.some(step => step.stepId === 'invoice.1.verified'), false);assert.equal(f.links.length, 0);
  f.controls.savedFactsMismatch = false;const blocked = await uncertain(f.direct('different-after-mismatch'));
  assert.equal(blocked.summary.failureCode, 'OA_EXPENSE_RESOURCE_CONFLICT');assert.equal(f.invoiceUploads.length, 1);assert.equal(f.links.length, 0);
});

test('one default expense call preserves confirmed notes and unknown trip dates while verifying the final draft and invoice fields', async t => {
  const confirmedNotes = '餐补周一50元、周二100元、周三50元；用车归指定人员';
  const f = await fixture(t, confirmedNotes);
  const { travelDates: _unknown, ...input } = f.input;
  const result = await f.call(operation, input, { confirm: true, idempotencyKey: 'default-once' }) as ExpenseWorkflowResult;
  assertComplete(f, result);
  assert.equal(f.rows.find(row => row.fieldId === fields.note.fieldId)?.content,
    `${confirmedNotes}；本单为不完整草稿，尚未完成报销，不得据此提交`);
  assert.equal(f.rows.find(row => row.fieldId === fields.reason.fieldId)?.content, f.input.reason);
  assert.deepEqual(f.invoiceUploads, [f.invoiceBytes]); assert.equal(f.creates.length, 1); assert.equal(f.links.length, 1);
  assert.deepEqual(f.writes().map(({ route }) => route.split('/').at(-1)),
    ['upload', 'doCreateRequest', 'uploadFileSpilit', 'ocr', 'valid', 'saveFormData']);
  assert.equal(result.execution!.steps.find(step => step.stepId === 'invoice.1.authenticity')?.objectId, invoiceId);
  assert.ok(!result.missingFacts.some(fact => fact.includes('验真')));
  assert.equal(result.execution!.steps.some(step => step.stepId.includes('.preview')), false);
});

test('the same default key returns only its completed workflow cache with zero further HTTP', async t => {
  const f = await fixture(t); assertComplete(f, await f.direct('cached'));
  const before = f.history.length, result = await f.direct('cached');
  assert.equal(result.workflowComplete, true); assert.equal(result.readback, 'cached');
  assert.equal(result.formUrl, `https://oa-web.example.invalid/portal/sp/workflow/flowpage/view/${target}`);
  assert.equal((await f.prepare('cached')).formUrl, null);
  assert.equal(f.history.length, before);
  assert.equal(f.creates.length, 1); assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 1);
});

for (const alreadyVerified of [true, false]) test(`existing invoice reuse ${alreadyVerified ? 'reads saved authenticity' : 'verifies the saved entity'}`, async t => {
  const f = await fixture(t); f.controls.existing = true;
  if (alreadyVerified) f.verified.add(invoiceId);
  assertComplete(f, await f.direct('reuse'));
  assert.equal(f.invoiceUploads.length, 0); assert.ok(!f.history.some(item => /\/ocr$/.test(item.route))); assert.equal(f.links.length, 1);
  assert.equal(f.history.filter(item => item.route.endsWith('/valid')).length, alreadyVerified ? 0 : 1);
});

test('a lost verification receipt can prove a verified but unlinked draft and hand off the exact target without replay', async t => {
  const f = await fixture(t); f.controls.loseVerify = true;
  const failure = await uncertain(f.direct('lost-verification'));
  assert.equal(failure.summary.objectId, target);
  assert.equal(failure.summary.steps.find(step => step.stepId === 'invoice.1.authenticity')?.status, 'uncertain');
  assert.equal(f.links.length, 0);
  const writes = f.writes().length;
  await uncertain(f.direct('lost-verification'));
  const reason = f.rows.find(row => row.fieldId === fields.reason.fieldId)!;
  const originalReason = reason.content;
  assert.ok(originalReason);
  reason.content = 'Changed after draft creation';
  await uncertain(f.reconcile(failure.summary.executionId));
  reason.content = originalReason;
  const observed = await f.reconcile(failure.summary.executionId);
  assert.equal(observed.formUrl, `https://oa-web.example.invalid/portal/sp/workflow/flowpage/view/${target}`);
  assert.deepEqual({ draft: observed.draftSaved, linked: observed.invoicesLinkedToDraft, complete: observed.workflowComplete,
    readback: observed.readback, ids: observed.invoiceInfoIds },
  { draft: true, linked: false, complete: false, readback: 'live', ids: [invoiceId] });
  assert.ok(observed.missingFacts.includes('发票专栏关联待完成'));
  assert.ok(!observed.missingFacts.some(fact => fact.includes('验真')));
  assert.equal(observed.execution!.status, 'uncertain');
  assert.equal(f.writes().length, writes);
  const { revision } = await f.call('oa.expense.inspect', { targetRequestId: target }) as { revision: string };
  const linked = await f.call('oa.expense.invoice.link', { mode: 'invoice-link', targetRequestId: target, expectedRevision: revision,
    invoices: [{ infoId: invoiceId, number, buyer, date, totalAmount: '10.00', description: 'Synthetic trip' }] },
  { idempotencyKey: 'recovered-link', confirm: true }) as { linkedToDraft: boolean };
  assert.equal(linked.linkedToDraft, true);
  assert.equal(f.creates.length, 1);
  assert.equal(f.history.filter(item => item.route.endsWith('/valid')).length, 1);
});

test('a positive verification acknowledgement without stored proof neither links nor releases a claim for another draft', async t => {
  const f = await fixture(t); f.controls.unverifiable = true;
  const failure = await uncertain(f.direct('unverified-entity'));
  assert.equal(f.links.length, 0);
  const writes = f.writes().length;
  await uncertain(f.reconcile(failure.summary.executionId));
  assert.equal(f.writes().length, writes);
  const other = await uncertain(f.direct('unverified-entity-other-target'));
  assert.equal(other.summary.failureCode, 'OA_EXPENSE_RESOURCE_CONFLICT');
  assert.equal(f.history.filter(item => item.route.endsWith('/valid')).length, 1);
});

test('an OA verification quota rejection preserves invoice and draft receipts without linking', async t => {
  const f = await fixture(t); f.controls.verificationRejection = 6022;
  const failure = await uncertain(f.direct('verification-quota'));
  assert.equal(failure.summary.failureCode, 'OA_INVOICE_VERIFICATION_QUOTA');
  assert.equal(failure.summary.objectId, target);
  assert.equal(failure.summary.steps.find(step => step.stepId === 'invoice.1.save')?.objectId, invoiceId);
  assert.equal(f.links.length, 0);
  assert.equal(f.history.filter(item => item.route.endsWith('/valid')).length, 1);
});

test('a lost final link receipt is recovered by the same default operation through read-only final-form observation', async t => {
  const f = await fixture(t); f.controls.loseLink = true;
  const failure = await uncertain(f.direct('lost-link')); assert.equal(failure.summary.objectId, target);
  const before = f.writes().length, observed = await f.reconcile(failure.summary.executionId);
  assert.equal(observed.workflowComplete, true); assert.equal(observed.invoicesLinkedToDraft, true); assert.equal(observed.execution!.status, 'uncertain');
  assert.equal(f.writes().length, before); assert.equal(f.creates.length, 1); assert.equal(f.links.length, 1);
});

test('MCP invokes the same default expense workflow once rather than requiring manual invoice-save or link tools', async t => {
  const f = await fixture(t);
  const executor = await createToolExecutor({ config: f.context.config, profile: 'workflow', tools: [operation], allowWrite: true, fileRoots: [f.home], timeoutMs: 10000 });
  const result = await executor.call('huaqing_oa_expense_draft', { input: f.input, execution: { confirm: true, idempotencyKey: 'mcp-default' } });
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent)); assert.equal(result._meta?.['huaqing/exitCode'], 0);
  const envelope = result.structuredContent as unknown as { ok: boolean; operation: string; data: ExpenseWorkflowResult };
  assert.equal(envelope.ok, true); assert.equal(envelope.operation, operation); assertComplete(f, envelope.data);
});

for (const [control, code] of [['duplicate', 'OA_EXPENSE_INVOICE_NOT_UNIQUE'], ['used', 'OA_EXPENSE_INVOICE_IN_USE'], ['badFacts', 'OA_EXPENSE_INVOICE_FACT_MISMATCH']] as const) {
  test(`default workflow rejects ${control} before any support upload, draft creation or invoice write`, async t => {
    const f = await fixture(t); f.controls.existing = true; f.controls[control] = true;
    await assert.rejects(f.direct(`reject-${control}`), { code });
    assert.equal(f.writes().length, 0); assert.equal(f.creates.length, 0); assert.equal(f.invoiceUploads.length, 0);
  });
}

test('missing source-bound evidence is rejected before any OA request rather than falling back to attachment upload', async t => {
  const f = await fixture(t); f.input.materials[1]!.invoice!.number.evidence = [];
  await assert.rejects(f.direct('missing-evidence')); assert.equal(f.history.length, 0); assert.equal(f.writes().length, 0);
});

test('changed original invoice bytes fail before any OA request or draft creation', async t => {
  const f = await fixture(t); await writeFile(f.invoicePath, '%PDF-1.7\nDifferent invoice bytes\n%%EOF\n');
  await assert.rejects(f.direct('changed-source'), { code: 'OA_MATERIAL_SOURCE_MISMATCH' });
  assert.equal(f.history.length, 0); assert.equal(f.writes().length, 0);
});

test('a lost create receipt cannot start invoice admission or recreate the draft on the same key', async t => {
  const f = await fixture(t); f.controls.loseCreate = true; const failure = await uncertain(f.direct('lost-create'));
  assert.equal(failure.summary.objectId, null); assert.equal(f.creates.length, 1); assert.equal(f.invoiceUploads.length, 0);
  const before = f.history.length; await uncertain(f.direct('lost-create')); assert.equal(f.history.length, before); assert.equal(f.creates.length, 1);
});

test('a lost invoice save receipt retains the created draft but neither relinks nor reuploads on retry or reconcile', async t => {
  const f = await fixture(t); f.controls.loseSave = true; const failure = await uncertain(f.direct('lost-save'));
  assert.equal(failure.summary.objectId, target); assert.equal(f.creates.length, 1); assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 0);
  const before = f.history.length; await uncertain(f.direct('lost-save')); assert.equal(f.history.length, before);
  const writes = f.writes().length; await uncertain(f.reconcile(failure.summary.executionId)); assert.equal(f.writes().length, writes); assert.equal(f.links.length, 0);
});

test('a rejected direct invoice save cannot be presented as a finished default draft workflow', async t => {
  const f = await fixture(t); f.controls.saveReject = true; await uncertain(f.direct('save-reject'));
  assert.equal(f.creates.length, 1); assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 0);
  assert.equal(f.history.filter(item => /\/ocr$/.test(item.route)).length, 1);
});

test('wrong final invoice-component readback is uncertain, and only a subsequent correct readback can observe completion', async t => {
  const f = await fixture(t); f.controls.dropFinalReference = true; const failure = await uncertain(f.direct('wrong-final'));
  assert.equal(f.links.length, 1); assert.equal(failure.summary.objectId, target);
  const before = f.writes().length; await uncertain(f.reconcile(failure.summary.executionId)); assert.equal(f.writes().length, before);
  f.controls.dropFinalReference = false; const observed = await f.reconcile(failure.summary.executionId);
  assert.equal(observed.workflowComplete, true); assert.equal(observed.execution!.status, 'uncertain'); assert.equal(f.writes().length, before);
});

test('default workflow uploads frozen original bytes even when paths change after preflight', async t => {
  const f = await fixture(t); f.controls.mutateSources = true; const result = await f.direct('frozen-sources');
  assertComplete(f, result); assert.equal(f.controls.mutated, true); assert.deepEqual(f.invoiceUploads, [f.invoiceBytes]);
});

test('a confirmed partial claim stays 8.00 instead of being replaced by the 10.00 ticket face amount', async t => {
  const f = await fixture(t); f.input.materials[1]!.claimedAmount = '8.00'; const result = await f.direct('explicit-claim');
  assertComplete(f, result); assert.equal(f.rows.find(row => row.fieldId === fields.invoiceAmount.fieldId)!.content, '8.00');
});

test('invoice-only input creates no ordinary attachments and still completes the same default workflow', async t => {
  const f = await fixture(t); f.input.materials = [f.input.materials[1]!]; const result = await f.direct('invoices-only');
  assertComplete(f, result); assert.equal(f.ordinaryUploads.length, 0); assert.deepEqual(f.invoiceUploads, [f.invoiceBytes]);
});

test('multiple invoices are admitted once each and linked in distinct dedicated subform rows by one default call', async t => {
  const f = await fixture(t), path = join(f.home, 'invoice-two.pdf'), bytes = Buffer.from('%PDF-1.7\nSecond synthetic invoice\n%%EOF\n');
  await writeFile(path, bytes, { mode: 0o600 });
  const second = structuredClone(f.input.materials[1]!); second.path = path; second.sha256 = createHash('sha256').update(bytes).digest('hex');
  second.invoice!.number = { value: '12345678901234567891', evidence: [{ page: 1, quote: '12345678901234567891' }] };
  second.invoice!.totalAmount = { value: '20.00', evidence: [{ page: 1, quote: '20.00' }] }; f.input.materials.push(second);
  const result = await f.direct('two-invoices'); assertComplete(f, result);
  assert.equal(result.invoiceMaterialCount, 2); assert.equal(f.invoiceUploads.length, 2); assert.equal(f.links.length, 1);
  assert.deepEqual(f.history.filter(item => item.route.endsWith('/valid')).map(item => JSON.parse(item.body).info.id), [invoiceId, anotherInvoice]);
  assert.deepEqual(f.rows.filter(row => row.fieldId === fields.invoice.fieldId).map(row => row.dataOptions![0]!.optionId), [invoiceId, anotherInvoice]);
});

test('pre-link reconciliation requires fresh proof for every dispatched invoice verification', async t => {
  const f = await fixture(t), path = join(f.home, 'invoice-two.pdf'), bytes = Buffer.from('%PDF-1.7\nSecond synthetic invoice\n%%EOF\n');
  await writeFile(path, bytes, { mode: 0o600 });
  const second = structuredClone(f.input.materials[1]!);
  second.path = path; second.sha256 = createHash('sha256').update(bytes).digest('hex');
  second.invoice!.number.value = '12345678901234567891';
  second.invoice!.number.evidence[0]!.quote = second.invoice!.number.value;
  f.input.materials.push(second); f.controls.loseVerify = anotherInvoice;
  const failure = await uncertain(f.direct('two-verifications')); assert.equal(f.links.length, 0);
  const writes = f.writes().length;
  f.verified.delete(invoiceId);
  await uncertain(f.reconcile(failure.summary.executionId));
  f.verified.add(invoiceId);
  const observed = await f.reconcile(failure.summary.executionId);
  assert.deepEqual(observed.invoiceInfoIds, [invoiceId, anotherInvoice]);
  assert.equal(observed.invoicesLinkedToDraft, false);
  assert.equal(f.writes().length, writes);
});

test('prepare and apply use the same automatic default workflow while prepare itself has no business writes', async t => {
  const f = await fixture(t), plan = await f.prepare('reviewed-workflow');
  assert.equal(plan.workflowComplete, false); assert.equal(plan.draftSaved, false); assert.equal(plan.execution!.status, 'prepared'); assert.equal(f.writes().length, 0);
  const result = await f.call('operations.apply', { executionId: plan.execution!.executionId, ...f.input }, { confirm: true }) as ExpenseWorkflowResult;
  assertComplete(f, result); assert.equal(f.creates.length, 1); assert.equal(f.links.length, 1);
});

test('successful default workflows reconcile through the final invoice form without reapplying the original material-only draft verifier', async t => {
  const f = await fixture(t), result = await f.direct('observe-success'), before = f.writes().length;
  const observed = await f.reconcile(result.execution!.executionId);
  assert.equal(observed.workflowComplete, true); assert.equal(observed.execution!.status, 'succeeded'); assert.equal(f.writes().length, before);
});

test('two distinct default workflows cannot upload or save the same invoice while its first admission is in flight', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  // Distinct legitimate profiles share the application reservation but keep identity proofs separate.
  await runOaAuth('login', { ...f.context, profile: 'parallel' });
  let release!: () => void, firstReached!: () => void, secondReached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const firstUpload = new Promise<void>(resolve => { firstReached = resolve; });
  const duplicateUpload = new Promise<'duplicate-upload'>(resolve => { secondReached = () => resolve('duplicate-upload'); });
  f.controls.invoiceUploadWait = gate; f.controls.invoiceUploadReached = count => count === 1 ? firstReached() : secondReached();
  const first = f.direct('competing-first'); await firstUpload;
  const second = execute(operation, f.input, { ...f.context, profile: 'parallel', execution: { confirm: true, idempotencyKey: 'competing-second' } });
  try {
    const outcome = await Promise.race([second.then(() => 'unexpected-success' as const, error => error as unknown), duplicateUpload]);
    assert.ok(outcome instanceof RecoveryError, 'The distinct target must be stopped at its local invoice reservation before a second upload.');
    assert.equal(outcome.summary.objectId, secondTarget); assert.equal(f.creates.length, 2); assert.equal(f.invoiceUploads.length, 1);
  } finally { release(); }
  const result = await first; assert.equal(result.workflowComplete, true); assert.equal(result.requestId, target);
  assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 1);
  assert.equal(f.history.filter(item => /\/ocr$/.test(item.route) && JSON.parse(item.body).is_save === 0).length, 1);
});

test('a rejected dispatched save remains unresolved and cannot be bypassed with a different default task key', async t => {
  const f = await fixture(t); f.controls.saveReject = true; const first = await uncertain(f.direct('rejected-first'));
  assert.equal(first.summary.failureCode, 'OA_INVOICE_POLICY_REJECTED');
  assert.equal(f.links.length, 0); f.controls.saveReject = false;
  const second = await uncertain(f.direct('rejected-second'));
  assert.equal(second.summary.failureCode, 'OA_EXPENSE_RESOURCE_CONFLICT');
  assert.equal(second.summary.objectId, secondTarget); assert.equal(f.creates.length, 2);
  assert.equal(f.invoiceUploads.length, 1); assert.equal(f.links.length, 0);
  assert.equal(f.history.filter(item => /\/ocr$/.test(item.route)).length, 1);
});

test('an unknown invoice-save result keeps its invoice reservation and blocks a different target from association', async t => {
  const f = await fixture(t); f.controls.loseSave = true; await uncertain(f.direct('save-first'));
  f.controls.loseSave = false; const failure = await uncertain(f.direct('save-second'));
  assert.equal(failure.summary.objectId, secondTarget); assert.equal(f.creates.length, 2); assert.equal(f.links.length, 0);
  assert.equal(f.invoiceUploads.length, 1);
  assert.equal(f.history.filter(item => /\/ocr$/.test(item.route) && JSON.parse(item.body).is_save === 0).length, 1);
});
