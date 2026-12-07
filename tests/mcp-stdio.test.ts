import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchMcp } from './helpers/mcp-client.js';

const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const modern = (params: Record<string, unknown> = {}) => ({ ...params, _meta: meta });
const marker = 'MCP_PRIVATE_FIXTURE';
const operatorId = '9007199254740993123';
const requestId = '9007199254740993999';
const raw = (JSON as JSON & { rawJSON(text: string): object }).rawJSON;
type Client = Awaited<ReturnType<typeof launchMcp>>;
function result(message: Record<string, unknown>): Record<string, unknown> {
  assert.equal(message.error, undefined);
  assert.ok(message.result && typeof message.result === 'object');
  return message.result as Record<string, unknown>;
}

async function legacy(client: Client) {
  const initialized = result(await client.request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'huaqing-fixture', version: '1' },
  }));
  assert.equal(initialized.protocolVersion, '2025-11-25');
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

test('offline OA file inspection gives CLI and MCP the same ordered digests within authorized roots', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-mcp-file-inspect-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'materials');
  await mkdir(root, { mode: 0o700 });
  const pdf = Buffer.from('%PDF-1.7\nSynthetic material\n%%EOF\n');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const paths = [join(root, 'support.pdf'), join(root, 'original.png')];
  const outside = join(home, 'outside.pdf');
  await Promise.all([writeFile(paths[0]!, pdf), writeFile(paths[1]!, png), writeFile(outside, pdf)]);
  const expected = { files: [
    { index: 0, sha256: createHash('sha256').update(pdf).digest('hex'), mediaType: 'application/pdf', byteLength: pdf.length },
    { index: 1, sha256: createHash('sha256').update(png).digest('hex'), mediaType: 'image/png', byteLength: png.length },
  ] };
  const cli = spawnSync(process.execPath, [entry, 'oa', 'file', 'inspect', '--input', '-', '--format', 'json', '--non-interactive'], {
    input: JSON.stringify({ paths }), encoding: 'utf8', timeout: 10000, env: { HUAQING_CONFIG_HOME: home },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).data, expected);

  const client = await launchMcp(t, { fileRoots: [root], tools: ['oa.file.inspect'] });
  await legacy(client);
  const name = 'huaqing_oa_file_inspect';
  const listed = result(await client.request('tools/list'));
  const tools = listed.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.deepEqual(tools.map(tool => tool.name), [name]);
  assert.equal(tools[0]?.annotations.readOnlyHint, true);
  const call = async (paths: string[]) => result(await client.request('tools/call', { name, arguments: { input: { paths } } }));
  const allowed = await call(paths);
  assert.deepEqual((allowed.structuredContent as { data: unknown }).data, expected);
  const denied = await call([paths[0]!, outside]);
  assert.deepEqual((denied.structuredContent as { data: unknown }).data, null);
  assert.equal((denied.structuredContent as { error: { code: string } }).error.code, 'FILE_READ_NOT_ALLOWED');
  assert.equal(JSON.stringify(denied).includes(outside), false);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('modern and legacy stdio share explicit write grants and static material roots without client-root requests', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-mcp-grants-')); t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json'), root = join(home, 'materials'); await mkdir(root, { mode: 0o700 });
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'test', profiles: { test: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi', tenantKey: 'fixture', corpId: 'fixture',
      operatorId, appKeyRef: 'env:ABSENT_KEY', appSecretRef: 'env:ABSENT_SECRET' } } }));
  for (const useModern of [true, false]) {
    const client = await launchMcp(t, { configPath, allowWrite: true, fileRoots: [root], tools: ['oa.expense.amend', 'oa.expense.materials.check', 'operations.prepare'] });
    if (!useModern) await legacy(client);
    const params = (value: Record<string, unknown> = {}) => useModern ? modern(value) : value;
    const listed = result(await client.request('tools/list', params()));
    const tools = listed.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['huaqing_oa_expense_amend', 'huaqing_oa_expense_materials_check', 'huaqing_operations_prepare']);
    assert.equal(tools.find(tool => tool.name === 'huaqing_oa_expense_amend')?.annotations.readOnlyHint, false);
    const input = { targetRequestId: requestId, updates: { reason: { expected: 'Original text', value: 'Confirmed text' } } };
    const called = result(await client.request('tools/call', params({ name: 'huaqing_oa_expense_amend', arguments: { input, execution: { dryRun: true } } })));
    assert.equal((called.structuredContent as { data: { dryRun: boolean } }).data.dryRun, true);
    const denied = result(await client.request('tools/call', params({ name: 'huaqing_oa_expense_amend', arguments: { input } })));
    assert.equal((denied._meta as Record<string, unknown>)['huaqing/exitCode'], 10);
    assert.equal(client.messages.some(message => message.method === 'roots/list'), false);
    client.child.stdin.end(); assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
  }
});

test('bad JSON, invalid UTF-8 and incomplete EOF close with a fixed safe diagnostic', { timeout: 15000 }, async (t) => {
  for (const [bytes, end] of [
    [Buffer.from(`{"private":"${marker}",BAD}\n`), false], [Buffer.from([0xff, 10]), false],
    [Buffer.from('{"jsonrpc":"2.0"'), true], [Buffer.from([0xe4]), true],
  ] as const) {
    const client = await launchMcp(t);
    client.sendRaw(bytes);
    if (end) client.child.stdin.end();
    const closed = await client.completion;
    assert.equal(closed.code, 6);
    assert.match(closed.stderr, /MCP_PROTOCOL_INVALID/);
    assert.equal(closed.stderr.includes(marker), false);
    assert.deepEqual(client.messages, []);
  }
});

test('oversized unfinished input cannot keep the server buffering indefinitely', { timeout: 15000 }, async (t) => {
  const client = await launchMcp(t);
  client.sendRaw(Buffer.alloc(8 * 1024 * 1024 + 64 * 1024 + 1, 32));
  const closed = await client.completion;
  assert.equal(closed.code, 6);
  assert.match(closed.stderr, /MCP_INPUT_TOO_LARGE/);
  assert.deepEqual(client.messages, []);
});

test('modern discovery and calls use the SDK codec and expose only selected tools', { timeout: 15000 }, async (t) => {
  const client = await launchMcp(t, { tools: ['system.info'] });
  const unsupported = await client.request('server/discover', {
    _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': marker },
  });
  assert.equal((unsupported.error as { code: number }).code, -32602);
  assert.equal(JSON.stringify(unsupported).includes(marker), false);
  const date = await client.request('server/discover', {
    _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' },
  });
  const versionError = date.error as { code: number; data: { requested: string; supported: string[] } };
  assert.equal(versionError.code, -32022);
  assert.equal(versionError.data.requested, '1900-01-01');
  assert.ok(versionError.data.supported.includes('2026-07-28'));
  const discovery = result(await client.request('server/discover', modern()));
  assert.equal(discovery.resultType, 'complete');
  assert.ok((discovery.supportedVersions as string[]).includes('2026-07-28'));
  const listed = result(await client.request('tools/list', modern()));
  assert.equal(listed.ttlMs, 0);
  assert.equal(listed.cacheScope, 'private');
  const tools = listed.tools as { name: string; inputSchema: unknown; outputSchema: unknown }[];
  assert.deepEqual(tools.map(tool => tool.name), ['huaqing_system_info']);
  assert.ok(tools[0]!.inputSchema && tools[0]!.outputSchema);
  const badCursor = await client.request('tools/list', modern({ cursor: 'unsupported-cursor' }));
  assert.equal((badCursor.error as { code: number }).code, -32602);
  const called = result(await client.request('tools/call', modern({ name: tools[0]!.name, arguments: { input: {} } })));
  assert.equal(called.resultType, 'complete');
  const envelope = called.structuredContent as { ok: boolean; operation: string; data: { node: string } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.operation, 'system.info');
  assert.equal(envelope.data.node, process.version);
  const hidden = await client.request('tools/call', modern({ name: 'huaqing_auth_login', arguments: { input: {} } }));
  assert.equal((hidden.error as { code: number }).code, -32602);
  const unknown = await client.request(`secret-method-${marker}`, modern());
  assert.equal((unknown.error as { code: number }).code, -32601);
  assert.equal(JSON.stringify(unknown).includes(marker), false);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('legacy initialization shares the same input validation and clean EOF lifecycle', { timeout: 15000 }, async (t) => {
  const client = await launchMcp(t);
  await legacy(client);
  const listed = result(await client.request('tools/list'));
  assert.deepEqual((listed.tools as { name: string }[]).map(tool => tool.name), ['huaqing_oa_city_search', 'huaqing_system_info']);
  const called = result(await client.request('tools/call', { name: 'huaqing_system_info', arguments: { input: { private: marker } } }));
  assert.equal(called.resultType, undefined);
  assert.equal(called.isError, true);
  assert.equal((called._meta as Record<string, unknown>)['huaqing/exitCode'], 2);
  assert.equal(JSON.stringify(called).includes(marker), false);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('a request burst cannot create more than the bounded pending work', { timeout: 15000 }, async (t) => {
  const client = await launchMcp(t);
  await legacy(client);
  client.sendRaw(Array.from({ length: 33 }, (_, index) => JSON.stringify({
    jsonrpc: '2.0', id: index + 100, method: 'tools/call',
    params: { name: 'huaqing_system_info', arguments: { input: {} } },
  }) + '\n').join(''));
  const closed = await client.completion;
  assert.equal(closed.code, 6);
  assert.match(closed.stderr, /MCP_RESOURCE_LIMIT/);
});

async function oa(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-mcp-oa-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests: string[] = [];
  let personStarted!: () => void, exchangeStarted!: () => void;
  const person = new Promise<void>(resolve => { personStarted = resolve; });
  const exchange = new Promise<void>(resolve => { exchangeStarted = resolve; });
  const wire: { path: string; body: string; user: string | null }[] = [];
  const control = { stallRefresh: false, stallPerson: true, largeTodo: false, todoStatus: 200, stalled: false, personClosed: false };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const path = url.pathname;
      wire.push({ path, body: Buffer.concat(chunks).toString('utf8'), user: url.searchParams.get('userid') });
      requests.push(path);
      response.setHeader('content-type', 'application/json');
      if (path.endsWith('/authorize')) response.end(JSON.stringify({ errcode: 0, code: 'MCP_FIXTURE_CODE' }));
      else if (path.endsWith('/access_token')) response.end(JSON.stringify({
        errcode: 0, accessToken: 'MCP_FIXTURE_ACCESS', refreshToken: 'MCP_FIXTURE_REFRESH', expires_in: 60,
      }));
      else if (path.endsWith('/refresh_token')) {
        exchangeStarted();
        if (control.stallRefresh) response.write('{"errcode":');
        else response.end(JSON.stringify({ errcode: 0, accessToken: 'MCP_FIXTURE_ACCESS', refreshToken: 'MCP_FIXTURE_REFRESH', expires_in: 7200 }));
      } else if (!control.stallPerson && path.endsWith('/queryEmployee')) {
        response.end(JSON.stringify({ message: { errcode: '0' }, data: {
          current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, user_id: '99', username: marker }],
        } }));
      } else if (path.endsWith('/getToDoWorkflowRequestList')) {
        response.statusCode = control.todoStatus;
        const data = Array.from({ length: control.largeTodo ? 100 : 1 }, (_, index) => ({
          requestid: raw((BigInt(requestId) + BigInt(index)).toString()),
          requestname: control.largeTodo ? '"'.repeat(4096) : 'Synthetic todo', workflowid: 17, private: marker,
        }));
        response.end(JSON.stringify({ message: { errcode: '0' }, data }));
      } else if (path.endsWith('/getWorkflowRequest')) {
        response.end(JSON.stringify({ message: { errcode: '0' }, data: {
          workflowBaseInfo: { requestId: raw(requestId), workflowId: 17, flowStatus: { code: 0, desc: 'Synthetic draft' } },
          formData: { dataDetails: [{ fieldId: 'fixture-amount', content: raw('0.100000000000000001') }] }, private: marker,
        } }));
      } else if (path.endsWith('/getFieldById')) {
        response.end(JSON.stringify({ message: { errcode: '0' }, formFields: [{
          id: raw('9007199254740994001'), dataKey: 'fixture-amount', componentKey: 'Money',
          required: false, delete: false, subFormId: raw('9007199254740994003'), private: marker,
        }] }));
      } else {
        control.stalled = true;
        response.on('close', () => { control.personClosed = true; });
        response.write('{"message":');
        personStarted();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { const done = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections(); await done; });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture',
    profiles: { fixture: { connections: { oa: 'oa' } } }, connections: { oa: {
      provider: 'oa', environment: 'test', baseUrl: `http://127.0.0.1:${address.port}/papi/openapi`,
      tenantKey: 'fixture', corpId: 'fixture', operatorId, appKeyRef: 'env:MCP_APP_KEY', appSecretRef: 'env:MCP_APP_SECRET',
    } } }), { mode: 0o600 });
  const env = { PATH: process.env.PATH, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 117).toString('base64'),
    MCP_APP_KEY: 'MCP_FIXTURE_KEY', MCP_APP_SECRET: marker };
  await new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [entry, 'auth', 'login', '--config', configPath, '--format', 'json'], {
      env, timeout: 10_000, killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) reject(new Error('Synthetic OA login failed.'));
      else { assert.equal(JSON.parse(stdout).ok, true); resolve(); }
    });
    child.stdin?.end();
  });
  function cli(operation: string, input: Record<string, unknown>): Promise<{ code: number; envelope: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [entry, 'api', 'call', operation, '--input', '-', '--config', configPath, '--format', 'json'], {
        env, timeout: 10_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(new Error('Synthetic CLI process failed.')); return; }
        assert.equal(stderr, '');
        assert.equal(stdout.includes(marker), false);
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, envelope: JSON.parse(stdout) as Record<string, unknown> });
      });
      child.stdin?.end(JSON.stringify(input));
    });
  }
  return { env, configPath, requests, person, exchange, control, wire, cli };
}

test('MCP and CLI share OA actor, lossless workflow/form results and authentication/permission errors', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  f.control.stallPerson = false;
  const client = await launchMcp(t, { env: f.env, configPath: f.configPath });
  result(await client.request('server/discover', modern()));
  for (const [operation, input] of [
    ['oa.workflow.todo', { pageSize: 1 }], ['oa.workflow.detail', { requestId }],
    ['oa.workflow.fields', { formId: '9007199254740994005' }],
  ] as const) {
    const tool = result(await client.request('tools/call', modern({ name: `huaqing_${operation.replaceAll('.', '_')}`, arguments: { input } })));
    const direct = await f.cli(operation, input);
    assert.equal(direct.code, 0);
    assert.deepEqual((tool.structuredContent as { data: unknown }).data, direct.envelope.data);
    assert.equal(JSON.stringify(tool).includes(marker), false);
  }
  for (const status of [401, 403]) {
    f.control.todoStatus = status;
    const tool = result(await client.request('tools/call', modern({ name: 'huaqing_oa_workflow_todo', arguments: { input: {} } })));
    const direct = await f.cli('oa.workflow.todo', {});
    assert.equal((tool._meta as Record<string, unknown>)['huaqing/exitCode'], status === 401 ? 3 : 4);
    assert.equal(tool.isError, true);
    assert.deepEqual((tool.structuredContent as { error: unknown }).error, direct.envelope.error);
    const error = direct.envelope.error as { code: string; hint?: string; retryable: boolean };
    if (status === 401) {
      assert.equal(error.code, 'OA_AUTH_FAILED');
      assert.equal(error.retryable, false);
      assert.match(error.hint ?? '', /恢复应用会话/u);
    }
  }
  const count = f.wire.length;
  const invalid = result(await client.request('tools/call', modern({ name: 'huaqing_oa_workflow_todo', arguments: { input: { pageSize: 0 } } })));
  assert.equal((invalid._meta as Record<string, unknown>)['huaqing/exitCode'], 2);
  assert.equal(f.wire.length, count);
  for (const request of f.wire.filter(value => value.path.endsWith('/getToDoWorkflowRequestList'))) {
    assert.match(request.body, new RegExp(`"userid":${operatorId}[,}]`));
  }
  for (const request of f.wire.filter(value => value.path.endsWith('/getWorkflowRequest') || value.path.endsWith('/getFieldById'))) assert.equal(request.user, operatorId);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('a peer that stops reading stdout cannot hold buffered responses forever', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  f.control.stallPerson = false;
  f.control.largeTodo = true;
  const child = spawn(process.execPath, [entry, 'mcp', 'serve', '--stdio', '--config', f.configPath], { env: f.env, stdio: 'pipe' });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    child.stdin.destroy();
    await closed;
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const initialized = new Promise<void>(resolve => child.stdout.once('data', () => { child.stdout.pause(); resolve(); }));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'backpressure-fixture', version: '1' },
  } }) + '\n');
  await initialized;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const exit = once(child, 'exit');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: {
    name: 'huaqing_oa_workflow_todo', arguments: { input: { pageSize: 100 } },
  } }) + '\n');
  const [code] = await exit;
  assert.equal(code, 5);
  assert.match(stderr, /MCP_OUTPUT_TIMEOUT/);
  assert.equal(stderr.includes(marker), false);
});

test('EOF during stdout backpressure still exits after bounded cleanup', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  f.control.stallPerson = false;
  f.control.largeTodo = true;
  const child = spawn(process.execPath, [entry, 'mcp', 'serve', '--stdio', '--config', f.configPath], { env: f.env, stdio: 'pipe' });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    child.stdin.destroy();
    await closed;
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const initialized = new Promise<void>(resolve => child.stdout.once('data', () => { child.stdout.pause(); resolve(); }));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'eof-backpressure-fixture', version: '1' },
  } }) + '\n');
  await initialized;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const exit = once(child, 'exit');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: {
    name: 'huaqing_oa_workflow_todo', arguments: { input: { pageSize: 100 } },
  } }) + '\n');
  // Wait for the oversized response to reach the paused pipe before closing input.
  if (child.stdout.readableLength === 0) await once(child.stdout, 'readable');
  assert.ok(child.stdout.readableLength > 0);
  child.stdin.end();
  const [code] = await exit;
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('cancellation aborts real provider work without an MCP response and the channel remains usable', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  const client = await launchMcp(t, { env: f.env, configPath: f.configPath });
  await legacy(client);
  client.send({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: {
    name: 'huaqing_oa_person_resolve', arguments: { input: { id: operatorId } },
  } });
  await f.person;
  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 100, reason: marker } });
  const status = result(await client.request('tools/call', { name: 'huaqing_auth_status', arguments: { input: {} } }));
  assert.equal((status.structuredContent as { ok: boolean }).ok, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.control.personClosed, true);
  assert.equal(client.messages.some(message => message.id === 100), false);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('a server-owned deadline returns real uncertain authentication state and does not replay refresh', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  f.control.stallRefresh = true;
  const client = await launchMcp(t, { env: f.env, configPath: f.configPath, timeoutMs: 1000 });
  await legacy(client);
  const called = result(await client.request('tools/call', {
    name: 'huaqing_oa_person_resolve', arguments: { input: { id: operatorId }, execution: { timeoutMs: 300 } },
  }));
  assert.equal(called.isError, true);
  assert.equal((called._meta as Record<string, unknown>)['huaqing/exitCode'], 11);
  const content = called.structuredContent as { error: { code: string }; meta: { status: string } };
  assert.equal(content.error.code, 'AUTH_SESSION_UNCERTAIN');
  assert.equal(content.meta.status, 'uncertain');
  const state = result(await client.request('tools/call', { name: 'huaqing_auth_status', arguments: { input: {} } }));
  assert.equal(((state.structuredContent as { data: { status: string } }).data.status), 'uncertain');
  assert.equal(f.requests.filter(path => path.endsWith('/refresh_token')).length, 1);
  assert.equal(JSON.stringify(called).includes(marker), false);
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
});

test('EOF aborts pending provider work and closes without waiting for its request deadline', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  const client = await launchMcp(t, { env: f.env, configPath: f.configPath });
  await legacy(client);
  client.send({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: {
    name: 'huaqing_oa_person_resolve', arguments: { input: { id: operatorId } },
  } });
  await f.person;
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
  assert.equal(client.messages.some(message => message.id === 100), false);
  assert.equal(f.control.personClosed, true);
});

test('EOF during refresh retains uncertainty for a new MCP process to inspect without replay', { timeout: 15000 }, async (t) => {
  const f = await oa(t);
  f.control.stallRefresh = true;
  const client = await launchMcp(t, { env: f.env, configPath: f.configPath });
  await legacy(client);
  client.send({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: {
    name: 'huaqing_oa_person_resolve', arguments: { input: { id: operatorId } },
  } });
  await f.exchange;
  client.child.stdin.end();
  assert.deepEqual(await client.completion, { code: 0, signal: null, stderr: '' });
  assert.equal(client.messages.some(message => message.id === 100), false);
  const resumed = await launchMcp(t, { env: f.env, configPath: f.configPath });
  await legacy(resumed);
  const status = result(await resumed.request('tools/call', { name: 'huaqing_auth_status', arguments: { input: {} } }));
  assert.equal((status.structuredContent as { data: { status: string } }).data.status, 'uncertain');
  assert.equal(f.requests.filter(path => path.endsWith('/refresh_token')).length, 1);
  resumed.child.stdin.end();
  assert.deepEqual(await resumed.completion, { code: 0, signal: null, stderr: '' });
});
