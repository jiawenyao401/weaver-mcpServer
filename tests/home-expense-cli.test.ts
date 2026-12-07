import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import fixture from './fixtures/oa/home-travel-draft.json' with { type: 'json' };
import { syntheticOfd } from './fixtures/oa/zip.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { CliError } from '../src/runtime/errors.js';
import { deriveRecoveryBinding, hashWriteInput, RecoveryError, TrackedExecution, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import { expenseFieldMappings, expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import type { ExpenseDraftResult as OaDraftResult } from '../src/compat/oa-expense/draft-result.js';
import type { inspectExpenseTarget } from '../src/compat/oa-expense/expense-complete.js';
import { homeExpenseFieldMappings, validateHomeExpenseInput, validateHomeExpenseMetadata } from '../src/compat/oa-expense/home-expense-form.js';
import { snapshotOaDocuments } from '../src/providers/oa/attachments.js';
import { oaWriteScope, withOaClient } from '../src/providers/oa/session.js';

const operation = 'oa.expense.home.draft';
const operatorId = '9007199254740993123', reimburseeId = '9007199254740993124';
const referenceId = '9007199254740993191', requestId = '9007199254740993192', travelReferenceId = '9007199254740993193';
const homeFormId = fixture.template.formId, homeWorkflowId = fixture.template.workflowId;
const toll = { id: '701', number: '26317000000000000017', date: '2026-06-17', buyer: '合成购方', totalAmount: '6.33' };
interface FormCell { fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string }[] }
const secrets = ['HOME_KEY_CANARY', 'HOME_SECRET_CANARY', 'HOME_ACCESS_CANARY', 'HOME_REFRESH_CANARY', 'HOME_CODE_CANARY', 'PRIVATE_HOME_BODY_CANARY', Buffer.alloc(32, 81).toString('base64')];
const raw = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
function safe(value: unknown): void {
  const output = JSON.stringify(value);
  for (const secret of secrets) assert.equal(output.includes(secret), false, 'Public result leaked a credential or upstream body');
}
async function rejected(action: Promise<unknown>, expected: string): Promise<CliError> {
  try { await action; assert.fail('Expected the public operation to reject'); }
  catch (error) {
    assert.ok(error instanceof CliError); safe({ ...error, message: error.message });
    assert.equal(error.code, expected); return error;
  }
}

async function setup(t: TestContext, legacyMaterials = false, invoiceFiles: Record<string, typeof toll> = { 'outbound.pdf': toll, 'return.pdf': toll }) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-home-public-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json'), files = [join(directory, 'outbound.pdf'), join(directory, 'return.pdf')];
  await Promise.all(files.map((path, index) => writeFile(path, `%PDF-1.7\nSynthetic home material ${index}\n%%EOF\n`, { mode: 0o600 })));
  const input = { ...structuredClone(fixture.input), materials: fixture.input.materials.map((item, index) => ({ ...item,
    kind: legacyMaterials ? item.kind : 'support', path: files[index]! })) };
  const connection = { provider: 'oa', environment: 'test', baseUrl: 'https://home.example.invalid/papi/openapi', tenantKey: 'fixture', corpId: 'fixture',
    operatorId, appKeyRef: 'env:FIXTURE_HOME_KEY', appSecretRef: 'env:FIXTURE_HOME_SECRET',
    homeTravelExpense: { workflowId: homeWorkflowId, formId: homeFormId, bindingRequestId: referenceId } as {
      workflowId: string; formId: string; bindingRequestId?: string; bindingVerification?: 'creatable-workflow';
    },
    travelExpense: { workflowId: '9007199254740993194', formId: expenseFormId, bindingRequestId: travelReferenceId } };
  const saveConfig = () => writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'test', profiles: { test: { connections: { oa: 'oa' } } }, connections: { oa: connection } }), { mode: 0o600 });
  await saveConfig();
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(directory, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: secrets[6]!,
    FIXTURE_HOME_KEY: secrets[0]!, FIXTURE_HOME_SECRET: secrets[1]! } }, signal: new AbortController().signal, timeoutMs: 3000 };
  const history: { url: URL; method: string; body: string; parts?: FormData }[] = [];
  const controls = { loseCreate: false, readbackMismatch: false, wrongReference: false, metadataRevision: false,
    creatable: true, duplicateCreatable: false, mismatchedCreatableForm: false, includeEditability: true,
    applicantDepartment: null as string | null, invalidOrganization: false, existingInvoice: false, multiInvoiceScan: false };
  let uploadCount = 0, saved: Record<string, unknown> | undefined;
  const invoiceById = new Map(Object.values(invoiceFiles).map(item => [item.id, item]));
  const admitted = new Set<string>(), authentic = new Set<string>(), linked = new Set<string>();
  const available = (id: string) => admitted.has(id) || controls.existingInvoice;
  const invoice = (item: typeof toll) => ({ id: item.id, number: item.number, modify_info: { del: '0' }, comm_info: {
    pro: { date: item.date, valid: authentic.has(item.id), sreim: linked.has(item.id) ? '1' : '0' }, buyer: { company: item.buyer },
    price: { total: item.totalAmount, treim: linked.has(item.id) ? item.totalAmount : '0', zreim: '0' },
  } });
  t.mock.method(globalThis, 'fetch', async (source: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(source)); assert.equal(url.hostname, 'home.example.invalid');
    const body = typeof options?.body === 'string' ? options.body : '';
    history.push({ url, body, method: options?.method ?? 'GET', ...(options?.body instanceof FormData ? { parts: options.body } : {}) });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value, private: secrets[5] });
    if (url.pathname.endsWith('/authorize')) return Response.json({ errcode: 0, code: secrets[4] });
    if (url.pathname.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: secrets[2], refreshToken: secrets[3], expires_in: 7200 });
    if (url.pathname.endsWith('/uploadFileSpilit')) {
      assert.ok(options?.body instanceof FormData);
      assert.equal(options.body.get('access_token'), secrets[2]);
      const file = options.body.get('file'); assert.ok(file instanceof File);
      const item = invoiceFiles[file.name]; assert.ok(item);
      const id = 'upload:' + item.id;
      return data({ id, ids: [id], fileType: file.type === 'application/ofd' ? 'ofd' : 'pdf', ocrMap: '{}' });
    }
    if (url.pathname.endsWith('/ocr')) {
      const request = JSON.parse(body); assert.equal(request.access_token, secrets[2]);
      const item = invoiceById.get(String(request.image_index).replace(/^upload:/u, '')); assert.ok(item);
      if (request.is_save === 1) {
        const preview = { ret: { ret: 0 }, info: { ...invoice(item), id: '799' } };
        return data({ res_base: { ret: 0 }, infos: controls.multiInvoiceScan ? [preview, preview] : [preview] });
      }
      assert.equal(request.is_save, 0); assert.equal(available(item.id), false); admitted.add(item.id);
      return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: invoice(item) }] });
    }
    if (url.pathname.endsWith('/valid')) {
      const request = JSON.parse(body); assert.equal(request.access_token, secrets[2]);
      const item = invoiceById.get(String(request.info.id)); assert.ok(item && available(item.id));
      authentic.add(item.id); return data({ info: invoice(item) });
    }
    assert.equal(url.searchParams.get('access_token'), secrets[2]);
    if (url.pathname.endsWith('/api/inc/biz/v1/sync')) {
      const { content } = JSON.parse(body);
      const infos = [...invoiceById.values()].filter(item => available(item.id) && item.number === content).map(invoice);
      return data({ total: infos.length, infos });
    }
    if (url.pathname.endsWith('/api/inc/biz/v1/get')) {
      const { ids } = JSON.parse(body); assert.equal(ids.length, 1);
      const item = invoiceById.get(ids[0]); assert.ok(item && available(item.id));
      return data({ res_base: { ret: 0 }, infos: [{ ret: { ret: 0 }, info: invoice(item) }] });
    }
    if (url.pathname.endsWith('/queryEmployee')) {
      const query = JSON.parse(body) as { ids?: unknown };
      const applicant = query.ids && body.includes(operatorId);
      return data({ current: 1, pageSize: 100, total: 1, data: [{ id: applicant ? operatorId : reimburseeId,
        username: applicant ? '合成操作者甲' : input.reimburseeName,
        department: applicant ? controls.applicantDepartment : '8532', private: secrets[5] }] });
    }
    if (url.pathname.endsWith('/queryOrg')) {
      const [requested] = (JSON.parse(body) as { ids: number[] }).ids;
      assert.ok(requested === 8531 || requested === 8611);
      const row = requested === 8531 ? { id: '8531', type: 'department', subcompanyid: '8611' }
        : { id: '8611', type: controls.invalidOrganization ? 'department' : 'subcompany' };
      return data({ current: 1, pageSize: 2, total: 1, data: [row] });
    }
    if (url.pathname.endsWith('/getCreateWorkflowList')) {
      assert.equal(JSON.parse(body).wfpCode, 1);
      const entry = { id: raw(homeWorkflowId), formId: raw(controls.mismatchedCreatableForm ? expenseFormId : homeFormId),
        curAccountCreateAble: controls.creatable };
      return data(controls.duplicateCreatable ? [entry, entry] : [entry]);
    }
    if (url.pathname.endsWith('/getFieldById')) {
      const fields = url.searchParams.get('id') === homeFormId ? fixture.metadata.fields : Object.values(expenseFieldMappings).map(field => ({ ...field, required: false, deleted: false }));
      const revision = controls.metadataRevision ? [{ fieldId: '9007199254740993195', dataKey: 'newOptionalField', componentKey: 'Text', subFormId: '-1', required: false, deleted: false }] : [];
      return Response.json({ message: { errcode: 0 }, private: secrets[5], formFields: [...fields, ...revision].map(field => ({ id: raw(field.fieldId), dataKey: field.dataKey,
        componentKey: field.componentKey, subFormId: field.subFormId === '-1' ? -1 : raw(field.subFormId), required: field.required, delete: field.deleted })) });
    }
    if (url.pathname.endsWith('/upload')) return data({ fileid: `fixture-home:${++uploadCount}`, name: `home-${uploadCount}.pdf`, extName: 'pdf' });
    if (url.pathname.endsWith('/doCreateRequest')) {
      saved = JSON.parse(body) as Record<string, unknown>;
      if (controls.loseCreate) throw new TypeError(secrets[5]);
      return Response.json({ message: { errcode: 0, requestId: raw(requestId) }, private: secrets[5] });
    }
    if (url.pathname.endsWith('/saveFormData')) {
      assert.ok(saved?.formData);
      assert.ok(body.includes('"requestId":' + requestId)); assert.ok(body.includes('"userid":' + operatorId));
      const { formData } = JSON.parse(body) as { formData: { formId: string; dataDetails: FormCell[] } };
      assert.equal(formData.formId, homeFormId);
      const { dataDetails } = saved.formData as { dataDetails: FormCell[] };
      for (const cell of formData.dataDetails) {
        const old = dataDetails.findIndex(row => row.fieldId === cell.fieldId && row.dataIndex === cell.dataIndex);
        if (old < 0) dataDetails.push(cell); else dataDetails[old] = cell;
        if (cell.fieldId === '1261538251147984899' && cell.dataOptions?.[0]) linked.add(cell.dataOptions[0].optionId);
      }
      return data(null);
    }
    if (url.pathname.endsWith('/getWorkflowRequest')) {
      const target = url.searchParams.get('requestId');
      if (target === referenceId || target === travelReferenceId) return data({ workflowBaseInfo: { requestId: raw(target), workflowId: raw(target === referenceId ? homeWorkflowId : connection.travelExpense.workflowId) },
        formData: { form: { id: controls.wrongReference ? expenseFormId : target === referenceId ? homeFormId : expenseFormId } } });
      assert.equal(target, requestId);
      const form = saved?.formData as { formId: string; dataDetails: FormCell[] };
      return data({ workflowBaseInfo: { requestId: raw(requestId), workflowId: raw(homeWorkflowId), userId: controls.readbackMismatch ? reimburseeId : operatorId,
        ...(controls.includeEditability && { canEdit: true }), flowStatus: { code: '6', desc: '待提交' } }, formData: { ...form, id: requestId,
          dataDetails: form.dataDetails.map(row => ({ ...row, subFormId: fixture.metadata.fields.find(field => field.fieldId === row.fieldId)!.subFormId })),
        }, workflowRequestLogs: [] });
    }
    assert.fail('Unexpected route; the synthetic fetch never falls through to real HTTP');
  });
  async function run(id: string, business: Record<string, unknown>, execution?: ExecutionContext['execution']) {
    const value = await execute(id, business, { ...context, ...(execution ? { execution } : {}) }); safe(value); return value;
  }
  const count = (suffix: string) => history.filter(row => row.url.pathname.endsWith(suffix)).length;
  const prepare = (key: string) => run('operations.prepare', { ...input, operation }, { idempotencyKey: key }) as Promise<OaDraftResult>;
  const apply = (executionId: string) => run('operations.apply', { ...input, executionId }, { confirm: true }) as Promise<OaDraftResult>;
  const direct = (key: string) => run(operation, input, { confirm: true, idempotencyKey: key }) as Promise<OaDraftResult>;
  const reconcile = (executionId: string) => run('operations.reconcile', { ...input, executionId }) as Promise<OaDraftResult>;
  return { directory, input, connection, saveConfig, context, history, controls, run, count, prepare, apply, direct, reconcile,
    login: () => run('auth.login', {}), saved: () => saved };
}

async function scannedInvoice(path: string) {
  return { path, kind: 'invoice', source: 'oa-ocr', sha256: createHash('sha256').update(await readFile(path)).digest('hex') };
}
interface ScannedInvoiceResult {
  source: string; facts: Omit<typeof toll, 'id'> | null; infoId: string; reusedExisting: boolean;
  execution: PublicExecutionSummary; invoiceSaved: boolean; readback: string;
}
for (const extension of ['pdf', 'ofd']) test(`a scanned ${extension} toll receipt completes one home draft through OA recognition, verification and split payment`, async t => {
  const filename = 'return.' + extension;
  const f = await setup(t, false, { [filename]: toll }); f.controls.applicantDepartment = '8531';
  Object.assign(f.connection, { webBaseUrl: 'https://home.example.invalid' }); await f.saveConfig(); await f.login();
  const confirmed = (idempotencyKey: string) => ({ confirm: true, idempotencyKey });
  const draftInput = { ...f.input, trips: [{ ...f.input.trips[0]!, transport: '自驾' }], materials: [] };
  const create = () => f.run(operation, draftInput, confirmed('one-home-draft')) as Promise<OaDraftResult>;
  const created = await create(); assert.equal(created.requestId, requestId); assert.ok(created.formUrl);
  const target = { expenseType: 'home-travel', targetRequestId: created.requestId };
  const inspect = () => f.run('oa.expense.inspect', target) as Promise<{ revision: string; travelRowIndices: number[]; referencedInvoiceIds: string[] }>;
  const initial = await inspect();
  assert.equal(created.revision, initial.revision);
  assert.deepEqual(created.travelRowIndices, [1]);
  assert.deepEqual(created.travelRowIndices, initial.travelRowIndices);
  const path = join(f.directory, filename);
  if (extension === 'ofd') await writeFile(path, syntheticOfd());
  const material = await scannedInvoice(path);
  const save = () => f.run('oa.expense.invoice.save', { ...target, material }, confirmed('one-home-invoice')) as Promise<ScannedInvoiceResult>;
  const saved = await save(); assert.equal(saved.infoId, toll.id); assert.ok(saved.invoiceSaved);
  assert.equal(saved.source, 'oa-ocr'); assert.equal(saved.reusedExisting, false); assert.equal(saved.readback, 'live');
  const { id: _entity, ...expectedFacts } = toll;
  assert.deepEqual(saved.facts, expectedFacts);
  const admission = f.history.filter(r => r.url.pathname.includes('/api/inc/'));
  const phases = admission.map(r => r.url.pathname.endsWith('/ocr') ? 'ocr-' + JSON.parse(r.body).is_save : r.url.pathname.split('/').at(-1));
  assert.ok(admission.filter(r => r.url.pathname.endsWith('/ocr')).every(r => JSON.parse(r.body).fileTypeStr === extension));
  const upload = phases.indexOf('uploadFileSpilit'), preview = phases.indexOf('ocr-1'), persistence = phases.indexOf('ocr-0');
  assert.ok(upload >= 0 && preview > upload && persistence > preview);
  assert.ok(phases.slice(preview + 1, persistence).includes('sync'));
  assert.ok(phases.slice(persistence + 1).includes('get') && phases.slice(persistence + 1).includes('sync'));
  const invoice = { infoId: saved.infoId, ...saved.facts };
  const verify = () => f.run('oa.expense.invoice.verify', { ...target, invoice }, confirmed('one-home-verification')) as Promise<{ authenticityVerified: boolean; readback: string }>;
  assert.equal((await verify()).authenticityVerified, true);
  const linkInput = { ...target, mode: 'invoice-link', expectedRevision: created.revision,
    invoices: [{ ...invoice, description: '本段通行费' }] };
  const link = () => f.run('oa.expense.invoice.link', linkInput, confirmed('one-home-link')) as Promise<{ formUrl: string; readback: string; revision: string }>;
  const linked = await link();
  assert.equal(linked.formUrl, created.formUrl);
  const fillInput = { targetRequestId: target.targetRequestId, expectedRevision: linked.revision, finance: {
    policyConfirmed: true, total: '6.33', rows: [{ dataIndex: 1, otherAmount: '6.33', total: '6.33', invoiceClaims: [{ infoId: saved.infoId, amount: '6.33' }] }],
  }, payments: [
    { payee: f.input.reimburseeName, bank: '合成银行', account: '900000001234', amount: '4.00' },
    { payee: '第二收款人', bank: '第二银行', account: '900000001235', amount: '2.33' },
  ] };
  const fill = () => f.run('oa.expense.home.fill', fillInput, confirmed('one-home-payment')) as Promise<{ formUrl: string; readback: string; revision: string; missingFields: string[] }>;
  const finished = await fill();
  assert.equal(finished.readback, 'live'); assert.equal(finished.formUrl, created.formUrl);
  assert.equal(finished.revision, (await inspect()).revision); assert.deepEqual(finished.missingFields, []);
  const { dataDetails } = f.saved()!.formData as { dataDetails: FormCell[] };
  const cell = (id: string, index?: number) => dataDetails.find(row => row.fieldId === id && row.dataIndex === index);
  assert.equal(cell('1261546892588630022')?.dataOptions?.[0]?.optionId, '8611');
  assert.equal(cell('1253331513746121565')?.dataOptions?.[0]?.optionId, '8531');
  assert.equal(cell('1261538251147984899', 1)?.dataOptions?.[0]?.optionId, saved.infoId);
  for (const field of ['1261538251147984901', '1271869477153382401', '1253331513746121583', '1253331513746121584'])
    assert.equal(cell(field, 1)?.content, '6.33');
  assert.equal(cell('1253331513746121570')?.content, '6.33');
  for (const [index, payment] of fillInput.payments.entries()) {
    assert.equal(cell(homeExpenseFieldMappings.payee.fieldId, index + 1)?.content, payment.payee);
    assert.equal(cell(homeExpenseFieldMappings.account.fieldId, index + 1)?.content, payment.account);
    assert.equal(cell(homeExpenseFieldMappings.paymentAmount.fieldId, index + 1)?.content, payment.amount);
    assert.ok(!JSON.stringify(finished).includes(payment.account));
  }
  assert.equal(cell('1253331513746121575', 1)?.content, '自驾');
  const count = f.history.length;
  const cachedDraft = await create();
  assert.equal(cachedDraft.revision, null);
  assert.deepEqual(cachedDraft.travelRowIndices, []);
  const cachedSave = await save(); assert.equal(cachedSave.readback, 'cached'); assert.equal(cachedSave.facts, null);
  for (const repeat of [create, verify, link, fill]) assert.equal((await repeat()).readback, 'cached');
  assert.equal(f.history.length, count);
  const recovered = await f.run('operations.reconcile', { ...target, material, executionId: saved.execution.executionId }) as ScannedInvoiceResult;
  assert.equal(recovered.readback, 'live'); assert.deepEqual(recovered.facts, saved.facts); assert.equal(recovered.infoId, saved.infoId);
  for (const endpoint of ['/doCreateRequest', '/uploadFileSpilit', '/valid']) assert.equal(f.count(endpoint), 1);
  assert.equal(f.count('/ocr'), 2);
  assert.equal(f.count('/saveFormData'), 2); assert.equal(f.count('/submitRequest'), 0);
});

test('one rail trip with a ticket, change fee and cancellation fee hands off an incomplete draft and resumes it', async t => {
  const originals = [
    { filename: 'ticket.pdf', description: '火车票', id: '711', number: '26317000000000000011', totalAmount: '40.00' },
    { filename: 'change.pdf', description: '改签费', id: '712', number: '26317000000000000012', totalAmount: '4.00' },
    { filename: 'cancellation.pdf', description: '退票费', id: '713', number: '26317000000000000013', totalAmount: '2.50' },
  ];
  const f = await setup(t, false, Object.fromEntries(originals.map(item => [item.filename, { ...toll, ...item }])));
  f.controls.applicantDepartment = '8531';
  delete f.connection.homeTravelExpense.bindingRequestId;
  f.connection.homeTravelExpense.bindingVerification = 'creatable-workflow';
  Object.assign(f.connection, { webBaseUrl: 'https://home.example.invalid' }); await f.saveConfig(); await f.login();
  const confirmed = (idempotencyKey: string) => ({ confirm: true, idempotencyKey });
  const { arrivalTime, ...trip } = f.input.trips[0]!;
  const draft = await f.run(operation, { ...f.input, trips: [{ ...trip, transport: '火车T123硬座', documentCount: 3 }], materials: [] },
    confirmed('rail-draft')) as OaDraftResult;
  assert.equal(draft.requestId, requestId); assert.ok(draft.formUrl && draft.revision);
  const target = { expenseType: 'home-travel', targetRequestId: requestId };
  const invoices = [];
  for (const item of originals) {
    const path = join(f.directory, item.filename);
    await writeFile(path, '%PDF-1.7\nSynthetic ' + item.filename + '\n%%EOF\n');
    const saved = await f.run('oa.expense.invoice.save', { ...target, material: await scannedInvoice(path) }, confirmed('save-' + item.id)) as ScannedInvoiceResult;
    assert.equal(saved.infoId, item.id); assert.equal(saved.facts?.number, item.number);
    const invoice = { infoId: saved.infoId, ...saved.facts! };
    const verified = await f.run('oa.expense.invoice.verify', { ...target, invoice }, confirmed('verify-' + item.id)) as { authenticityVerified: boolean };
    assert.ok(verified.authenticityVerified);
    invoices.push({ ...invoice, description: item.description });
  }
  const linked = await f.run('oa.expense.invoice.link', { ...target, expectedRevision: draft.revision, mode: 'invoice-link', invoices },
    confirmed('link-three')) as { revision: string };
  const claims = invoices.map(ticket => ({ infoId: ticket.infoId, amount: ticket.totalAmount }));
  const partial = await f.run('oa.expense.home.fill', { targetRequestId: requestId, expectedRevision: linked.revision,
    finance: { basis: 'eligible-rail', rows: [{ dataIndex: 1, ticket: claims[0], associatedFees: claims.slice(1) }] } },
    confirmed('confirmed-rail-fare')) as { revision: string; formUrl: string; missingFields: string[] };
  assert.equal(partial.formUrl, draft.formUrl);
  assert.ok(partial.missingFields.some(field => field.includes('到达时间')) && partial.missingFields.includes('收款账户'));
  const inspect = () => f.run('oa.expense.inspect', { ...target, includeFillStatus: true }) as ReturnType<typeof inspectExpenseTarget>;
  const handoff = await inspect();
  assert.equal(handoff.formUrl, draft.formUrl); assert.equal(handoff.revision, partial.revision);
  assert.deepEqual(handoff.travelRowIndices, [1]); assert.deepEqual(handoff.referencedInvoiceIds, originals.map(item => item.id));
  assert.equal(handoff.fillStatus?.recordedTotalAmount, '46.50'); assert.deepEqual(handoff.fillStatus?.missingSections, ['payment']);
  assert.deepEqual(handoff.fillStatus?.travel, [{ dataIndex: 1, missing: ['arrivalTime'] }]);
  const finished = await f.run('oa.expense.home.fill', { targetRequestId: requestId, expectedRevision: handoff.revision,
    rows: [{ dataIndex: 1, arrivalTime }], payment: { payee: f.input.reimburseeName, bank: '合成银行', account: '900000001234' } },
    confirmed('supply-missing')) as { revision: string; formUrl: string; missingFields: string[] };
  const after = await inspect();
  assert.deepEqual(finished.missingFields, []); assert.equal(finished.revision, after.revision);
  assert.equal(finished.formUrl, handoff.formUrl); assert.deepEqual(after.fillStatus?.missingSections, []);
  assert.deepEqual(after.fillStatus?.payment, [{ dataIndex: 1, missing: [] }]);
  const { dataDetails } = f.saved()!.formData as { dataDetails: FormCell[] };
  for (const [key, expected] of [['totalAmount', '46.50'], ['rowTotal', '46.50'], ['transportationAmount', '40.00'],
    ['otherAmount', '6.50'], ['paymentAmount', '46.50'], ['documentCount', '3']] as const) {
    assert.deepEqual(dataDetails.filter(cell => cell.fieldId === homeExpenseFieldMappings[key].fieldId).map(cell => cell.content), [expected]);
  }
  const uploads = f.history.filter(row => row.url.pathname.endsWith('/uploadFileSpilit'));
  assert.deepEqual(uploads.map(row => (row.parts!.get('file') as File).name), originals.map(item => item.filename));
  for (const item of originals) {
    const modes = f.history.filter(row => row.url.pathname.endsWith('/ocr')).map(row => JSON.parse(row.body))
      .filter(body => body.image_index === 'upload:' + item.id).map(body => body.is_save);
    assert.deepEqual(modes, [1, 0]);
  }
  const targets = f.history.filter(row => row.url.pathname.endsWith('/getWorkflowRequest')).map(row => row.url.searchParams.get('requestId'));
  assert.deepEqual([...new Set(targets)], [requestId]);
  assert.equal(f.count('/valid'), 3); assert.equal(f.count('/doCreateRequest'), 1);
  assert.equal(f.count('/saveFormData'), 3); assert.equal(f.count('/submitRequest'), 0);
});

test('OA OCR reuses a unique matching stored invoice and refuses a multi-invoice preview before saving', async t => {
  const f = await setup(t); await f.login();
  await f.run(operation, { ...f.input, materials: [] }, { confirm: true, idempotencyKey: 'home-scan-draft' });
  const target = { expenseType: 'home-travel', targetRequestId: requestId };
  const saveInput = { ...target, material: await scannedInvoice(f.input.materials[0]!.path) };
  f.controls.existingInvoice = true;
  const reused = await f.run('oa.expense.invoice.save', saveInput, { confirm: true, idempotencyKey: 'reuse-scanned' }) as ScannedInvoiceResult;
  assert.equal(reused.infoId, toll.id); assert.equal(reused.reusedExisting, true);
  assert.equal(reused.facts?.number, toll.number); assert.ok(f.count('/get') >= 1);
  assert.equal(f.count('/uploadFileSpilit'), 1);
  f.controls.multiInvoiceScan = true;
  const different = { ...target, material: await scannedInvoice(f.input.materials[1]!.path) };
  await assert.rejects(f.run('oa.expense.invoice.save', different, { confirm: true, idempotencyKey: 'multi-scan' }), CliError);
  const modes = f.history.filter(r => r.url.pathname.endsWith('/ocr')).map(r => JSON.parse(r.body).is_save);
  assert.deepEqual(modes, [1, 1]); assert.equal(f.count('/saveFormData'), 0);
});

test('public home prepare/apply/key-status/reconcile preserves identity, City facts, one create and cached zero-network replay', async t => {
  const f = await setup(t); await f.login();
  const plan = await f.prepare('home-lifecycle'), executionId = plan.execution!.executionId;
  assert.equal(plan.execution!.operation, operation); assert.equal(plan.execution!.status, 'prepared');
  assert.equal(f.count('/upload') + f.count('/doCreateRequest'), 0);
  const beforeStatus = f.history.length;
  const status = await execute('operations.status', { operation, idempotencyKey: 'home-lifecycle' }, { ...f.context,
    config: { ...f.context.config, env: { HUAQING_STATE_HOME: join(f.directory, 'state'), HUAQING_CREDENTIAL_STORE: 'must-not-open' } } }) as PublicExecutionSummary;
  safe(status); assert.equal(status.executionId, executionId); assert.equal(f.history.length, beforeStatus);
  await rejected(f.run('operations.apply', { ...f.input, executionId }), 'CONFIRMATION_REQUIRED');
  assert.equal(f.history.length, beforeStatus);
  const complete = await f.apply(executionId);
  assert.equal(complete.execution!.status, 'succeeded'); assert.equal(complete.requestId, requestId);
  assert.equal(complete.businessComplete, false); assert.equal(complete.draftSaved, true); assert.equal(complete.invoiceMaterialCount, 0);
  const create = f.history.find(row => row.url.pathname.endsWith('/doCreateRequest'))!;
  assert.ok(create.body.includes(`"userid":${operatorId}`)); assert.equal(create.method, 'POST');
  const payload = f.saved()!; assert.equal(payload.workflowId, homeWorkflowId); assert.equal(payload.isnextflow, 0); assert.equal(payload.isNewFormData, true);
  assert.equal(payload.isVerifyPer, 1);
  const form = payload.formData as { formId: string; dataDetails: { fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string; content?: string }[] }[] };
  assert.equal(form.formId, homeFormId); assert.equal(form.dataDetails.length, 22);
  assert.deepEqual(form.dataDetails.find(row => row.fieldId === fixture.template.fieldMappings.applicant.fieldId)?.dataOptions, [{ optionId: operatorId }]);
  for (const [index, trip] of f.input.trips.entries()) {
    const rows = form.dataDetails.filter(row => row.dataIndex === index + 1);
    const options = (key: 'reimbursee' | 'origin' | 'destination' | 'residence') => rows.find(row => row.fieldId === fixture.template.fieldMappings[key].fieldId)?.dataOptions;
    assert.deepEqual(options('reimbursee'), [{ optionId: reimburseeId }]);
    assert.deepEqual(options('origin'), [trip.origin]); assert.deepEqual(options('destination'), [trip.destination]); assert.deepEqual(options('residence'), [trip.residence]);
    assert.equal(rows.find(row => row.fieldId === fixture.template.fieldMappings.departureTime.fieldId)?.content, trip.departureTime);
  }
  for (const upload of f.history.filter(row => row.url.pathname.endsWith('/upload'))) {
    assert.equal(upload.parts?.get('userid'), operatorId); assert.equal(upload.parts?.has('ocr'), false);
  }
  const cachedAt = f.history.length;
  assert.equal((await f.direct('home-lifecycle')).readback, 'cached'); assert.equal((await f.apply(executionId)).readback, 'cached');
  await rejected(f.run(operation, { ...f.input, reason: '另一明确事由' }, { confirm: true, idempotencyKey: 'home-lifecycle' }), 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.history.length, cachedAt); assert.equal((await f.reconcile(executionId)).readback, 'live');
  assert.equal(f.count('/doCreateRequest'), 1); assert.equal(f.count('/upload'), 2);
  assert.equal(f.history.some(row => /saveRequest|saveFormData|submitRequest|ocr$/u.test(row.url.pathname)), false);
});

test('closed public home schemas reject travel input, identity overrides and forged City before HTTP', async t => {
  const f = await setup(t);
  await rejected(f.run('oa.expense.draft', f.input, { dryRun: true }), 'INVALID_INPUT');
  const { expenseType: _kind, ...withoutType } = f.input;
  for (const input of [withoutType, { ...f.input, expenseType: 'travel' }, { ...f.input, userid: operatorId },
    { ...f.input, trips: [{ ...f.input.trips[0], residence: fixture.rejectedCityOptions[1]!.value }] }]) {
    await rejected(f.run(operation, input, { dryRun: true }), 'expenseType' in input && !('userid' in input) && input.expenseType === 'home-travel' ? 'OA_CITY_INPUT_INVALID' : 'INVALID_INPUT');
  }
  await rejected(f.run(operation, f.input, { idempotencyKey: 'needs-confirm' }), 'CONFIRMATION_REQUIRED');
  const dry = await f.run(operation, f.input, { dryRun: true }) as OaDraftResult;
  assert.equal(dry.dryRun, true); assert.equal(dry.draftSaved, false); assert.equal(f.history.length, 0);
});

test('home test binding can verify an exact creatable workflow without a pre-existing reference and requests OA initiation permission', async t => {
  const f = await setup(t);
  delete f.connection.homeTravelExpense.bindingRequestId;
  f.connection.homeTravelExpense.bindingVerification = 'creatable-workflow';
  await f.saveConfig(); await f.login();
  const prepared = await f.prepare('home-creatable');
  assert.equal(f.count('/getCreateWorkflowList'), 1);
  assert.equal(f.count('/getWorkflowRequest'), 0);
  assert.equal(f.count('/upload') + f.count('/doCreateRequest'), 0);
  const saved = await f.apply(prepared.execution!.executionId);
  assert.equal(saved.draftSaved, true);
  assert.equal(saved.requestId, requestId);
  assert.equal(f.saved()?.isVerifyPer, 1);
  assert.equal(f.count('/doCreateRequest'), 1);
  assert.equal(f.history.filter(item => item.url.pathname.endsWith('/getWorkflowRequest') && item.url.searchParams.get('requestId') === referenceId).length, 0);
});

test('home creatability rejects inaccessible, duplicate and form-mismatched workflows before any upload', async t => {
  const f = await setup(t);
  delete f.connection.homeTravelExpense.bindingRequestId;
  f.connection.homeTravelExpense.bindingVerification = 'creatable-workflow';
  await f.saveConfig(); await f.login();
  for (const control of ['creatable', 'duplicateCreatable', 'mismatchedCreatableForm'] as const) {
    f.controls[control] = control !== 'creatable';
    await rejected(f.prepare(`denied-${control}`), 'OA_HOME_EXPENSE_BINDING_MISMATCH');
    f.controls[control] = control === 'creatable';
  }
  assert.equal(f.count('/upload') + f.count('/doCreateRequest'), 0);
});

test('home on behalf resolves the applicant organization and carries only the actual missing itinerary facts', async t => {
  const f = await setup(t); await f.login();
  f.controls.applicantDepartment = '8531';
  const input = { ...f.input, trips: [{ destination: f.input.trips[0]!.destination, documentCount: 0 }] };
  const saved = await f.run(operation, input, { confirm: true, idempotencyKey: 'home-resolve-org' }) as OaDraftResult;
  const form = f.saved()!.formData as { dataDetails: { fieldId: string; dataOptions?: { optionId: string; type?: string }[] }[] };
  const options = (id: string) => form.dataDetails.find(row => row.fieldId === id)?.dataOptions;
  assert.deepEqual(options('1261546892588630022'), [{ optionId: '8611', type: 'subcompany' }]);
  assert.deepEqual(options('1253331513746121565'), [{ optionId: '8531', type: 'department' }]);
  assert.deepEqual(options(fixture.template.fieldMappings.reimbursee.fieldId), [{ optionId: reimburseeId }]);
  assert.equal(f.count('/queryOrg'), 2);
  assert.doesNotMatch(saved.missingFacts.join(' '), /申请单位|申请部门|到达地点|单据张数/u);
  assert.match(saved.missingFacts.join(' '), /居住地/u);
});

test('home distinguishes missing applicant organization from an inconsistent directory result before creating a draft', async t => {
  const f = await setup(t); await f.login();
  f.controls.applicantDepartment = '8531';
  f.controls.invalidOrganization = true;
  await rejected(f.direct('invalid-org'), 'OA_APPLICANT_ORGANIZATION_INVALID');
  assert.equal(f.count('/upload') + f.count('/doCreateRequest'), 0);
  f.controls.applicantDepartment = null;
  const saved = await f.direct('org-unassigned');
  assert.equal(saved.draftSaved, true);
  assert.ok(saved.missingFacts.some(item => item.includes('申请单位') && item.includes('申请部门')));
});

test('a valid home creation with partial readback supplies no optimistic revision or traveler row handles', async t => {
  const f = await setup(t); await f.login(); f.controls.includeEditability = false;
  const result = await f.direct('partial-snapshot');
  assert.equal(result.draftSaved, true); assert.equal(result.readback, 'live'); assert.equal(result.requestId, requestId);
  assert.equal(result.revision, null); assert.deepEqual(result.travelRowIndices, []);
  assert.equal(f.count('/doCreateRequest'), 1);
});

test('new home invoice inputs stop before HTTP and ordinary support drafts remain available', async t => {
  const f = await setup(t); await f.login();
  const invoiceInput = { ...f.input, materials: f.input.materials.map(item => ({ ...item, kind: 'invoice' })) };
  const before = f.history.length;
  await rejected(f.run(operation, invoiceInput, { dryRun: true }), 'OA_HOME_EXPENSE_INVOICE_ROUTE_REQUIRED');
  await rejected(f.run('operations.prepare', { ...invoiceInput, operation }, { idempotencyKey: 'invoice-route' }), 'OA_HOME_EXPENSE_INVOICE_ROUTE_REQUIRED');
  assert.equal(f.history.length, before);
  assert.equal((await f.direct('support-only')).draftSaved, true);
});

test('a home draft preserves two independently confirmed same-direction trips and leaves unknown arrival, claim and payment blank', async t => {
  const f = await setup(t); await f.login();
  const { origin, destination, residence, transport } = f.input.trips[0]!;
  const trips = f.input.trips.map(({ departureTime }) => ({ origin, destination, residence, transport, departureTime }));
  const create = () => f.run(operation, { ...f.input, trips, materials: [] }, { confirm: true, idempotencyKey: 'no-materials' }) as Promise<OaDraftResult>;
  const saved = await create();
  assert.equal(saved.draftSaved, true); assert.equal(saved.requestId, requestId);
  assert.deepEqual(saved.travelRowIndices, [1, 2]);
  const form = f.saved()!.formData as { dataDetails: FormCell[] };
  const fields = homeExpenseFieldMappings;
  for (const [index, trip] of trips.entries()) {
    const row = form.dataDetails.filter(cell => cell.dataIndex === index + 1);
    assert.deepEqual(row.find(cell => cell.fieldId === fields.origin.fieldId)?.dataOptions, [origin]);
    assert.deepEqual(row.find(cell => cell.fieldId === fields.destination.fieldId)?.dataOptions, [destination]);
    assert.equal(row.find(cell => cell.fieldId === fields.departureTime.fieldId)?.content, trip.departureTime);
  }
  for (const field of [fields.attachments, fields.arrivalTime, fields.totalAmount, fields.paymentAmount, fields.bank, fields.account]) {
    assert.equal(form.dataDetails.some(cell => cell.fieldId === field.fieldId), false);
  }
  assert.equal((await create()).readback, 'cached');
  assert.equal(f.count('/upload'), 0); assert.equal(f.count('/doCreateRequest'), 1);
});

for (const version of [1, 2]) test(`historical home v${version} plans cannot dispatch, and cached results and same-object recovery remain readable`, async t => {
  const f = await setup(t, version === 1); await f.login();
  const input = validateHomeExpenseInput(f.input);
  const files = await snapshotOaDocuments(input.materials.map(item => item.path));
  const contract = `home-travel-incomplete-v${version}`, target = f.connection.homeTravelExpense;
  const operationVersion = hashWriteInput({ contract, metadataFingerprint: validateHomeExpenseMetadata(fixture.metadata), target, reimburseeId });
  const inputHash = hashWriteInput({ contract, input, target, planFingerprint: operationVersion,
    files: files.map(({ path, name, byteLength, sha256 }) => ({ path, name, byteLength, sha256 })) });
  const seed = (key: string, completed = false) => withOaClient(f.context, async client => {
    const scope = oaWriteScope(client.profile, client.scope);
    const record = TrackedExecution.prepare(client.state, scope, { operation, operationVersion, inputHash, idempotencyKey: key,
      recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding,
        contextHash: client.profile.contextHash, operatorId }) }).execution;
    if (!completed) return record;
    return TrackedExecution.apply(client.state, scope, { executionId: record.executionId, operation, operationVersion, inputHash }, async tracker => {
      for (const [index, file] of files.entries()) {
        await tracker.step(`attachment.${index}.${file.sha256}`, async () => `fixture-home:${index + 1}`);
      }
      return tracker.step('create-draft', async () => requestId, { primary: true });
    });
  });
  const prepared = await seed('legacy-prepared');
  const before = f.history.length;
  await rejected(f.apply(prepared.executionId), 'OA_EXPENSE_PLAN_CHANGED');
  assert.equal(f.history.length, before);
  const supportInput = { ...f.input, materials: f.input.materials.map(item => ({ ...item, kind: 'support' })) };
  await f.run(operation, supportInput, { confirm: true, idempotencyKey: 'produce-readback' });
  const history = await seed('legacy-success', true);
  f.controls.applicantDepartment = '8531';
  f.controls.invalidOrganization = true;
  const cachedAt = f.history.length;
  const cached = await f.direct('legacy-success');
  assert.equal(cached.readback, 'cached'); assert.equal(cached.execution!.executionId, history.executionId);
  assert.equal(cached.invoiceMaterialCount, version === 1 ? 1 : 0); assert.equal(f.history.length, cachedAt);
  const observed = await f.reconcile(history.executionId);
  assert.equal(observed.readback, 'live'); assert.equal(observed.requestId, requestId);
  assert.equal(f.count('/queryOrg'), 0);
  assert.equal(f.count('/upload'), 2); assert.equal(f.count('/doCreateRequest'), 1);
});

test('lost create is uncertain with no target; same key, status and reconcile never recreate', async t => {
  const f = await setup(t); await f.login(); f.controls.loseCreate = true;
  const failure = await rejected(f.direct('lost-create'), 'WRITE_EXECUTION_UNCERTAIN'); assert.ok(failure instanceof RecoveryError);
  assert.equal(failure.exitCode, 11); assert.equal(failure.summary.objectId, null);
  const failedAt = f.history.length;
  await rejected(f.direct('lost-create'), 'WRITE_EXECUTION_UNCERTAIN');
  const status = await f.run('operations.status', { operation, idempotencyKey: 'lost-create' }) as PublicExecutionSummary;
  assert.equal(status.status, 'uncertain'); assert.equal(f.history.length, failedAt);
  await rejected(f.reconcile(failure.summary.executionId), 'WRITE_EXECUTION_UNCERTAIN');
  assert.equal(f.history.length, failedAt); assert.equal(f.count('/doCreateRequest'), 1); assert.equal(f.count('/upload'), 2);
});

test('readback mismatch retains the known target and permits only same-object observation', async t => {
  const f = await setup(t); await f.login(); f.controls.readbackMismatch = true;
  const failure = await rejected(f.direct('readback'), 'WRITE_EXECUTION_UNCERTAIN'); assert.ok(failure instanceof RecoveryError);
  assert.equal(failure.summary.objectId, requestId); const before = f.history.length;
  await rejected(f.direct('readback'), 'WRITE_EXECUTION_UNCERTAIN'); assert.equal(f.history.length, before);
  f.controls.readbackMismatch = false;
  const observed = await f.reconcile(failure.summary.executionId);
  assert.equal(observed.requestId, requestId); assert.equal(observed.execution!.status, 'uncertain'); assert.equal(observed.draftSaved, true);
  assert.equal(f.count('/doCreateRequest'), 1); assert.equal(f.count('/upload'), 2);
});

test('home preview and prepare distinguish invoice routing from ordinary support attachment checks before OA', async t => {
  const f = await setup(t);
  for (const extension of ['png', 'doc', 'docx']) {
    const input = { ...f.input, materials: [{ kind: 'invoice', path: join(f.directory, `original.${extension}`) }] };
    await rejected(f.run(operation, input, {}), 'CONFIRMATION_REQUIRED');
    await rejected(f.run(operation, input, { dryRun: true }), 'OA_HOME_EXPENSE_INVOICE_ROUTE_REQUIRED');
    await rejected(f.run('operations.prepare', { ...input, operation }, { idempotencyKey: extension }), 'OA_ATTACHMENT_FORMAT_INVALID');
  }
  const support = { ...f.input, materials: [{ kind: 'support', path: join(f.directory, 'support.docx') }] };
  const preview = await f.run(operation, support, { dryRun: true }) as OaDraftResult;
  assert.equal(preview.dryRun, true);
  assert.equal(f.history.length, 0);
});

test('home binding, changed metadata and cross-template execution IDs cannot authorize uploads', async t => {
  const f = await setup(t); await f.login();
  f.connection.homeTravelExpense.workflowId = f.connection.travelExpense.workflowId; await f.saveConfig();
  await rejected(f.prepare('wrong-config'), 'OA_HOME_EXPENSE_BINDING_REQUIRED');
  f.connection.homeTravelExpense.workflowId = homeWorkflowId; await f.saveConfig(); f.controls.wrongReference = true;
  await rejected(f.prepare('wrong-reference'), 'OA_EXPENSE_BINDING_MISMATCH'); f.controls.wrongReference = false;
  const changed = await f.prepare('changed'); f.controls.metadataRevision = true;
  await rejected(f.apply(changed.execution!.executionId), 'OA_EXPENSE_PLAN_CHANGED'); f.controls.metadataRevision = false;
  const home = await f.prepare('home-isolated');
  const travel = { mode: 'incomplete', travelerName: f.input.reimburseeName, applicationDate: f.input.applicationDate, reason: '合成差旅目的',
    destination: '合成目的地', travelDates: { start: '2026-01-05', end: '2026-01-07' }, materials: f.input.materials.map(item => ({ ...item, kind: 'support' })) };
  const travelPlan = await f.run('operations.prepare', { ...travel, operation: 'oa.expense.draft' }, { idempotencyKey: 'home-isolated' }) as OaDraftResult;
  assert.notEqual(travelPlan.execution!.executionId, home.execution!.executionId);
  const before = f.history.length;
  await rejected(f.apply(travelPlan.execution!.executionId), 'EXECUTION_NOT_FOUND');
  const wrongTemplate = { ...travel, materials: [{ kind: 'support', path: join(f.directory, 'never-open.pdf') }],
    executionId: home.execution!.executionId };
  await rejected(f.run('operations.apply', wrongTemplate, { confirm: true }), 'EXECUTION_NOT_FOUND');
  await rejected(f.run('operations.reconcile', wrongTemplate), 'EXECUTION_NOT_FOUND');
  assert.equal(f.history.length, before); assert.equal(f.count('/upload') + f.count('/doCreateRequest'), 0);
});
