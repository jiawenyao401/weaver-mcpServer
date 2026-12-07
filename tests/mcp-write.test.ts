import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { ProtocolErrorCode, type CallToolResult } from '@modelcontextprotocol/server';
import { Ajv, type AnySchema } from 'ajv';
import { createToolExecutor } from '../src/mcp-server/operations.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { LocalState } from '../src/runtime/state.js';
import { expenseFieldMappings, expenseFormId } from '../src/compat/oa-expense/expense-form.js';
import { homeExpenseFormId } from '../src/compat/oa-expense/home-expense-form.js';

const operatorId = '9007199254740993123', requestId = '9007199254740993124', workflowId = '9007199254740993125';
const bindingRequestId = '9007199254740993126';
const input = { targetRequestId: requestId, updates: { reason: { expected: 'Original reason', value: 'Confirmed revised reason' } } };
const raw = (value: string) => (JSON as JSON & { rawJSON(value: string): object }).rawJSON(value);
function envelope(result: CallToolResult, code = 0) {
  const value = result.structuredContent as Record<string, any>;
  assert.equal(result._meta?.['huaqing/exitCode'], code); assert.equal(value.ok, code === 0);
  assert.equal(result.content[0]?.type, 'text'); assert.equal(JSON.stringify(value).includes('PRIVATE_MCP_WRITE_CANARY'), false);
  return value;
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-mcp-write-')); t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json');
  const config = { configPath, env: { HUAQING_STATE_HOME: join(home, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 73).toString('base64'), FIXTURE_KEY: 'MCP_WRITE_KEY', FIXTURE_SECRET: 'MCP_WRITE_SECRET' } };
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'test', profiles: { test: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'fixture', corpId: 'fixture',
      operatorId, appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET', travelExpense: { workflowId, formId: expenseFormId, bindingRequestId } } } }));
  const history: { path: string; body: string }[] = [];
  let reason = input.updates.reason.expected, stallSave = false;
  let onSave = () => {};
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = String(options?.body ?? ''); history.push({ path, body });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value });
    if (path.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'MCP_WRITE_CODE' });
    if (path.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: 'MCP_WRITE_ACCESS', refreshToken: 'MCP_WRITE_REFRESH', expires_in: 7200 });
    if (path.endsWith('/queryEmployee')) return data({ current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: 'Synthetic operator' }] });
    if (path.endsWith('/getFieldById')) return Response.json({ message: { errcode: 0 }, formFields: Object.values(expenseFieldMappings).map(field => ({ id: raw(field.fieldId),
      dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId === '-1' ? -1 : raw(field.subFormId), required: false, delete: false })) });
    if (path.endsWith('/getWorkflowRequest')) return data({ workflowBaseInfo: { requestId: raw(requestId), workflowId: raw(workflowId), userId: operatorId, canEdit: true, flowStatus: { desc: '待提交' } }, workflowRequestLogs: [],
      formData: { formId: expenseFormId, module: 'workflow', dataDetails: [{ fieldId: expenseFieldMappings.reason.fieldId, content: reason },
        { fieldId: expenseFieldMappings.destination.fieldId, content: 'Existing destination' }, { fieldId: expenseFieldMappings.attachments.fieldId, dataOptions: [{ optionId: 'file:original', private: 'PRIVATE_MCP_WRITE_CANARY' }] }] } });
    if (path.endsWith('/saveFormData')) {
      assert.ok(body.includes(`"userid":${operatorId}`)); assert.ok(body.includes(`"requestId":${requestId}`));
      const patch = JSON.parse(body).formData; assert.deepEqual(patch.dataDetails, [{ fieldId: expenseFieldMappings.reason.fieldId, content: input.updates.reason.value }]);
      reason = input.updates.reason.value; onSave(); if (stallSave) return new Promise<Response>(() => {});
      return Response.json({ message: { errcode: 0, requestId: 'tracking-not-target' } });
    }
    throw new Error('Unexpected synthetic request');
  });
  return { home, config, history, setStall() { stallSave = true; }, onSave(fn: () => void) { onSave = fn; },
    async login() { await runOaAuth('login', { config, signal: new AbortController().signal }); history.length = 0; } };
}

test('MCP write families require explicit launcher permission and retain the default read catalog', async t => {
  const f = await fixture(t), reader = await createToolExecutor({ config: f.config });
  assert.equal((await reader.list()).some(tool => tool.name === 'huaqing_oa_expense_amend'), false);
  await assert.rejects(reader.call('huaqing_oa_expense_amend', { input }), { code: ProtocolErrorCode.InvalidParams });
  await assert.rejects(createToolExecutor({ config: f.config, tools: ['oa.expense.amend'] }), { code: 'MCP_TOOL_SELECTION_INVALID' });
  const writer = await createToolExecutor({ config: f.config, allowWrite: true });
  const inspect = (await writer.list()).find(tool => tool.name === 'huaqing_oa_expense_inspect');
  assert.match(inspect?.description ?? '', /行程及收款缺项.*includeFillStatus:true/u);
  const amend = (await writer.list()).find(tool => tool.name === 'huaqing_oa_expense_amend'); assert.ok(amend);
  assert.match(amend.description!, /execution\.confirm=true.*execution\.idempotencyKey/u);
  assert.equal(amend.annotations?.readOnlyHint, false); assert.equal(amend.annotations?.destructiveHint, true);
  assert.equal((await writer.list()).some(tool => tool.name === 'huaqing_oa_expense_draft'), false);
  assert.equal(envelope(await writer.call(amend.name, { input }), 10).error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(envelope(await writer.call(amend.name, { input, execution: { confirm: true } }), 2).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  const dry = envelope(await writer.call(amend.name, { input, execution: { dryRun: true } })); assert.equal(dry.data.dryRun, true);
  assert.equal(f.history.length, 0);
  envelope(await writer.call(amend.name, { input, execution: { confirm: true, fileRoots: [f.home] } }), 2);
  assert.equal(f.history.length, 0);
});

test('MCP advertises the same 20-row payment limit as execution for both reimbursement fill tools', async t => {
  const f = await fixture(t);
  const writer = await createToolExecutor({ config: f.config, allowWrite: true });
  const tools = await writer.list();
  const payments = Array.from({ length: 21 }, (_, index) => ({
    payee: `PRIVATE_MCP_WRITE_CANARY ${index}`, bank: 'Synthetic Bank', account: String(123456700 + index), amount: '1.00',
  }));
  const execution = { dryRun: true };
  const draft = { targetRequestId: requestId, expectedRevision: 'a'.repeat(64) };
  for (const name of ['huaqing_oa_expense_payment_fill', 'huaqing_oa_expense_home_fill']) {
    const tool = tools.find(entry => entry.name === name);
    assert.ok(tool);
    const accepts = new Ajv({ strict: true }).compile(tool.inputSchema);
    const args = { input: { ...draft, payments: payments.slice(0, 20) }, execution };
    assert.equal(accepts(args), true);
    assert.equal(accepts({ input: { ...draft, payments }, execution }), false);
    assert.equal(accepts({ input: { ...args.input, sourceRequestId: bindingRequestId }, execution }), false);
    const result = envelope(await writer.call(name, args));
    assert.equal(result.data.dryRun, true);
    assert.equal(result.data.execution, null);
  }
  assert.equal(f.history.length, 0);
});

test('MCP execution tools use only their selected business writes, including records with overlapping input schemas', async t => {
  const f = await fixture(t);
  await f.login();
  const path = join(f.home, 'support.pdf');
  await writeFile(path, '%PDF-1.7\nSynthetic material');
  const root = { config: f.config, allowWrite: true, fileRoots: [f.home] };
  const original = await createToolExecutor({ ...root, tools: ['oa.file.upload', 'operations.prepare', 'operations.status'] });
  const idempotencyKey = 'fixture-upload';
  const upload = { path, operation: 'oa.file.upload' };
  const prepared = envelope(await original.call('huaqing_operations_prepare', { input: upload, execution: { idempotencyKey } }));
  const executionId = prepared.data.execution.executionId;
  assert.equal(envelope(await original.call('huaqing_operations_status', { input: { executionId } })).data.operation, 'oa.file.upload');

  const narrowed = await createToolExecutor({ ...root,
    tools: ['oa.invoice.recognize', 'operations.prepare', 'operations.apply', 'operations.status', 'operations.reconcile'] });
  const tools = await narrowed.list();
  const recognize = tools.find(tool => tool.name === 'huaqing_oa_invoice_recognize')!;
  assert.match(recognize.description!, /execution\.confirm=true.*execution\.idempotencyKey/u);
  assert.doesNotMatch(tools.find(tool => tool.name === 'huaqing_operations_apply')!.description!, /idempotencyKey/u);
  const failed = envelope(await narrowed.call(recognize.name, { input: { path } }), 10);
  assert.equal(failed.error.code, 'CONFIRMATION_REQUIRED');
  assert.match(failed.error.hint, /execution\.confirm=true.*execution\.idempotencyKey/u);
  const discovered = (await narrowed.list()).find(tool => tool.name === 'huaqing_operations_prepare');
  assert.ok(discovered);
  const allows = new Ajv({ strict: true }).compile(discovered.inputSchema);
  assert.equal(allows({ input: { path, operation: 'oa.invoice.recognize' } }), true);
  assert.equal(allows({ input: upload }), false);
  await assert.rejects(narrowed.call('huaqing_oa_file_upload', { input: { path } }), { code: ProtocolErrorCode.InvalidParams });
  assert.equal(envelope(await narrowed.call('huaqing_operations_prepare', { input: upload }), 2).error.code, 'INVALID_INPUT');
  assert.equal(envelope(await narrowed.call('huaqing_operations_status',
    { input: { operation: upload.operation, idempotencyKey } }), 2).error.code, 'INVALID_INPUT');
  for (const operation of ['apply', 'reconcile', 'status']) {
    const args = operation === 'status' ? { input: { executionId } } : { input: { path, executionId } };
    const options = operation === 'apply' ? { execution: { confirm: true } } : {};
    const denied = envelope(await narrowed.call(`huaqing_operations_${operation}`, { ...args, ...options }), 6);
    assert.equal(denied.error.code, 'EXECUTION_NOT_FOUND');
    assert.equal(denied.data, null);
  }
  const wrappersOnly = await createToolExecutor({ ...root, tools: ['operations.prepare', 'operations.apply', 'operations.status', 'operations.reconcile'] });
  assert.deepEqual(await wrappersOnly.list(), []);
  await assert.rejects(wrappersOnly.call('huaqing_operations_apply', { input: { path, executionId } }), { code: ProtocolErrorCode.InvalidParams });
  assert.deepEqual(f.history, [], 'Excluded operations must be blocked before OA calls.');
});

test('MCP hosts can prepare and apply a selected write with the original input and explicit confirmation', async t => {
  const f = await fixture(t);
  await f.login();
  const operation = 'oa.expense.amend';
  const writer = await createToolExecutor({ config: f.config, allowWrite: true,
    tools: [operation, 'operations.prepare', 'operations.apply'] });
  const prepared = envelope(await writer.call('huaqing_operations_prepare', {
    input: { ...input, operation }, execution: { idempotencyKey: 'selected-amend' },
  }));
  const executionId = prepared.data.execution.executionId;
  const recorded = { input: { ...input, executionId } };
  assert.equal(envelope(await writer.call('huaqing_operations_apply', recorded), 10).error.code, 'CONFIRMATION_REQUIRED');
  const applied = await writer.call('huaqing_operations_apply', { ...recorded, execution: { confirm: true } });
  const actual = envelope(applied);
  assert.equal(actual.data.execution.executionId, executionId);
  assert.equal(actual.data.execution.status, 'succeeded');
  assert.equal(actual.data.amendmentObserved, true);
  assert.equal(f.history.filter(row => row.path.endsWith('/saveFormData')).length, 1);
  const schema = (await writer.list()).find(tool => tool.name === 'huaqing_operations_apply')?.outputSchema;
  assert.ok(schema);
  assert.equal(new Ajv({ strict: true }).compile(schema as AnySchema)(applied.structuredContent), true);
});

test('MCP invoice link requires write permission but no file-root grant, and its closed preview never claims financial completion', async t => {
  const f = await fixture(t), operation = 'oa.expense.invoice.link', name = 'huaqing_oa_expense_invoice_link';
  const invoiceLink = { mode: 'invoice-link', targetRequestId: requestId, expectedRevision: 'a'.repeat(64),
    invoices: [{ infoId: '9007199254740993127', number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic buyer',
      totalAmount: '10.00', claimedAmount: '8.00', description: 'Confirmed train expense' }] };
  for (const options of [{}, { fileRoots: [f.home] }]) {
    const reader = await createToolExecutor({ config: f.config, ...options });
    assert.equal((await reader.list()).some(tool => tool.name === name), false);
    await assert.rejects(reader.call(name, { input: invoiceLink }), { code: ProtocolErrorCode.InvalidParams });
    await assert.rejects(createToolExecutor({ config: f.config, ...options, tools: [operation] }), { code: 'MCP_TOOL_SELECTION_INVALID' });
  }
  // The caller supplies verified invoice entities; linking does not read original files.
  const writer = await createToolExecutor({ config: f.config, allowWrite: true, tools: [operation] });
  const listed = await writer.list(); assert.deepEqual(listed.map(tool => tool.name), [name]);
  const link = listed[0]!; assert.equal(link.annotations?.readOnlyHint, false); assert.equal(link.annotations?.destructiveHint, true);
  assert.ok(link.outputSchema); const validate = new Ajv({ strict: true }).compile(link.outputSchema as AnySchema);
  const response = await writer.call(name, { input: invoiceLink, execution: { dryRun: true } });
  const result = envelope(response); assert.equal(validate(response.structuredContent), true);
  assert.equal(result.operation, operation); assert.equal(result.data.dryRun, true); assert.equal(result.data.invoiceCount, 1);
  assert.equal(result.data.businessComplete, false); assert.equal(result.data.linkedToDraft, false); assert.equal(result.data.readback, 'not-run');
  assert.equal(result.data.execution, null); assert.equal(result.data.revision, null); assert.equal(result.data.authenticityVerified, null);
  assert.equal(result.data.claimAmountsConfirmed, true); assert.equal(result.data.pendingClaimCount, 0);
  const pendingInput = { ...invoiceLink, invoices: invoiceLink.invoices.map(({ claimedAmount: _claim, ...invoice }) => invoice) };
  const pendingResponse = await writer.call(name, { input: pendingInput, execution: { dryRun: true } });
  const pending = envelope(pendingResponse); assert.equal(validate(pendingResponse.structuredContent), true);
  assert.equal(pending.data.businessComplete, false); assert.equal(pending.data.linkedToDraft, false);
  assert.equal(pending.data.claimAmountsConfirmed, false); assert.equal(pending.data.pendingClaimCount, 1);
  assert.equal(envelope(await writer.call(name, { input: invoiceLink }), 10).error.code, 'CONFIRMATION_REQUIRED');
  for (const invalid of [{ ...invoiceLink, payments: [] }, { ...invoiceLink, mode: 'incomplete' }, { ...invoiceLink, filepath: '/private/forbidden.pdf' }]) {
    const rejected = await writer.call(name, { input: invalid, execution: { dryRun: true } });
    assert.equal(envelope(rejected, 2).error.code, 'INVALID_INPUT'); assert.equal(validate(rejected.structuredContent), true);
  }
  assert.equal(f.history.length, 0, 'Discovery, confirmation and previews must not load OA facts, files or send HTTP.');
});

test('MCP wrappers exclude file writes without a root and check actual file locations when a root is granted', async t => {
  const f = await fixture(t), writer = await createToolExecutor({ config: f.config, allowWrite: true });
  const material = join(f.home, 'invoice.pdf'); await writeFile(material, '%PDF-1.7\nSynthetic material');
  const draft = { mode: 'incomplete', travelerName: 'Synthetic traveler', applicationDate: '2026-11-08', reason: 'Known purpose', destination: 'Known destination',
    travelDates: { start: '2026-05-18', end: '2026-05-21' }, materials: [{ path: material, kind: 'invoice' }] };
  const request = { input: { ...draft, operation: 'oa.expense.draft' } };
  assert.equal(envelope(await writer.call('huaqing_operations_prepare', request), 2).error.code, 'INVALID_INPUT');
  const root = join(f.home, 'materials'); await mkdir(root, { mode: 0o700 }); const allowed = join(root, 'support.pdf'); const bytes = '%PDF-1.7\nAllowed material'; await writeFile(allowed, bytes);
  const writerWithRoot = await createToolExecutor({ config: f.config, allowWrite: true, fileRoots: [root] });
  assert.equal(envelope(await writerWithRoot.call('huaqing_operations_prepare', request), 4).error.code, 'FILE_READ_NOT_ALLOWED');
  const files = await createToolExecutor({ config: f.config, fileRoots: [root] });
  const check = (await files.list()).find(tool => tool.name === 'huaqing_oa_expense_materials_check'); assert.ok(check);
  const result = envelope(await files.call(check.name, { input: { materials: [{ kind: 'support', path: allowed, sha256: createHash('sha256').update(bytes).digest('hex') }] } }));
  assert.equal(result.data.materials[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  envelope(await files.call(check.name, { input: { materials: [{ kind: 'support', path: material, sha256: 'a'.repeat(64) }] } }), 4);
  assert.equal(f.history.length, 0);
});

test('home direct MCP draft requires both write and material-root grants; its explicit dry-run stays offline and incomplete', async t => {
  const f = await fixture(t), root = join(f.home, 'home-materials'); await mkdir(root, { mode: 0o700 });
  const material = join(root, 'support.pdf'); await writeFile(material, '%PDF-1.7\nSynthetic home-travel support');
  const saved = JSON.parse(await readFile(f.config.configPath, 'utf8'));
  saved.connections.oa.homeTravelExpense = { workflowId: '1290510326722355255', formId: homeExpenseFormId, bindingRequestId: '9007199254740993199' };
  await writeFile(f.config.configPath, JSON.stringify(saved));
  const toolName = 'huaqing_oa_expense_home_draft';
  const readers = [await createToolExecutor({ config: f.config }), await createToolExecutor({ config: f.config, fileRoots: [root] }),
    await createToolExecutor({ config: f.config, allowWrite: true })];
  for (const reader of readers) {
    assert.equal((await reader.list()).some(tool => tool.name === toolName), false);
    await assert.rejects(reader.call(toolName, { input: {} }), { code: ProtocolErrorCode.InvalidParams });
  }
  for (const options of [{}, { allowWrite: true }, { fileRoots: [root] }]) {
    await assert.rejects(createToolExecutor({ config: f.config, ...options, tools: ['oa.expense.home.draft'] }), { code: 'MCP_TOOL_SELECTION_INVALID' });
  }
  const writer = await createToolExecutor({ config: f.config, allowWrite: true, fileRoots: [root] });
  const direct = (await writer.list()).find(tool => tool.name === toolName); assert.ok(direct);
  assert.equal(direct.annotations?.readOnlyHint, false); assert.equal(direct.annotations?.destructiveHint, true);
  const draft = { expenseType: 'home-travel', mode: 'incomplete', reimburseeName: 'Synthetic reimbursee', applicationDate: '2026-11-08', reason: 'Known home-travel purpose',
    trips: [{ residence: { optionId: '691955639858126848,691956554887487506,691956554887487508', content: '中国/四川省/成都市' }, departureTime: '2026-05-18 09' }],
    materials: [{ path: material, kind: 'support' }] };
  const result = envelope(await writer.call(toolName, { input: draft, execution: { dryRun: true } }));
  assert.equal(result.operation, 'oa.expense.home.draft'); assert.equal(result.data.dryRun, true);
  assert.equal(result.data.businessComplete, false); assert.equal(result.data.draftSaved, false); assert.equal(result.data.requestId, null); assert.equal(result.data.execution, null);
  assert.ok(result.data.missingFacts.some((fact: string) => fact.includes('收款')));
  assert.equal(f.history.length, 0, 'Discovery and home dry-run must not log in, check remote metadata or create a request.');
});

test('home operations.prepare checks its granted material root before credentials or HTTP', async t => {
  const f = await fixture(t), material = join(f.home, 'ungranted-home-support.pdf'); await writeFile(material, '%PDF-1.7\nSynthetic support');
  const root = join(f.home, 'home-materials'); await mkdir(root, { mode: 0o700 });
  const config = { ...f.config, env: { ...f.config.env, FIXTURE_KEY: undefined, FIXTURE_SECRET: undefined } };
  const writer = await createToolExecutor({ config, allowWrite: true, fileRoots: [root], tools: ['oa.expense.home.draft', 'operations.prepare'] });
  const draft = { operation: 'oa.expense.home.draft', expenseType: 'home-travel', mode: 'incomplete', reimburseeName: 'Synthetic reimbursee',
    applicationDate: '2026-11-08', reason: 'Known home-travel purpose', trips: [{ departureTime: '2026-05-18 09' }], materials: [{ path: material, kind: 'support' }] };
  const denied = envelope(await writer.call('huaqing_operations_prepare', { input: draft }), 4);
  assert.equal(denied.error.code, 'FILE_READ_NOT_ALLOWED');
  assert.equal(f.history.length, 0, 'The permission error must precede missing credentials and every HTTP request.');
});

test('a successful MCP write remains successful when the outer deadline arrives after its durable commit', async t => {
  const f = await fixture(t); await f.login(); const writer = await createToolExecutor({ config: f.config, allowWrite: true, timeoutMs: 1000 });
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  const finish = LocalState.prototype.finishExecution;
  t.mock.method(LocalState.prototype, 'finishExecution', function(this: LocalState, ...args: Parameters<LocalState['finishExecution']>) {
    const value = finish.apply(this, args); if (args[1].status === 'succeeded') clock += 1001; return value;
  });
  const result = envelope(await writer.call('huaqing_oa_expense_amend', { input, execution: { confirm: true, idempotencyKey: 'mcp-commit' } }));
  assert.equal(result.data.execution.status, 'succeeded'); assert.equal(result.data.targetRequestId, requestId);
  const before = f.history.length;
  const again = envelope(await writer.call('huaqing_oa_expense_amend', { input, execution: { confirm: true, idempotencyKey: 'mcp-commit' } }));
  assert.equal(again.data.readback, 'cached'); assert.equal(f.history.length, before);
  assert.equal(f.history.filter(row => row.path.endsWith('/saveFormData')).length, 1);
});

test('MCP timeout after a dispatched save preserves exit11 and the same read-only recovery target', async t => {
  const f = await fixture(t); await f.login();
  const writer = await createToolExecutor({ config: f.config, allowWrite: true, timeoutMs: 1000,
    tools: ['oa.expense.amend', 'operations.status', 'operations.reconcile'] });
  let clock = 0; t.mock.method(performance, 'now', () => clock); t.mock.timers.enable({ apis: ['setTimeout'] });
  f.setStall(); f.onSave(() => { queueMicrotask(() => { clock += 1000; t.mock.timers.tick(1000); }); });
  const failed = envelope(await writer.call('huaqing_oa_expense_amend', { input, execution: { confirm: true, idempotencyKey: 'mcp-timeout' } }), 11);
  assert.equal(failed.error.retryable, false); assert.equal(failed.data.objectId, null);
  const before = f.history.length;
  envelope(await writer.call('huaqing_oa_expense_amend', { input, execution: { confirm: true, idempotencyKey: 'mcp-timeout' } }), 11);
  const status = envelope(await writer.call('huaqing_operations_status', { input: { executionId: failed.data.executionId } }));
  assert.equal(status.data.status, 'uncertain');
  assert.equal(f.history.length, before);
  const observed = envelope(await writer.call('huaqing_operations_reconcile', { input: { ...input, executionId: failed.data.executionId } }));
  assert.equal(observed.data.amendmentObserved, true); assert.equal(observed.data.execution.status, 'uncertain');
  assert.equal(f.history.filter(row => row.path.endsWith('/saveFormData')).length, 1);
});
