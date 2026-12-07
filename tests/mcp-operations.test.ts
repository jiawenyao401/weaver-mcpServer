import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProtocolError, ProtocolErrorCode, type CallToolResult } from '@modelcontextprotocol/server';
import { createToolExecutor } from '../src/mcp-server/operations.js';
import { findOperation } from '../src/catalog/operations.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { Ajv, type AnySchema } from 'ajv';
import { loadConfig, saveDefaultProfile } from '../src/runtime/config.js';
import { execute } from '../src/runtime/execute.js';
import { CliError } from '../src/runtime/errors.js';
import { failureEnvelope } from '../src/runtime/envelope.js';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-mcp-operations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, config: { configPath: join(directory, 'config.json'), env: { HUAQING_STATE_HOME: join(directory, 'state') } } };
}

function envelope(result: CallToolResult, exitCode = 0) {
  assert.equal(result._meta?.['huaqing/exitCode'], exitCode);
  assert.equal(result.isError, exitCode !== 0);
  assert.equal(result.content.length, 1);
  const text = result.content[0];
  assert.ok(text?.type === 'text');
  const body = JSON.parse(text.text);
  assert.deepEqual(result.structuredContent, body);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, exitCode === 0);
  assert.ok(body.meta.requestId.length > 0);
  return body;
}

test('MCP tools without configuration expose only explicitly permitted local information', async (t) => {
  const f = await fixture(t);
  const executor = await createToolExecutor({ config: f.config });
  const tools = await executor.list();
  assert.deepEqual(tools.map(tool => tool.name), ['huaqing_oa_city_search', 'huaqing_system_info']);
  assert.equal(tools[0]?.annotations?.readOnlyHint, true);
  assert.equal(tools[0]?.annotations?.openWorldHint, false);
  const result = envelope(await executor.call('huaqing_system_info', { input: {} }));
  assert.equal(result.operation, 'system.info');
  assert.equal(result.data.node, process.version);
  const city = envelope(await executor.call('huaqing_oa_city_search', { input: { query: '四川省 成都市' } }));
  assert.equal(city.data.matchedCount, 1);
  assert.equal(city.data.items[0].content, '中国/四川省/成都市');
  const schema = tools.find(tool => tool.name === 'huaqing_oa_city_search')!.outputSchema;
  assert.equal(new Ajv({ strict: true }).compile(schema as AnySchema)(city), true);
});

test('MCP discovery and calls use the fixed startup profile and environment with fresh configuration', async (t) => {
  const f = await fixture(t);
  const connection = { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
    tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:ABSENT_KEY', appSecretRef: 'env:ABSENT_SECRET' };
  const source = {
    schemaVersion: 1, defaultProfile: 'first',
    profiles: { first: { connections: { oa: 'first-oa' } }, second: { connections: { oa: 'second-oa' } } },
    connections: { 'first-oa': { ...connection, operatorId: '9007199254740993123' }, 'second-oa': { ...connection, operatorId: '42' } },
  };
  const save = () => writeFile(f.config.configPath, JSON.stringify(source), { mode: 0o600 });
  await save();
  const executor = await createToolExecutor({ config: f.config });
  const tools = await executor.list();
  assert.deepEqual(tools.map(tool => tool.name), [
    'huaqing_oa_workflow_form_options', 'huaqing_oa_workflow_form_candidates', 'huaqing_oa_workflow_request_decision_options', 'huaqing_oa_workflow_draft_routes',
    'huaqing_oa_file_info', 'huaqing_oa_file_preview', 'huaqing_oa_city_search', 'huaqing_system_info', 'huaqing_auth_status', 'huaqing_oa_person_resolve', 'huaqing_oa_identity_show',
    'huaqing_oa_workflow_todo', 'huaqing_oa_workflow_todo_count', 'huaqing_oa_workflow_detail', 'huaqing_oa_workflow_request_get',
    'huaqing_oa_workflow_request_actions', 'huaqing_oa_workflow_request_list_mine', 'huaqing_oa_workflow_request_list_handled',
    'huaqing_oa_workflow_request_list_all', 'huaqing_oa_workflow_request_logs', 'huaqing_oa_workflow_draft_list', 'huaqing_oa_workflow_draft_inspect',
    'huaqing_oa_workflow_approval_data_list', 'huaqing_oa_workflow_approval_data_get', 'huaqing_oa_workflow_approval_data_batch_get',
    'huaqing_oa_workflow_form_context', 'huaqing_oa_workflow_form_info', 'huaqing_oa_workflow_search', 'huaqing_oa_workflow_form_resolve', 'huaqing_oa_workflow_fields',
  ]);
  assert.equal(tools.find(tool => tool.name === 'huaqing_oa_workflow_search')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'huaqing_oa_workflow_todo')?.title, '查询我的审批待办');
  assert.equal(tools.find(tool => tool.name === 'huaqing_oa_workflow_form_context')?.title, '取得普通流程新建或续填所需的字段和原值');
  // Function-only clients, including AgentOS, retain these three properties and discard MCP title.
  const cards = tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }));
  for (const [operation, name, label] of [
    ['oa.workflow.todo', 'huaqing_oa_workflow_todo', '查询我的审批待办'],
    ['oa.workflow.form.context', 'huaqing_oa_workflow_form_context', '取得普通流程新建或续填所需的字段和原值'],
  ] as const) {
    const card = cards.find(item => item.name === name);
    assert.equal(card?.description, label + '。 ' + findOperation(operation)!.description);
    assert.deepEqual(card.parameters.required, ['input']);
  }
  assert.equal(tools.find(tool => tool.name === 'huaqing_oa_workflow_form_resolve')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'huaqing_oa_file_info')?.annotations?.readOnlyHint, true);
  for (const name of ['huaqing_oa_file_preview', 'huaqing_oa_workflow_approval_data_get', 'huaqing_oa_workflow_approval_data_batch_get',
    'huaqing_oa_workflow_request_actions', 'huaqing_oa_workflow_request_list_mine', 'huaqing_oa_workflow_request_list_handled',
    'huaqing_oa_workflow_request_list_all', 'huaqing_oa_workflow_request_logs', 'huaqing_oa_workflow_draft_list', 'huaqing_oa_workflow_draft_inspect']) {
    assert.equal(tools.find(tool => tool.name === name)?.annotations?.readOnlyHint, true);
  }
  assert.equal(tools.some(tool => tool.name === 'huaqing_oa_file_download'), false);
  const restricted = await createToolExecutor({ config: f.config, tools: ['system.info'] });
  await assert.rejects(restricted.call('huaqing_auth_status', { input: {} }), { code: ProtocolErrorCode.InvalidParams });
  source.defaultProfile = 'second';
  Object.assign(f.config.env, { HUAQING_PROFILE: 'second', HUAQING_STATE_HOME: join(f.directory, 'changed-state') });
  await save();
  const first = envelope(await executor.call('huaqing_auth_status', { input: {} }));
  assert.equal(first.data.profile, 'first');
  assert.equal(first.data.operatorId, '9007199254740993123');
  source.connections['first-oa'].operatorId = '9007199254740993125';
  await save();
  const changed = envelope(await executor.call('huaqing_auth_status', { input: {} }));
  assert.equal(changed.data.profile, 'first');
  assert.equal(changed.data.operatorId, '9007199254740993125');
  await assert.rejects(access(join(f.directory, 'state')), { code: 'ENOENT' });
  await assert.rejects(access(join(f.directory, 'changed-state')), { code: 'ENOENT' });
  delete (source.profiles.first.connections as { oa?: string }).oa;
  await save();
  assert.deepEqual((await executor.list()).map(tool => tool.name), ['huaqing_oa_city_search', 'huaqing_system_info']);
  await assert.rejects(executor.call('huaqing_auth_status', { input: {} }), { code: ProtocolErrorCode.InvalidParams });
});

test('MCP tool selections are explicit and hidden or write tools cannot be invoked directly', async (t) => {
  const f = await fixture(t);
  const executor = await createToolExecutor({ config: f.config, tools: ['system.info'] });
  assert.deepEqual((await executor.list()).map(tool => tool.name), ['huaqing_system_info']);
  for (const name of ['huaqing_auth_login', 'huaqing_profile_use', 'huaqing_oa_identity_verify', 'hidden-secret-marker']) {
    await assert.rejects(executor.call(name, { input: {} }), error => {
      assert.ok(error instanceof ProtocolError);
      assert.equal(error.code, ProtocolErrorCode.InvalidParams);
      assert.equal(error.message.includes('hidden-secret-marker'), false);
      return true;
    });
  }
  for (const tools of [[], ['system.info', 'system.info'], ['profile.use'], ['secret-marker']]) {
    await assert.rejects(createToolExecutor({ config: f.config, tools }), error => {
      assert.equal((error as { code: string }).code, 'MCP_TOOL_SELECTION_INVALID');
      assert.equal(String(error).includes('secret-marker'), false);
      return true;
    });
  }
  await assert.rejects(createToolExecutor({ config: f.config, timeoutMs: 0 }), { code: 'INVALID_TIMEOUT' });
  await assert.rejects(createToolExecutor({ config: f.config, profile: 'missing' }), { code: 'CONFIG_NOT_FOUND' });
});

test('OA download is an opt-in MCP tool that publishes only to an authorized parent', async t => {
  const f = await fixture(t);
  const downloadRoot = join(f.directory, 'downloads');
  const outside = join(f.directory, 'outside');
  const nested = join(downloadRoot, 'nested');
  const alias = join(downloadRoot, 'alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const fileId = '9007199254740993112';
  const operation = 'oa.file.download';
  const toolName = 'huaqing_oa_file_download';
  await mkdir(nested, { recursive: true, mode: 0o700 });
  await mkdir(outside, { mode: 0o700 });
  await symlink(outside, join(downloadRoot, 'escape'), linkType);
  Object.assign(f.config.env, {
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 123).toString('base64'),
    FIXTURE_KEY: 'MCP_DOWNLOAD_KEY', FIXTURE_SECRET: 'MCP_DOWNLOAD_SECRET',
  });
  await writeFile(f.config.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET', operatorId: '17' } },
  }), { mode: 0o600 });
  await assert.rejects(createToolExecutor({ config: f.config, tools: [operation], allowWrite: true, fileRoots: [downloadRoot] }),
    { code: 'MCP_TOOL_SELECTION_INVALID' });
  const executor = await createToolExecutor({ config: f.config, tools: [operation], downloadRoots: [downloadRoot] });
  const [tool] = await executor.list();
  assert.equal(tool?.name, toolName);
  assert.equal(tool.annotations?.readOnlyHint, false);
  assert.ok(tool.description?.includes(await realpath(downloadRoot)));
  let requests = 0;
  let replaceParent = false;
  let moveAlias = false;
  const bytes = Buffer.from([1, 2, 3, 255]);
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    requests++;
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'MCP_DOWNLOAD_CODE' });
    if (path.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: 'MCP_DOWNLOAD_ACCESS', refreshToken: 'MCP_DOWNLOAD_REFRESH', expires_in: 7200 });
    if (path.endsWith('/queryEmployee')) {
      return Response.json({ message: { errcode: 0 }, data: { current: 1, pageSize: 100, total: 1, data: [{ id: '17', username: 'Fixture operator' }] } });
    }
    assert.ok(path.endsWith(`/api/file/v2/common/download/${fileId}`));
    if (replaceParent) {
      await rename(nested, join(downloadRoot, 'previous-nested'));
      await mkdir(nested, { mode: 0o700 });
    }
    if (moveAlias) return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await unlink(alias);
        await symlink(outside, alias, linkType);
        controller.enqueue(bytes);
        controller.close();
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/octet-stream' } });
    return new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } });
  });
  const call = (targetPath: string) => executor.call(toolName, { input: { fileId, targetPath } });
  for (const blocked of [join(outside, 'a.bin'), join(downloadRoot, 'escape', 'a.bin'), join(downloadRoot, 'missing', 'a.bin')]) {
    assert.equal(envelope(await call(blocked), 4).error.code, 'FILE_WRITE_NOT_ALLOWED');
  }
  assert.equal(envelope(await call('relative.bin'), 2).error.code, 'OA_FILE_INPUT_INVALID');
  assert.equal(requests, 0);
  await runOaAuth('login', { config: f.config, signal: new AbortController().signal });
  const target = join(downloadRoot, 'result.bin');
  const done = envelope(await call(target));
  assert.equal(done.data.path, await realpath(target));
  assert.deepEqual(await readFile(target), bytes);
  assert.equal(envelope(await call(target), 2).error.code, 'FILE_TARGET_EXISTS');
  await symlink(target, join(downloadRoot, 'existing-link.bin'), 'file');
  assert.equal(envelope(await call(join(downloadRoot, 'existing-link.bin')), 2).error.code, 'FILE_TARGET_EXISTS');
  replaceParent = true;
  assert.equal(envelope(await call(join(nested, 'moved.bin')), 6).error.code, 'FILE_WRITE_CONTEXT_CHANGED');
  await assert.rejects(access(join(nested, 'moved.bin')), { code: 'ENOENT' });
  await assert.rejects(access(join(outside, 'a.bin')), { code: 'ENOENT' });
  replaceParent = false;
  await symlink(nested, alias, linkType);
  moveAlias = true;
  assert.equal(envelope(await call(join(alias, 'late.bin')), 6).error.code, 'FILE_WRITE_CONTEXT_CHANGED');
  assert.deepEqual(await readdir(nested), []);
  assert.deepEqual(await readdir(outside), []);
  assert.equal(requests, 8);
});

test('each MCP call has its own total deadline and preserves caller cancellation', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  Object.assign(f.config.env, {
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 121).toString('base64'),
    FIXTURE_KEY: 'MCP_FIXTURE_KEY', FIXTURE_SECRET: 'MCP_FIXTURE_SECRET',
  });
  await writeFile(f.config.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET', operatorId: '17' } },
  }), { mode: 0o600 });
  let caller: AbortController | undefined;
  let businessStarted = () => {};
  let clock = 0;
  let providerTimeout = false;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'MCP_FIXTURE_CODE' });
    if (path.endsWith('/access_token')) return Response.json({ errcode: 0, accessToken: 'MCP_FIXTURE_ACCESS', refreshToken: 'MCP_FIXTURE_REFRESH', expires_in: 7200 });
    if (providerTimeout) {
      // Synchronous provider work can observe its absolute deadline before the outer timer runs.
      clock += 1001;
      return Response.json({ errcode: 0, data: [] });
    }
    businessStarted();
    queueMicrotask(() => caller?.abort());
    return new Promise<Response>(() => {});
  });
  await runOaAuth('login', { config: f.config, signal: new AbortController().signal });
  const executor = await createToolExecutor({ config: f.config, timeoutMs: 1000 });
  Object.assign(f.config.env, { HUAQING_STATE_HOME: join(f.directory, 'different-state'), FIXTURE_SECRET: 'changed-secret' });
  assert.equal(envelope(await executor.call('huaqing_auth_status', { input: {} })).data.status, 'active');
  // Freeze the clock during real file/state setup, then explicitly fire the server deadline first.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => clock);
  const dispatched = new Promise<void>(resolve => { businessStarted = resolve; });
  const pending = executor.call('huaqing_oa_workflow_todo', { input: {}, execution: { timeoutMs: 20 } });
  await Promise.race([dispatched, pending.then(() => { throw new Error('Expected a pending OA request before expiring the MCP deadline.'); })]);
  clock = 20;
  t.mock.timers.tick(20);
  const timedOut = envelope(await pending, 5);
  assert.equal(timedOut.error.code, 'TIMEOUT');
  assert.equal(timedOut.error.retryable, true);
  caller = new AbortController();
  const cancelled = envelope(await executor.call('huaqing_oa_workflow_todo', { input: {} }, caller.signal), 130);
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.notEqual(cancelled.meta.requestId, timedOut.meta.requestId);
  providerTimeout = true;
  const provider = envelope(await executor.call('huaqing_oa_workflow_todo', { input: {} }), 5);
  assert.equal(provider.error.code, 'OA_TIMEOUT');
  assert.equal(provider.error.retryable, false);
  assert.notEqual(provider.meta.requestId, timedOut.meta.requestId);
});

test('MCP preserves an actual uncertain OA session as exit 11 without replaying authentication', async (t) => {
  const f = await fixture(t);
  Object.assign(f.config.env, {
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 122).toString('base64'),
    FIXTURE_KEY: 'MCP_UNCERTAIN_KEY', FIXTURE_SECRET: 'MCP_UNCERTAIN_SECRET',
  });
  await writeFile(f.config.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET', operatorId: '17' } },
  }), { mode: 0o600 });
  let requests = 0;
  const loginCancellation = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    requests++;
    if (new URL(String(url)).pathname.endsWith('/authorize')) return Response.json({ errcode: 0, code: 'MCP_UNCERTAIN_CODE' });
    // Interrupt after token dispatch; filesystem scheduling must not choose the failure phase.
    queueMicrotask(() => loginCancellation.abort());
    return new Promise<Response>(() => {});
  });
  await assert.rejects(runOaAuth('login', { config: f.config, timeoutMs: 3000, signal: loginCancellation.signal }), {
    code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11,
  });
  const executor = await createToolExecutor({ config: f.config });
  const failure = envelope(await executor.call('huaqing_oa_workflow_todo', { input: {} }), 11);
  assert.equal(failure.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(failure.error.retryable, false);
  assert.equal(failure.meta.status, 'uncertain');
  assert.equal(envelope(await executor.call('huaqing_auth_status', { input: {} })).data.status, 'uncertain');
  assert.equal(requests, 2);
});

test('tool arguments are closed and success and failure structured results match the advertised envelope schema', async (t) => {
  const f = await fixture(t);
  const executor = await createToolExecutor({ config: f.config, timeoutMs: 100 });
  const info = (await executor.list()).find(tool => tool.name === 'huaqing_system_info');
  assert.ok(info?.outputSchema);
  const ajv = new Ajv({ strict: true });
  const valid = ajv.compile(info.outputSchema as AnySchema);
  assert.equal(valid(envelope(await executor.call(info.name, { input: {} }))), true);
  for (const args of [
    {}, { input: {}, profile: 'secret-marker' }, { input: {}, output: '/tmp/secret-marker' },
    { input: {}, execution: { config: 'secret-marker' } }, { input: {}, execution: { confirm: true } },
    { input: {}, execution: { timeoutMs: 101 } }, { input: {}, execution: { timeoutMs: '1' } },
    { input: { operatorId: 'secret-marker' } }, { input: { snapshot: { path: 'secret-marker' } } },
  ]) {
    const failure = envelope(await executor.call(info.name, args), 2);
    assert.equal(failure.error.code, 'INVALID_INPUT');
    assert.equal(valid(failure), true);
    assert.equal(JSON.stringify(failure).includes('secret-marker'), false);
  }
  const uncertain = failureEnvelope('system.info', new CliError('SYNTHETIC_UNCERTAIN', 'The result is uncertain.', {
    exitCode: 11, retryable: true, details: { private: 'secret-marker' },
  }), 'public-request-id');
  assert.equal(uncertain.exitCode, 11);
  assert.equal(uncertain.envelope.meta.status, 'uncertain');
  assert.equal(uncertain.envelope.error.retryable, false);
  assert.equal(valid(uncertain.envelope), true);
  assert.equal(Object.hasOwn(uncertain.envelope, 'exitCode'), false);
  assert.equal(JSON.stringify(uncertain.envelope).includes('secret-marker'), false);
});

test('only validated immutable config snapshots can be reused by one invocation', async (t) => {
  const f = await fixture(t);
  const source = {
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture', corpId: 'fixture', appKeyRef: 'env:ABSENT_KEY', appSecretRef: 'env:ABSENT_SECRET', operatorId: '17' } },
  };
  await writeFile(f.config.configPath, JSON.stringify(source), { mode: 0o600 });
  const snapshot = await loadConfig(f.config);
  source.connections.oa.operatorId = '19';
  await writeFile(f.config.configPath, JSON.stringify(source), { mode: 0o600 });
  const data = await execute('auth.status', {}, { config: { ...f.config, snapshot }, profile: 'fixture', signal: new AbortController().signal });
  assert.equal((data as { operatorId: string }).operatorId, '17');
  assert.equal(await loadConfig({ ...f.config, snapshot }), snapshot);
  assert.equal(Object.isFrozen(snapshot.config.connections.oa), true);
  await assert.rejects(loadConfig({ ...f.config, snapshot: { path: snapshot.path, config: snapshot.config } }), { code: 'CONFIG_INVALID' });
  await assert.rejects(createToolExecutor({ config: f.config, profile: 'absent' }), { code: 'PROFILE_NOT_FOUND' });
  await assert.rejects(saveDefaultProfile({ ...f.config, snapshot }, 'fixture'), { code: 'CONFIG_INVALID' });
});
