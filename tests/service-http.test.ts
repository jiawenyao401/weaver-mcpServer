import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { readServiceConfig } from '../src/service/config.js';
import { startService } from '../src/service/http.js';

const operatorId = '9007199254740993123';
const requestId = '9007199254740993999';
const fileId = '9007199254740993777';
const material = Buffer.from('%PDF-1.4\nfixture\n');
function address(server: ReturnType<typeof createServer>) {
  const value = server.address();
  assert.ok(value && typeof value === 'object');
  return `http://127.0.0.1:${value.port}`;
}

test('remote tools scope authentication, operator verification and business to the same service', async t => {
  const home = await mkdtemp(join(tmpdir(), 'oa-service-m8-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths: string[] = [];
  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname;
    paths.push(path);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    let value: unknown;
    if (path === '/oauth2/authorize') value = { errcode: 0, code: 'test-code' };
    if (path === '/oauth2/access_token') {
      const body = JSON.parse(text);
      if (body.app_key === 'test-app' && body.app_secret === 'test-secret')
        value = { errcode: 0, accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expires_in: 7200 };
    }
    if (path.endsWith('/queryEmployee')) value = { errcode: 0, data: {
      current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, user_id: '10', username: 'Synthetic Employee' }],
    } };
    if (path.endsWith('/getToDoWorkflowRequestList')) value = { errcode: 0, data: [{ requestid: requestId, requestname: 'Synthetic request', workflowid: '17' }] };
    if (path === '/api/file/v2/common/upload') {
      assert.ok(text.includes(material.toString()));
      value = { message: { errcode: 0 }, data: { fileid: fileId, name: 'test.pdf', extName: 'pdf' } };
    }
    if (path === `/api/file/v2/common/download/${fileId}`) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment', 'Content-Length': material.length });
      res.end(material);
      return;
    }
    res.writeHead(value ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value ?? { errcode: 1 }));
  });
  await new Promise<void>((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const core = join(home, 'core.json'), config = join(home, 'service.json'), master = join(home, 'key');
  await writeFile(master, randomBytes(32).toString('base64'), { mode: 0o600 });
  await writeFile(core, JSON.stringify({ schemaVersion: 1, profiles: { test: { connections: { oa: 'oa-test' } } },
    connections: { 'oa-test': { provider: 'oa', environment: 'test', baseUrl: address(upstream),
      tenantKey: 'synthetic', corpId: 'synthetic', operatorId, appKeyRef: 'env:M8_OA_APP_KEY', appSecretRef: 'env:M8_OA_APP_SECRET' } } }));
  const manager = randomBytes(32).toString('hex'), agent = randomBytes(32).toString('hex');
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  await writeFile(config, JSON.stringify({ coreConfig: core, stateHome: join(home, 'state'), masterKeyFile: master,
    listenHost: '127.0.0.1', listenPort: 0, timeoutMs: 5000, principals: [
      { profile: 'test', tokenSha256: hash(manager), manageAuth: true, tools: [], allowWrite: false },
      { profile: 'test', tokenSha256: hash(agent), manageAuth: false, tools: ['oa.workflow.todo', 'oa.file.inspect', 'oa.file.upload', 'oa.file.download'], allowWrite: true },
    ] }));
  const service = await startService(await readServiceConfig(config));
  t.after(() => { service.closeAllConnections(); service.close(); });
  async function connect(token: string) {
    const client = new Client({ name: 'test-fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(address(service) + '/mcp'),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    t.after(() => client.close());
    return client;
  }
  const admin = await connect(manager), business = await connect(agent);
  assert.deepEqual((await admin.listTools()).tools.map(tool => tool.name),
    ['oa_auth_login', 'oa_auth_status', 'oa_auth_refresh', 'oa_auth_logout']);
  assert.deepEqual(new Set((await business.listTools()).tools.map(tool => tool.name)),
    new Set(['huaqing_oa_workflow_todo', 'huaqing_oa_file_inspect', 'huaqing_oa_file_upload', 'huaqing_oa_file_download']));
  await assert.rejects(business.callTool({ name: 'oa_auth_status', arguments: { input: { connection: 'oa-test' } } }), /unavailable/i);
  const call = (name: string, input: Record<string, string>) => admin.callTool({ name, arguments: { input } });
  const login = { connection: 'oa-test', operatorId, appKey: 'test-app', appSecret: 'test-secret' };
  const unbound = await business.callTool({ name: 'huaqing_oa_workflow_todo', arguments: { input: {} } });
  assert.equal(unbound.isError, true);
  assert.equal(paths.length, 0);
  assert.equal((await call('oa_auth_login', { ...login, operatorId: '42' })).isError, true);
  assert.equal(paths.length, 0);
  const loggedIn = await call('oa_auth_login', login);
  assert.equal(loggedIn.isError, false, JSON.stringify(loggedIn.structuredContent));
  assert.equal(JSON.stringify(loggedIn).includes('test-secret'), false);
  assert.ok(paths.includes('/oauth2/access_token'));
  assert.ok(paths.some(path => path.endsWith('/queryEmployee')));
  const todo = await business.callTool({ name: 'huaqing_oa_workflow_todo', arguments: { input: {} } });
  assert.equal(todo.isError, false, JSON.stringify(todo.structuredContent));
  assert.ok(JSON.stringify(todo.structuredContent).includes(requestId));
  const bytes = material;
  const upload = await fetch(address(service) + '/materials', { method: 'POST', headers: {
    Authorization: `Bearer ${agent}`, 'X-OA-Filename': 'test.pdf', 'X-OA-SHA256': createHash('sha256').update(bytes).digest('hex'),
  }, body: bytes });
  assert.equal(upload.status, 201, `material staging status ${upload.status}`);
  const { materialId } = await upload.json() as { materialId: string };
  const inspect = await business.callTool({ name: 'huaqing_oa_file_inspect', arguments: { input: { materialIds: [materialId] } } });
  assert.equal(inspect.isError, false, JSON.stringify(inspect.structuredContent));
  assert.equal(JSON.stringify(inspect.structuredContent).includes(home), false);
  const send = () => business.callTool({ name: 'huaqing_oa_file_upload', arguments: {
    input: { materialId }, execution: { idempotencyKey: 'service-file-fixture', confirm: true },
  } });
  const oaFile = await send();
  assert.equal(oaFile.isError, false, JSON.stringify(oaFile.structuredContent));
  assert.ok(JSON.stringify(oaFile.structuredContent).includes(fileId));
  assert.equal((await send()).isError, false);
  assert.equal(paths.filter(path => path === '/api/file/v2/common/upload').length, 1);
  const savedFile = await business.callTool({ name: 'huaqing_oa_file_download', arguments: { input: { fileId } } });
  assert.equal(savedFile.isError, false, JSON.stringify(savedFile.structuredContent));
  const downloadId = (savedFile.structuredContent as { data: { materialId: string } }).data.materialId;
  assert.equal(JSON.stringify(savedFile.structuredContent).includes(home), false);
  const downloaded = await fetch(address(service) + '/materials/' + downloadId, { headers: { Authorization: `Bearer ${agent}` } });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await call('oa_auth_refresh', { connection: 'oa-test' })).isError, false);
  assert.equal((await call('oa_auth_logout', { connection: 'oa-test' })).isError, false);
  assert.equal((await business.callTool({ name: 'huaqing_oa_workflow_todo', arguments: { input: {} } })).isError, true);
});
