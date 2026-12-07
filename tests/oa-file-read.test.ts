import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOaAuth } from '../src/providers/oa/session.js';
import { execute } from '../src/runtime/execute.js';
import { readUpstreamError } from '../src/runtime/errors.js';

const prefix = '/papi/openapi';
const operatorId = '9007199254740993111';
const fileId = '9007199254740993112';
const otherId = '9007199254740993113';
const missingId = '9007199254740993114';
const token = 'SYNTHETIC_FILE_ACCESS';
const privateText = 'SYNTHETIC_FILE_PRIVATE';
const tenant = 'synthetic-tenant';
const infoPath = `${prefix}/api/file/v2/common/file/queryFileInfo`;
const downloadPath = `${prefix}/api/file/v2/common/download/${fileId}`;
const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;

function reply(data: unknown) { return Response.json({ message: { errcode: '0', errmsg: privateText }, data }); }
async function fixture(t: TestContext, response: (url: URL, request: RequestInit | undefined) => Response) {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-oa-file-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json'), output = join(root, 'output');
  await mkdir(output);
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture',
    profiles: { fixture: { connections: { oa: 'oa' } } }, connections: { oa: { provider: 'oa', environment: 'test',
      baseUrl: `https://oa.example.invalid${prefix}`, tenantKey: tenant, corpId: 'fixture', operatorId,
      appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET' } },
  }), { mode: 0o600 });
  const calls: string[] = [];
  const controller = new AbortController();
  const context = { config: { configPath, env: { HUAQING_STATE_HOME: join(root, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 137).toString('base64'), APP_KEY: 'SYNTHETIC_FILE_KEY',
    APP_SECRET: 'SYNTHETIC_FILE_SECRET' } }, profile: 'fixture', signal: controller.signal, timeoutMs: 5000 };
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    assert.equal(url.origin, 'https://oa.example.invalid');
    calls.push(url.pathname);
    switch (url.pathname) {
      case `${prefix}/oauth2/authorize`: return Response.json({ errcode: 0, code: 'SYNTHETIC_FILE_CODE' });
      case `${prefix}/oauth2/access_token`: return Response.json({ errcode: 0, accessToken: token, refreshToken: 'SYNTHETIC_FILE_REFRESH', expires_in: 7200 });
      case `${prefix}/api/hrm/restful/queryEmployee`:
        assert.deepEqual(JSON.parse(String(init?.body)).ids, [operatorId]);
        return reply({ current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: 'Synthetic operator' }] });
      default:
        assert.equal(url.searchParams.get('access_token'), token);
        assert.equal(init?.redirect, 'manual');
        assert.equal(init?.credentials, 'omit');
        return response(url, init);
    }
  });
  await runOaAuth('login', context);
  calls.length = 0;
  return { output, calls, controller, run: (operation: string, input: Record<string, unknown>) => execute(operation, input, context) };
}

test('OA file info uses authorized pagination, precise long IDs and bounded metadata projection', async t => {
  const f = await fixture(t, (url, init) => {
    assert.equal(url.pathname, infoPath);
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body), function (this: unknown, key: string, value: unknown, context?: { source?: string }) {
      return typeof value === 'number' && (key === 'userid' || Array.isArray(this)) ? { long: context?.source } : value;
    });
    const { pageNo } = body;
    assert.deepEqual(body, { fileIdList: [fileId, otherId, missingId].map(long => ({ long })), tenantKey: tenant,
      auth: true, queryAll: false, pageNo, pageSize: 3, module: 'document', userid: { long: operatorId } });
    const row = pageNo === 1 ? { fileId: raw(fileId), fileName: '测试.pdf', type: 'application/pdf', size: '6', module: 'document',
      extName: 'pdf', tenantKey: tenant, uploadUserName: privateText } : { fileid: raw(otherId), name: 'second.txt', size: 4 };
    return reply({ pageNo, pageSize: 1, totalCount: 2, hasNext: pageNo === 1, result: [row] });
  });
  const result = await f.run('oa.file.info', { fileIds: [fileId, otherId, missingId], module: 'document' });
  assert.deepEqual(result, { items: [
    { fileId, fileName: '测试.pdf', sizeBytes: 6, contentType: 'application/pdf', module: 'document', extName: 'pdf' },
    { fileId: otherId, fileName: 'second.txt', sizeBytes: 4, contentType: null, module: null, extName: null },
  ], missingFileIds: [missingId] });
  assert.equal(f.calls.filter(path => path === infoPath).length, 2);
  assert.equal(JSON.stringify(result).includes(privateText), false);
});

test('OA file info rejects scope overrides, foreign metadata and an incomplete page', async t => {
  let page: unknown;
  const f = await fixture(t, () => reply(page));
  for (const input of [{ fileIds: [fileId], tenantKey: 'other' }, { fileIds: [fileId], userid: operatorId },
    { fileIds: [fileId, fileId] }, { fileIds: ['9223372036854775808'] }]) {
    await assert.rejects(f.run('oa.file.info', input), { exitCode: 2 });
  }
  assert.deepEqual(f.calls, []);
  for (page of [
    { pageNo: 1, pageSize: 1, totalCount: 1, hasNext: false, result: [{ fileId: otherId, fileName: 'test', size: 1 }] },
    { pageNo: 1, pageSize: 1, totalCount: 1, hasNext: false, result: [{ fileId, fileName: 'test', size: 1, tenantKey: 'other' }] },
    { pageNo: 1, pageSize: 1, totalCount: 1, hasNext: false, result: [] },
  ]) await assert.rejects(f.run('oa.file.info', { fileIds: [fileId] }), { code: 'OA_FILE_RESPONSE_INVALID' });
});

test('OA download pins the authorized path, publishes binary bytes privately and refuses overwrite', async t => {
  const bytes = Buffer.from([0, 20, 255, 80]);
  const f = await fixture(t, (url, init) => {
    assert.equal(url.pathname, downloadPath);
    assert.equal(init?.method, 'GET');
    assert.deepEqual(Object.fromEntries(url.searchParams), { userid: operatorId, module: 'workflow', access_token: token });
    assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity');
    return new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'content-length': '4',
      'content-disposition': 'attachment; filename="../../ignore.bin"' } });
  });
  const targetPath = join(f.output, 'chosen.bin'), input = { fileId, targetPath, module: 'workflow' };
  const result = await f.run('oa.file.download', input);
  assert.deepEqual(result, { fileId, path: await realpath(targetPath), bytes: 4, sha256: createHash('sha256').update(bytes).digest('hex'),
    contentType: 'application/octet-stream' });
  assert.deepEqual(await readFile(targetPath), bytes);
  assert.equal((await stat(targetPath)).mode & 0o077, 0);
  await assert.rejects(f.run('oa.file.download', input), { code: 'FILE_TARGET_EXISTS' });
  assert.equal(f.calls.filter(path => path === downloadPath).length, 1);
  assert.deepEqual(await readdir(f.output), ['chosen.bin']);
});

test('OA download rejects HTTP-200 business errors, redirects and oversized streams without publishing a file', async t => {
  let response: Response;
  const f = await fixture(t, () => response);
  const targetPath = join(f.output, 'blocked.bin'), input = { fileId, targetPath, maxBytes: 3 };
  response = Response.json({ message: { errcode: '100001', errmsg: privateText } });
  await assert.rejects(f.run('oa.file.download', input), error => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, 'OA_BUSINESS_ERROR');
    assert.deepEqual(readUpstreamError(error), { code: '100001', stage: 'oa-business' });
    assert.equal(error.message.includes(privateText), false);
    return true;
  });
  response = new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid' } });
  await assert.rejects(f.run('oa.file.download', input), { code: 'OA_HTTP_ERROR' });
  response = new Response(new Uint8Array([1, 2, 3, 4]));
  await assert.rejects(f.run('oa.file.download', input), { code: 'DOWNLOAD_LIMIT_EXCEEDED' });
  response = new Response('<html>Login</html>', { headers: { 'content-type': 'text/html' } });
  await assert.rejects(f.run('oa.file.download', input), { code: 'OA_PROTOCOL_ERROR' });
  assert.deepEqual(await readdir(f.output), []);

  const jsonFile = '{"file":"content"}';
  response = new Response(jsonFile, { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment' } });
  const jsonPath = join(f.output, 'chosen.json');
  await f.run('oa.file.download', { fileId, targetPath: jsonPath });
  assert.equal(await readFile(jsonPath, 'utf8'), jsonFile);
});
