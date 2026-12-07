import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOaFilePreview } from '../src/providers/oa/file-preview.js';
import { runOaAuth } from '../src/providers/oa/session.js';
import { readUpstreamError } from '../src/runtime/errors.js';

const origin = 'https://oa.example.invalid';
const prefix = '/papi/openapi';
const personPath = `${prefix}/api/hrm/restful/queryEmployee`;
const previewPath = `${prefix}/api/file/online/getFilePreviewUrl`;
const operatorId = '9007199254740993111';
const fileId = '9223372036854775807';
const token = 'SYNTHETIC_PREVIEW_ACCESS';
const privateText = 'SYNTHETIC_PREVIEW_PRIVATE';
const input = { fileId, plugType: 'YOZO_FCS' };

function reply(data: unknown) {
  return Response.json({ message: { errcode: '0', errmsg: privateText }, data });
}

async function fixture(t: TestContext, response: (url: URL, request?: RequestInit) => Response) {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-oa-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture',
    profiles: { fixture: { connections: { oa: 'oa' } } }, connections: { oa: { provider: 'oa', environment: 'test',
      baseUrl: `${origin}${prefix}`, tenantKey: 'synthetic-tenant', corpId: 'fixture', operatorId,
      appKeyRef: 'env:APP_KEY', appSecretRef: 'env:APP_SECRET' } },
  }), { mode: 0o600 });
  const calls: string[] = [];
  const context = { config: { configPath, env: { HUAQING_STATE_HOME: join(root, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 138).toString('base64'), APP_KEY: 'SYNTHETIC_PREVIEW_KEY',
    APP_SECRET: 'SYNTHETIC_PREVIEW_SECRET' } }, profile: 'fixture', signal: new AbortController().signal, timeoutMs: 5000 };
  t.mock.method(globalThis, 'fetch', async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    assert.equal(url.origin, origin);
    calls.push(url.pathname);
    switch (url.pathname) {
      case `${prefix}/oauth2/authorize`: return Response.json({ errcode: 0, code: 'SYNTHETIC_PREVIEW_CODE' });
      case `${prefix}/oauth2/access_token`:
        return Response.json({ errcode: 0, accessToken: token, refreshToken: 'SYNTHETIC_PREVIEW_REFRESH', expires_in: 7200 });
      case personPath:
        assert.deepEqual(JSON.parse(String(init?.body)).ids, [operatorId]);
        return reply({ current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: 'Synthetic operator' }] });
      default:
        assert.equal(url.pathname, previewPath);
        assert.deepEqual(Object.fromEntries(url.searchParams), { userid: operatorId, access_token: token });
        assert.equal(init?.method, 'POST');
        assert.equal(init?.redirect, 'manual');
        assert.equal(init?.credentials, 'omit');
        return response(url, init);
    }
  });
  await runOaAuth('login', context);
  calls.length = 0;
  return { calls, run: (raw: unknown) => runOaFilePreview(raw, context) };
}

test('OA preview preserves the exact Long and signature, and calls only the chosen OA preview service once', async t => {
  let plugType = input.plugType;
  const previewUrl = 'http://192.0.2.1:8088/fcscloud/view/preview/document?ticket=a%2fb%3d&signature=A%2BB';
  const f = await fixture(t, (_url, request) => {
    assert.equal(String(request?.body), `{"fileId":${fileId},"plugType":"${plugType}"}`);
    return reply({ previewUrl, raw: privateText });
  });
  for (plugType of ['YOZO_FCS', 'WPS_MIDDLE_STATION_GENERIC']) {
    assert.deepEqual(await f.run({ fileId, plugType }), { fileId, plugType, previewUrl });
  }
  assert.deepEqual(f.calls, [personPath, previewPath, personPath, previewPath]);
});

test('OA preview rejects inexact IDs, omitted/unsupported providers and identity overrides before any request', async t => {
  const f = await fixture(t, () => assert.fail('invalid preview input must never contact OA'));
  for (const raw of [{ ...input, fileId: Number(fileId) }, { ...input, fileId: '9223372036854775808' },
    { ...input, fileId: '000123' }, { fileId }, { ...input, plugType: 'WPS' }, { ...input, userid: operatorId },
    { ...input, access_token: token }]) {
    await assert.rejects(f.run(raw), { code: 'OA_FILE_PREVIEW_INPUT_INVALID', exitCode: 2 });
  }
  assert.deepEqual(f.calls, []);
});

test('OA preview stops on remote refusal or unsafe link, including redirects and session credential echoes', async t => {
  let response = Response.json({ message: { errcode: '1200311', errmsg: privateText } });
  const f = await fixture(t, () => response);
  await assert.rejects(f.run(input), error => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, 'OA_BUSINESS_ERROR');
    assert.equal(readUpstreamError(error)?.code, '1200311');
    assert.equal(error.message.includes(privateText), false);
    return true;
  });
  response = new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid' } });
  await assert.rejects(f.run(input), { code: 'OA_HTTP_ERROR' });
  response = reply(null);
  await assert.rejects(f.run(input), { code: 'OA_FILE_PREVIEW_RESPONSE_INVALID' });
  for (const previewUrl of [undefined, 'javascript:alert(1)', 'https://user:pass@preview.invalid/',
    'https:///preview.invalid/', 'https://preview.invalid/?access%5Ftoken=outside', `https://preview.invalid/?ticket=${token}`,
    `https://preview.invalid/?unrelated=%&ticket=%53${token.slice(1)}`]) {
    response = reply({ previewUrl });
    await assert.rejects(f.run(input), error => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'OA_LINK_RESPONSE_INVALID');
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
  assert.equal(f.calls.filter(path => path === previewPath).length, 10);
});
