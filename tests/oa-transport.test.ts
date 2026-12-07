import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { OaHttpError, OaTransport, type OaCallOptions, type OaRequest } from '../src/providers/oa/transport.js';
import { loadOaProfile, OaBudget, runOaAuth } from '../src/providers/oa/session.js';
import { CliError } from '../src/runtime/errors.js';

const BASE_URL = 'https://oa.example.invalid/papi/openapi';
const BUSINESS_PATH = '/api/workflow/list/paService/v1/getToDoWorkflowRequestList';
const SECRET = 'PRIVATE-TRANSPORT-SECRET-DO-NOT-PRINT';
const TOKEN = `${SECRET}+/%?&=`;
const encoder = new TextEncoder();

interface CapturedRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string;
  redirect: RequestRedirect;
  signal: AbortSignal;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function stub(respond: (request: CapturedRequest) => Response | Promise<Response> = () => jsonResponse({ errcode: 0, data: [] })) {
  const calls: CapturedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const captured = {
      url: new URL(request.url), method: request.method, headers: request.headers,
      body: await request.text(), redirect: request.redirect, signal: request.signal,
    };
    calls.push(captured);
    return respond(captured);
  };
  return { fetch, calls };
}

function transport(fetch: typeof globalThis.fetch, options: { baseUrl?: string; timeoutMs?: number; maxResponseBytes?: number; rejectUnsafeIntegers?: boolean } = {}) {
  return new OaTransport({ baseUrl: BASE_URL, environment: 'test', fetch, ...options });
}

function expectedError(code: string, exitCode: number) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError, 'Failures must use the public typed error.');
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.equal(error.retryable, false, 'Transport errors must not imply automatic replay is safe.');
    assert.ok(!inspect(error, { depth: 10 }).includes(SECRET), 'Public errors must not retain secret-bearing messages, details, or causes.');
    return true;
  };
}

function expectedHttpError(code: string, exitCode: number, transient: boolean, retryAfterMs?: number) {
  return (error: unknown) => {
    expectedError(code, exitCode)(error);
    assert.ok(error instanceof OaHttpError);
    assert.equal(error.transient, transient);
    assert.equal(error.retryAfterMs, retryAfterMs);
    assert.equal(Object.keys(error).includes('transient'), false, 'Internal replay metadata must not be serialized as public error fields.');
    assert.equal(Object.keys(error).includes('retryAfterMs'), false);
    return true;
  };
}

async function watchdog<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Transport failed to settle within the test watchdog.')), 1_000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function captureConsole(t: TestContext): string[] {
  const output: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { output.push(inspect(args)); });
  }
  return output;
}

function interruptJsonResult(t: TestContext, raw: string, kind: 'cancel' | 'timeout'): AbortSignal {
  const controller = new AbortController();
  let clock = 0;
  if (kind === 'timeout') t.mock.method(performance, 'now', () => clock);
  const original = JSON.parse;
  t.mock.method(JSON, 'parse', function (this: JSON, ...args: Parameters<typeof JSON.parse>) {
    try { return Reflect.apply(original, this, args); }
    finally {
      if (args[0] === raw) {
        if (kind === 'cancel') controller.abort(new Error(SECRET)); else clock = 51;
      }
    }
  });
  return controller.signal;
}

function uploadRequest(): OaRequest {
  return { method: 'POST', path: '/api/file/v2/common/upload', multipart: {
    kind: 'oa-document', tenantKey: 'SYNTHETIC_TENANT', name: 'application.pdf', userid: '9007199254740993123',
    file: new Blob(['%PDF-1.7\nsynthetic'], { type: 'application/pdf' }),
  } };
}

interface AuthFixture {
  name: string;
  request: { method: string; path: string; query?: Record<string, string>; json?: Record<string, string> };
  response: { httpStatus: number; body: Record<string, unknown> };
}

const authFixtures = JSON.parse(await readFile(new URL('./fixtures/oa/auth.json', import.meta.url), 'utf8')) as { cases: AuthFixture[] };

test('auth uses source-derived fixed routes, methods and field locations', async () => {
  const cases = [
    ['authorize-code', 'authorize'],
    ['exchange-access-token', 'token'],
    ['refresh-legacy-access-token-spelling', 'refresh'],
  ] as const;
  for (const [name, action] of cases) {
    const fixture = authFixtures.cases.find((item) => item.name === name);
    assert.ok(fixture);
    const wire = stub(() => jsonResponse(fixture.response.body, fixture.response.httpStatus));
    const result = await transport(wire.fetch).auth(action, fixture.request.query ?? fixture.request.json ?? {});
    assert.deepEqual(result, fixture.response.body);
    assert.equal(wire.calls.length, 1);
    const actual = wire.calls[0]!;
    assert.equal(actual.method, fixture.request.method);
    assert.equal(actual.url.origin, 'https://oa.example.invalid');
    assert.equal(actual.url.pathname, `/papi/openapi${fixture.request.path}`);
    assert.equal(actual.redirect, 'manual');
    assert.equal(actual.headers.get('accept'), '*/*');
    assert.equal(actual.url.searchParams.has('access_token'), false);
    if (action === 'authorize') {
      assert.deepEqual(Object.fromEntries(actual.url.searchParams), fixture.request.query);
      assert.equal(actual.body, '');
    } else {
      assert.equal(actual.url.search, '');
      assert.match(actual.headers.get('content-type') ?? '', /^application\/json\b/);
      assert.deepEqual(JSON.parse(actual.body), fixture.request.json);
    }
  }
});

test('business token injection preserves prefix, query data, body and caller input', async () => {
  for (const baseUrl of [BASE_URL, `${BASE_URL}/`]) {
    const wire = stub();
    const query = Object.freeze({ requestId: '9007199254740993123', search: '差旅 + / & ?' });
    const body = Object.freeze({ userid: '90001', pageNo: 1, pageSize: 2 });
    let tokenCalls = 0;
    await transport(wire.fetch, { baseUrl }).request({ method: 'POST', path: BUSINESS_PATH, query, json: body }, async (signal) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      tokenCalls++;
      return TOKEN;
    });
    assert.equal(tokenCalls, 1);
    assert.equal(wire.calls.length, 1);
    const actual = wire.calls[0]!;
    assert.equal(actual.url.pathname, `/papi/openapi${BUSINESS_PATH}`);
    assert.equal(actual.url.searchParams.get('access_token'), TOKEN);
    assert.equal(actual.url.searchParams.getAll('access_token').length, 1);
    assert.equal(actual.url.searchParams.has('accessToken'), false);
    assert.equal(actual.url.searchParams.get('requestId'), query.requestId);
    assert.equal(actual.url.searchParams.get('search'), query.search);
    assert.deepEqual(JSON.parse(actual.body), body);
    assert.equal(actual.headers.has('authorization'), false);
    assert.equal(Object.hasOwn(query, 'access_token'), false);
    assert.equal(Object.hasOwn(body, 'access_token'), false);
  }
});

test('GET sends no body and keeps ordinary business query fields', async () => {
  const wire = stub();
  await transport(wire.fetch).request({ method: 'GET', path: '/api/person', query: { userid: '90001' } }, async () => TOKEN);
  assert.equal(wire.calls[0]!.method, 'GET');
  assert.equal(wire.calls[0]!.body, '');
  assert.equal(wire.calls[0]!.url.searchParams.get('userid'), '90001');
});

test('workflow metadata negotiates legacy text/json with wildcard Accept without retrying', async () => {
  const fields = { message: { errcode: '0' }, formFields: [{ id: '9007199254740993123', subFormId: '-1' }] };
  const wire = stub(request => new Response(JSON.stringify(request.headers.get('accept') === 'application/json'
    ? { message: { errcode: '-10', errmsg: SECRET } }
    : fields), { headers: { 'content-type': 'text/json;charset=UTF-8' } }));
  assert.deepEqual(await transport(wire.fetch).request({ method: 'GET', path: '/workflow/v2/getFieldById',
    query: { userid: '90001', id: '1253299138274254854' } }, async () => TOKEN), fields);
  assert.equal(wire.calls.length, 1);
  assert.equal(wire.calls[0]!.headers.get('accept'), '*/*');
  assert.equal(wire.calls[0]!.headers.has('content-type'), false);
});

test('wildcard Accept still rejects non-JSON and oversized text/json responses', async () => {
  for (const [body, contentType, limit] of [
    [`<html>${SECRET}</html>`, 'text/html', 1024],
    [`<html>${SECRET}</html>`, 'text/json;charset=UTF-8', 1024],
    [JSON.stringify({ errcode: 0, data: SECRET.repeat(4) }), 'text/json;charset=UTF-8', 64],
  ] as const) {
    const wire = stub(() => new Response(body, { headers: { 'content-type': contentType } }));
    await assert.rejects(transport(wire.fetch, { maxResponseBytes: limit }).request({ method: 'GET', path: '/workflow/v2/getFieldById' },
      async () => TOKEN), expectedError('OA_PROTOCOL_ERROR', 6));
    assert.equal(wire.calls.length, 1);
    assert.equal(wire.calls[0]!.headers.get('accept'), '*/*');
  }
});

test('ordinary attachment multipart sends only the fixed source fields and query token', async () => {
  const bytes = Buffer.from('%PDF-1.7\nsynthetic attachment');
  let calls = 0;
  let tokens = 0;
  const client = transport(async (input, init) => {
    calls++;
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.pathname, '/papi/openapi/api/file/v2/common/upload');
    assert.deepEqual([...url.searchParams], [['access_token', TOKEN]]);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.headers.get('tenantKey'), 'SYNTHETIC_TENANT');
    assert.equal(request.headers.get('accept'), '*/*');
    assert.match(request.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/u);
    const form = await request.formData();
    assert.deepEqual([...form.keys()], ['module', 'name', 'userid', 'file']);
    assert.equal(form.get('module'), 'document');
    assert.equal(form.get('name'), '武 文斌申请单.pdf');
    assert.equal(form.get('userid'), '9007199254740993123');
    const file = form.get('file');
    assert.ok(file instanceof File);
    assert.equal(file.name, '武 文斌申请单.pdf');
    assert.equal(file.type, 'application/pdf');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    return jsonResponse({ errcode: 0, data: { fileid: '17', name: '武 文斌申请单.pdf', extName: 'pdf' } });
  });
  await client.request({ method: 'POST', path: '/api/file/v2/common/upload', multipart: {
    kind: 'oa-document', tenantKey: 'SYNTHETIC_TENANT', name: '武 文斌申请单.pdf', userid: '9007199254740993123',
    file: new Blob([bytes], { type: 'application/pdf' }),
  } } as OaRequest, async () => { tokens++; return TOKEN; });
  assert.equal(calls, 1);
  assert.equal(tokens, 1);
});

test('multipart endpoint, field, filename and size errors fail before credentials or HTTP', async () => {
  const multipart = { kind: 'oa-document', tenantKey: 'SYNTHETIC_TENANT', name: 'application.pdf', userid: '9007199254740993123',
    file: new Blob(['%PDF-1.7\nsynthetic'], { type: 'application/pdf' }) };
  const valid = { method: 'POST', path: '/api/file/v2/common/upload', multipart };
  const invalid = [
    { ...valid, method: 'GET' }, { ...valid, path: '/api/inc/file/v1/uploadFileSpilit' },
    { ...valid, path: '/api/file/v2/common/upload/' }, { ...valid, json: {} },
    { ...valid, query: { userid: '42' } }, { ...valid, query: { access_token: SECRET } },
    ...[{ kind: 'invoice' }, { module: 'other' }, { access_token: SECRET }, { headers: { authorization: SECRET } },
      { userid: '0' }, { userid: '17\n' }, { userid: 17 }, { tenantKey: '' }, { tenantKey: 't\r\nInjected: yes' },
      { tenantKey: 'x'.repeat(1025) }, { tenantKey: '租户' }, { name: '../a.pdf' }, { name: 'a\\b.pdf' },
      { name: 'a\nb.pdf' }, { name: 'a\u0085b.pdf' }, { name: '\ud800.pdf' },
      { name: 'x'.repeat(252) + '.pdf' }, { name: '😀'.repeat(64) + '.pdf' },
      { file: '%PDF-1.7' }, { file: new Blob(['%PDF-1.7'], { type: 'text/plain' }) },
      { file: new Blob([], { type: 'application/pdf' }) },
      { file: new Blob([new Uint8Array(16 * 1024 * 1024 + 1)], { type: 'application/pdf' }) },
    ].map(extra => ({ ...valid, multipart: { ...multipart, ...extra } })),
  ];
  let tokens = 0;
  const wire = stub();
  for (const request of invalid) await assert.rejects(transport(wire.fetch).request(request as OaRequest,
    async () => { tokens++; return TOKEN; }), expectedError('OA_REQUEST_INVALID', 2));
  assert.equal(tokens, 0);
  assert.equal(wire.calls.length, 0);
});

test('ordinary attachment HTTP failure is dispatched once without replaying its multipart body', async () => {
  const wire = stub(() => new Response('', { status: 503 }));
  await assert.rejects(transport(wire.fetch).request({ method: 'POST', path: '/api/file/v2/common/upload', multipart: {
    kind: 'oa-document', tenantKey: 'SYNTHETIC_TENANT', name: 'application.pdf', userid: '9007199254740993123',
    file: new Blob(['%PDF-1.7\nsynthetic'], { type: 'application/pdf' }),
  } } as OaRequest, async () => TOKEN), expectedHttpError('OA_HTTP_ERROR', 5, true));
  assert.equal(wire.calls.length, 1);
});

test('known write responses survive cancellation or deadline after successful JSON decoding', async (t) => {
  const body = { message: { errcode: '0', requestId: '9007199254740993123' }, data: { fileid: 'acknowledged-file-1' } };
  const raw = JSON.stringify(body);
  for (const [name, request] of [['upload', uploadRequest()], ['create-draft', {
    method: 'POST', path: '/api/workflow/core/paService/v1/doCreateRequest', json: { userid: '90001', isnextflow: 0 },
  }]] as const) {
    for (const kind of ['cancel', 'timeout'] as const) await t.test(`${name}: late ${kind}`, async child => {
      const signal = interruptJsonResult(child, raw, kind);
      const wire = stub(() => new Response(raw));
      assert.deepEqual(await transport(wire.fetch, { timeoutMs: 50 }).request(request, async () => TOKEN, { signal }), body);
      assert.equal(wire.calls.length, 1);
    });
  }
});

test('read, auth and unlisted POST responses keep strict deadline semantics without a write acknowledgement', async (t) => {
  const createPath = '/api/workflow/core/paService/v1/doCreateRequest';
  const calls: Array<{ name: string; request?: OaRequest }> = [
    { name: 'read-get', request: { method: 'GET', path: '/api/person' } },
    { name: 'read-post', request: { method: 'POST', path: BUSINESS_PATH, json: { pageNo: 1 } } },
    { name: 'auth' },
    { name: 'unlisted-post', request: { method: 'POST', path: '/api/other', json: {} } },
    { name: 'forged-query', request: { method: 'POST', path: '/api/other', query: { path: createPath }, json: {} } },
    { name: 'encoded-path', request: { method: 'POST', path: createPath.replace('doCreateRequest', '%64oCreateRequest'), json: {} } },
    { name: 'create-get', request: { method: 'GET', path: createPath } },
  ];
  for (const fixture of calls) for (const kind of ['cancel', 'timeout'] as const) await t.test(`${fixture.name}: late ${kind}`, async child => {
    const raw = JSON.stringify({ errcode: 0, data: { fileid: 'acknowledged-file-1' }, accessToken: 'FIXTURE_ACCESS', refreshToken: 'FIXTURE_REFRESH', expires_in: 7200 });
    const signal = interruptJsonResult(child, raw, kind);
    const wire = stub(() => new Response(raw));
    const client = transport(wire.fetch, { timeoutMs: 50 });
    const pending = fixture.request
      ? client.request(fixture.request, async () => TOKEN, { signal })
      : client.auth('token', { app_key: 'FIXTURE_KEY', app_secret: SECRET, code: 'FIXTURE_CODE', grant_type: 'authorization_code' }, { signal });
    await assert.rejects(pending, expectedError(kind === 'cancel' ? 'CANCELLED' : 'OA_TIMEOUT', kind === 'cancel' ? 130 : 5));
    assert.equal(wire.calls.length, 1);
  });
});

test('known write paths do not acknowledge malformed JSON or rejected business results', async (t) => {
  for (const [name, request] of [['upload', uploadRequest()], ['create-draft', {
    method: 'POST', path: '/api/workflow/core/paService/v1/doCreateRequest', json: { userid: '90001', isnextflow: 0 },
  }]] as const) for (const raw of ['{"errcode":0,"data":', '{"errcode":"DENIED","data":{"fileid":"not-acknowledged"}}']) {
    await t.test(`${name}: ${raw.includes('DENIED') ? 'business failure' : 'malformed JSON'}`, async child => {
      const signal = interruptJsonResult(child, raw, 'cancel');
      const wire = stub(() => new Response(raw));
      await assert.rejects(transport(wire.fetch).request(request, async () => TOKEN, { signal }), expectedError('CANCELLED', 130));
      assert.equal(wire.calls.length, 1);
    });
  }
});

test('invalid or missing token aborts before any business fetch', async () => {
  for (const token of ['', '   ', 'bad\ntoken']) {
    const wire = stub();
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => token),
      expectedError('OA_AUTH_FAILED', 3));
    assert.equal(wire.calls.length, 0);
  }
  const wire = stub();
  await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => {
    throw new Error(`Credential store failed with ${SECRET}`);
  }), expectedError('OA_AUTH_FAILED', 3));
  assert.equal(wire.calls.length, 0);
});

test('absolute URLs and path escaping cannot reach credentials or fetch', async () => {
  const paths = [
    '', 'https://other.example.invalid/api', '//other.example.invalid/api', '/api?access_token=override', '/api#fragment',
    '/../oauth2/authorize', '/api/../person', '/api/%2e%2e/person', '/api/%252e%252e/person',
    '/api/%2f..%2fperson', '/api\\..\\person', '/api/%ZZ/person',
    '/api/..;/person', '/api/%2e%2e%3b/person', '/api/%3b/person',
  ];
  for (const path of paths) {
    const wire = stub();
    let tokenCalls = 0;
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path }, async () => { tokenCalls++; return TOKEN; }),
      expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(tokenCalls, 0, 'Unsafe requests must fail before credential retrieval.');
    assert.equal(wire.calls.length, 0);
  }
});

test('callers cannot override authentication fields in business query or JSON', async () => {
  for (const name of ['access_token', 'accessToken', 'acessToken', 'refresh_token', 'app_secret']) {
    for (const placement of ['query', 'json'] as const) {
      const wire = stub();
      let tokenCalls = 0;
      await assert.rejects(transport(wire.fetch).request({ method: 'POST', path: BUSINESS_PATH, [placement]: { [name]: SECRET } },
        async () => { tokenCalls++; return TOKEN; }), expectedError('OA_REQUEST_INVALID', 2));
      assert.equal(tokenCalls, 0);
      assert.equal(wire.calls.length, 0);
    }
  }
});

test('all redirect statuses are rejected once with manual redirect mode', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const wire = stub(() => new Response(null, { status, headers: { location: `https://other.example.invalid/${SECRET}` } }));
    await assert.rejects(transport(wire.fetch).request({ method: 'POST', path: BUSINESS_PATH, json: { userid: '90001' } }, async () => TOKEN),
      expectedError('OA_HTTP_ERROR', 5));
    assert.equal(wire.calls.length, 1);
    assert.equal(wire.calls[0]!.redirect, 'manual');
  }
});

test('HTTP failures are typed and never replayed or expose upstream bodies', async (t) => {
  const logged = captureConsole(t);
  for (const [status, code, exit] of [
    [401, 'OA_AUTH_FAILED', 3], [403, 'OA_PERMISSION_DENIED', 4], [429, 'OA_RATE_LIMITED', 5],
    [400, 'OA_HTTP_ERROR', 5], [500, 'OA_HTTP_ERROR', 5], [503, 'OA_HTTP_ERROR', 5],
  ] as const) {
    const wire = stub(() => new Response(`${SECRET} https://oa.example.invalid/?access_token=${TOKEN}`, {
      status, headers: { 'content-type': 'text/html', 'retry-after': '1' },
    }));
    await assert.rejects(transport(wire.fetch).request({ method: 'POST', path: BUSINESS_PATH }, async () => TOKEN), expectedError(code, exit));
    assert.equal(wire.calls.length, 1);
  }
  assert.equal(logged.length, 0, 'Transport must leave all logging to the public runtime.');
});

test('fetch exceptions are sanitized and have no implicit retry', async (t) => {
  const logged = captureConsole(t);
  const wire = stub(() => { throw new TypeError(`Cannot fetch ${BASE_URL}?access_token=${SECRET}`); });
  await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN), expectedHttpError('OA_HTTP_ERROR', 5, true));
  assert.equal(wire.calls.length, 1);
  assert.equal(logged.length, 0);
});

test('numeric and string success markers work at either documented level', async () => {
  const cases = [
    { errcode: 0, data: [] }, { errcode: '0', data: [] },
    { message: { errcode: 0, errmsg: 'success' }, data: [] },
    { message: { errcode: '0', errmsg: 'success' }, data: [] },
    { errcode: '0', message: { errcode: 0 }, data: [] },
  ];
  for (const body of cases) {
    const wire = stub(() => jsonResponse(body));
    assert.deepEqual(await transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN), body);
  }
});

test('consistent nonzero OA markers distinguish auth failure from business failure', async () => {
  for (const body of [
    { errcode: 'FIXTURE_DENIED', errmsg: SECRET },
    { message: { errcode: 'FIXTURE_DENIED', errmsg: SECRET } },
    { errcode: 42, message: { errcode: '42', errmsg: SECRET } },
  ]) {
    const authWire = stub(() => jsonResponse(body));
    await assert.rejects(transport(authWire.fetch).auth('refresh', { grant_type: 'refresh_token', refresh_token: SECRET }),
      expectedError('OA_AUTH_FAILED', 3));
    assert.equal(authWire.calls.length, 1);
    const businessWire = stub(() => jsonResponse(body));
    await assert.rejects(transport(businessWire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
      expectedError('OA_BUSINESS_ERROR', 6));
    assert.equal(businessWire.calls.length, 1);
  }
});

test('missing, invalid or conflicting OA status markers fail closed', async () => {
  const invalid = [
    {}, { data: [] }, { message: 'success', data: [] }, { errcode: null }, { errcode: false }, { errcode: [] },
    { errcode: ' 0 ' },
    { errcode: 0, message: { errcode: 'FAIL', errmsg: SECRET } },
    { errcode: 'FAIL', message: { errcode: 0 } },
    { errcode: 'FAIL_A', message: { errcode: 'FAIL_B' } },
    { errcode: 0, message: { errcode: null } },
  ];
  for (const body of invalid) {
    const wire = stub(() => jsonResponse(body));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
      expectedError('OA_PROTOCOL_ERROR', 6));
  }
});

test('unexpected JSON shapes, malformed JSON, invalid UTF-8 and non-JSON fail safely', async () => {
  for (const response of [
    jsonResponse(null), jsonResponse([]), jsonResponse('success'), jsonResponse(0),
    new Response(`{"errcode":0,"data":"${SECRET}"`, { headers: { 'content-type': 'application/json' } }),
    new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }),
    new Response(`<html>${SECRET}</html>`, { headers: { 'content-type': 'text/html' } }),
    new Response(null, { status: 204 }),
  ]) {
    const wire = stub(() => response);
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
      expectedError('OA_PROTOCOL_ERROR', 6));
  }
});

test('large raw integer IDs retain exact decimal strings while ordinary numbers stay numeric', async () => {
  const raw = '{"errcode":0,"data":{"id":900719925474099312345,"negative":-900719925474099312345,"safe":9007199254740991,"small":42,"fraction":0.125}}';
  const wire = stub(() => new Response(raw, { headers: { 'content-type': 'application/json' } }));
  const result = await transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN);
  assert.deepEqual(result.data, {
    id: '900719925474099312345', negative: '-900719925474099312345', safe: 9007199254740991, small: 42, fraction: 0.125,
  });
});

test('non-finite or unsafe exponent numbers cannot silently round', async () => {
  for (const numeric of ['1e400', '-1e400', '1e-9999', '-1e-9999', '9007199254740993e0', '9007199254740993.0']) {
    const wire = stub(() => new Response(`{"errcode":0,"data":{"id":${numeric}}}`, { headers: { 'content-type': 'application/json' } }));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
      expectedError('OA_PROTOCOL_ERROR', 6));
  }
  const underflow = stub(() => new Response('{"errcode":1e-9999,"data":[]}', { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(transport(underflow.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
    expectedError('OA_PROTOCOL_ERROR', 6));
});

test('body size is bounded by bytes and oversized streams are cancelled', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(`{"errcode":0,"data":"${'x'.repeat(200)}`)); },
    cancel() { cancelled = true; },
  });
  const wire = stub(() => new Response(stream, { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(watchdog(transport(wire.fetch, { maxResponseBytes: 64 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_PROTOCOL_ERROR', 6));
  assert.equal(cancelled, true);

  const raw = JSON.stringify({ errcode: 0, data: '汉'.repeat(40) });
  const utf8 = stub(() => new Response(raw, { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(transport(utf8.fetch, { maxResponseBytes: Buffer.byteLength(raw) - 1 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
    expectedError('OA_PROTOCOL_ERROR', 6));
});

test('the exact response byte limit succeeds and declared length cannot bypass the reader limit', async () => {
  const raw = JSON.stringify({ errcode: 0, data: '汉' });
  const wire = stub(() => new Response(raw, { headers: { 'content-type': 'application/json' } }));
  assert.deepEqual(await transport(wire.fetch, { maxResponseBytes: Buffer.byteLength(raw) }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
    JSON.parse(raw));
  const dishonest = stub(() => new Response(raw, { headers: { 'content-type': 'application/json', 'content-length': '1' } }));
  await assert.rejects(transport(dishonest.fetch, { maxResponseBytes: 8 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
    expectedError('OA_PROTOCOL_ERROR', 6));
});

test('a broken response stream maps to a sanitized transport error', async () => {
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error(`Broken stream with ${SECRET}`)); } });
  const wire = stub(() => new Response(stream, { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN), expectedHttpError('OA_HTTP_ERROR', 5, true));
  assert.equal(wire.calls.length, 1);
});

test('deadline includes credential lookup and prevents a later business request', async () => {
  const wire = stub();
  let credentialSignal: AbortSignal | undefined;
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 15 }).request({ method: 'GET', path: '/api/person' }, (signal) => {
    credentialSignal = signal;
    return new Promise<string>(() => {});
  })), expectedError('OA_TIMEOUT', 5));
  assert.equal(credentialSignal?.aborted, true);
  assert.equal(wire.calls.length, 0);
});

test('deadline includes waiting for response headers without retries', async () => {
  const wire = stub(() => new Promise<Response>(() => {}));
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 15 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_TIMEOUT', 5));
  assert.equal(wire.calls.length, 1);
  assert.equal(wire.calls[0]!.signal.aborted, true);
});

test('deadline covers pending body reads and cancels the reader', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode('{"errcode":0,"data":"')); },
    cancel() { cancelled = true; },
  });
  const wire = stub(() => new Response(stream, { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 15 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_TIMEOUT', 5));
  assert.equal(cancelled, true);
  assert.equal(wire.calls.length, 1);
});

test('pre-cancelled request does not retrieve credentials or issue HTTP', async () => {
  const abort = new AbortController();
  abort.abort(new Error(SECRET));
  const wire = stub();
  let tokenCalls = 0;
  await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => { tokenCalls++; return TOKEN; }, { signal: abort.signal }),
    expectedError('CANCELLED', 130));
  assert.equal(tokenCalls, 0);
  assert.equal(wire.calls.length, 0);
});

test('caller cancellation interrupts an active request and stays distinct from deadline', async () => {
  const abort = new AbortController();
  const wire = stub(() => {
    queueMicrotask(() => abort.abort(new Error(SECRET)));
    return new Promise<Response>(() => {});
  });
  await assert.rejects(watchdog(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN, { signal: abort.signal })),
    expectedError('CANCELLED', 130));
  assert.equal(wire.calls.length, 1);
  assert.equal(wire.calls[0]!.signal.aborted, true);
});

test('auth requests share redirect, deadline and cancellation protections', async () => {
  const redirected = stub(() => new Response(null, { status: 302, headers: { location: `https://other.example.invalid/${SECRET}` } }));
  await assert.rejects(transport(redirected.fetch).auth('token', {
    app_key: 'FIXTURE_APP_KEY', app_secret: SECRET, code: 'FIXTURE_CODE', grant_type: 'authorization_code',
  }), expectedError('OA_HTTP_ERROR', 5));
  assert.equal(redirected.calls.length, 1);
  assert.equal(redirected.calls[0]!.redirect, 'manual');
  const hanging = stub(() => new Promise<Response>(() => {}));
  await assert.rejects(watchdog(transport(hanging.fetch, { timeoutMs: 15 }).auth('authorize', {
    corpid: 'FIXTURE_CORP', response_type: 'code', state: 'FixtureState01',
  })), expectedError('OA_TIMEOUT', 5));
  const abort = new AbortController();
  abort.abort(SECRET);
  const cancelled = stub();
  await assert.rejects(transport(cancelled.fetch).auth('refresh', { grant_type: 'refresh_token', refresh_token: SECRET }, { signal: abort.signal }),
    expectedError('CANCELLED', 130));
  assert.equal(cancelled.calls.length, 0);
});

test('non-canonical zero strings are error codes rather than successful status', async () => {
  for (const errcode of ['00', '0.0', '0e0']) {
    const wire = stub(() => jsonResponse({ errcode, errmsg: SECRET }));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => TOKEN),
      expectedError('OA_BUSINESS_ERROR', 6));
  }
});

test('credential callback cannot leak a preconstructed typed error', async () => {
  const wire = stub();
  await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: '/api/person' }, async () => {
    throw new CliError('OA_AUTH_FAILED', `Secret-containing message: ${SECRET}`, {
      exitCode: 3, details: { secret: SECRET }, hint: `Unsafe hint ${SECRET}`, retryable: true,
    });
  }), expectedError('OA_AUTH_FAILED', 3));
  assert.equal(wire.calls.length, 0);
});

test('base URL validation rejects credentials, insecure hosts and escaping prefixes before HTTP', () => {
  const wire = stub();
  for (const baseUrl of [
    `https://user:${SECRET}@oa.example.invalid/papi/openapi`,
    `${BASE_URL}?access_token=${SECRET}`, `${BASE_URL}#${SECRET}`,
    'http://public.example.invalid/papi/openapi',
    'https://oa.example.invalid/papi/../openapi', 'https://oa.example.invalid/papi/%2e%2e/openapi',
    'https://oa.example.invalid/papi/..;/openapi',
  ]) assert.throws(() => transport(wire.fetch, { baseUrl }), expectedError('OA_REQUEST_INVALID', 2));
  assert.throws(() => new OaTransport({ baseUrl: 'http://127.0.0.1/papi/openapi', environment: 'production', fetch: wire.fetch }),
    expectedError('OA_REQUEST_INVALID', 2));
  assert.equal(wire.calls.length, 0);
});

test('private HTTP opt-in admits only canonical RFC1918 IPv4 and preserves the production wire contract', async () => {
  for (const host of ['10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255']) {
    const wire = stub();
    const client = new OaTransport({ baseUrl: `http://${host}:8080/papi/openapi/`, environment: 'production', allowPrivateHttp: true, fetch: wire.fetch });
    await client.auth('authorize', { corpid: 'FIXTURE_CORP', response_type: 'code', state: 'FixtureState01' });
    await client.request({ method: 'POST', path: BUSINESS_PATH, json: { pageNo: 1 } }, async () => TOKEN);
    assert.deepEqual(wire.calls.map(call => [call.url.origin, call.url.pathname, call.method, call.redirect]), [
      [`http://${host}:8080`, '/papi/openapi/oauth2/authorize', 'GET', 'manual'],
      [`http://${host}:8080`, `/papi/openapi${BUSINESS_PATH}`, 'POST', 'manual'],
    ]);
    assert.equal(wire.calls[0]!.url.searchParams.has('access_token'), false);
    assert.equal(wire.calls[1]!.url.searchParams.get('access_token'), TOKEN);
  }
});

test('private HTTP remains disabled by default and rejects public, DNS, noncanonical and other IP ranges', () => {
  const wire = stub();
  for (const allowPrivateHttp of [undefined, false]) {
    assert.throws(() => new OaTransport({ baseUrl: 'http://192.168.1.1/papi/openapi', environment: 'production',
      ...(allowPrivateHttp === undefined ? {} : { allowPrivateHttp }), fetch: wire.fetch }), expectedError('OA_REQUEST_INVALID', 2));
  }
  for (const host of [
    '9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0',
    '8.8.8.8', '100.64.0.1', '169.254.1.1', '127.0.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    'localhost', '10.evil', '192.168.example.invalid', '[::1]', '[fc00::1]', '[::ffff:192.168.1.1]',
    '3232235777', '0xc0a80101', '0300.0250.1.1', '192.168.257', '10.1', '167772161', '0x0a000001',
    '010.0.0.1', '192.168.1.1.', '%31%39%32.168.1.1',
  ]) assert.throws(() => new OaTransport({ baseUrl: `http://${host}/papi/openapi`, environment: 'production',
    allowPrivateHttp: true, fetch: wire.fetch }), expectedError('OA_REQUEST_INVALID', 2));
  assert.equal(wire.calls.length, 0);
});

test('private HTTP opt-in requires an exact boolean and preserves URL and redirect protections', async () => {
  const wire = stub();
  for (const allowPrivateHttp of [null, 0, 1, 'true', 'false', {}, []]) {
    assert.throws(() => new OaTransport({ baseUrl: BASE_URL, environment: 'production',
      allowPrivateHttp: allowPrivateHttp as boolean, fetch: wire.fetch }), expectedError('OA_REQUEST_INVALID', 2));
  }
  for (const baseUrl of [
    `http://user:${SECRET}@192.168.1.1/papi/openapi`, `http://192.168.1.1/papi/openapi?access_token=${SECRET}`,
    `http://192.168.1.1/papi/openapi#${SECRET}`, 'http://192.168.1.1/papi/../openapi',
  ]) assert.throws(() => new OaTransport({ baseUrl, environment: 'production', allowPrivateHttp: true, fetch: wire.fetch }), expectedError('OA_REQUEST_INVALID', 2));
  assert.equal(wire.calls.length, 0);

  const redirected = stub(() => new Response(null, { status: 302, headers: { location: `http://10.0.0.2/${SECRET}` } }));
  const client = new OaTransport({ baseUrl: 'http://192.168.1.1/papi/openapi', environment: 'production', allowPrivateHttp: true, fetch: redirected.fetch });
  await assert.rejects(client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN), expectedError('OA_HTTP_ERROR', 5));
  assert.equal(redirected.calls.length, 1);
  assert.equal(redirected.calls[0]!.redirect, 'manual');
});

test('HTTPS and explicit local test HTTP keep their existing behavior for either private-HTTP flag', async () => {
  for (const allowPrivateHttp of [undefined, false, true]) {
    for (const [baseUrl, environment] of [
      [BASE_URL, 'production'], ['http://localhost/papi/openapi', 'test'],
      ['http://127.0.0.1/papi/openapi', 'test'], ['http://[::1]/papi/openapi', 'test'],
    ] as const) {
      const wire = stub();
      const client = new OaTransport({ baseUrl, environment,
        ...(allowPrivateHttp === undefined ? {} : { allowPrivateHttp }), fetch: wire.fetch });
      await client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN);
      assert.equal(wire.calls.length, 1);
      assert.equal(wire.calls[0]!.url.origin, new URL(baseUrl).origin);
    }
  }
});

test('OA session configuration passes the private HTTP opt-in through the real login flow', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-private-http-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'production', profiles: { production: { connections: { oa: 'oa' } } },
    connections: { oa: {
      provider: 'oa', environment: 'production', baseUrl: 'http://192.168.1.1:8080/papi/openapi', allowPrivateHttp: true,
      tenantKey: 'fixture-tenant', corpId: 'fixture-corp', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET',
    } },
  }), { mode: 0o600 });
  const wire = stub(request => request.url.pathname.endsWith('/authorize')
    ? jsonResponse({ errcode: 0, code: 'FIXTURE_PRIVATE_HTTP_CODE' })
    : jsonResponse({ errcode: 0, accessToken: 'FIXTURE_PRIVATE_HTTP_ACCESS', refreshToken: 'FIXTURE_PRIVATE_HTTP_REFRESH', expires_in: 7200 }));
  t.mock.method(globalThis, 'fetch', wire.fetch);
  const status = await runOaAuth('login', {
    config: { configPath, env: {
      HUAQING_STATE_HOME: join(directory, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
      HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 217).toString('base64'), FIXTURE_KEY: 'FIXTURE_PRIVATE_HTTP_KEY', FIXTURE_SECRET: SECRET,
    } }, signal: new AbortController().signal,
  });
  assert.equal(status.status, 'active');
  assert.equal(status.profile, 'production');
  assert.equal(status.remoteVerified, false);
  assert.deepEqual(wire.calls.map(call => [call.url.origin, call.url.pathname, call.method]), [
    ['http://192.168.1.1:8080', '/papi/openapi/oauth2/authorize', 'GET'],
    ['http://192.168.1.1:8080', '/papi/openapi/oauth2/access_token', 'POST'],
  ]);
});

test('changing the private HTTP flag does not create a new HTTPS application session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-http-policy-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const connection = {
    provider: 'oa', environment: 'production', baseUrl: BASE_URL,
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET',
  };
  const save = (allowPrivateHttp?: boolean) => writeFile(configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'production', profiles: { production: { connections: { oa: 'oa' } } },
    connections: { oa: { ...connection, ...(allowPrivateHttp === undefined ? {} : { allowPrivateHttp }) } },
  }), { mode: 0o600 });
  const wire = stub(request => request.url.pathname.endsWith('/authorize')
    ? jsonResponse({ errcode: 0, code: 'FIXTURE_HTTPS_POLICY_CODE' })
    : jsonResponse({ errcode: 0, accessToken: 'FIXTURE_HTTPS_POLICY_ACCESS', refreshToken: 'FIXTURE_HTTPS_POLICY_REFRESH', expires_in: 7200 }));
  t.mock.method(globalThis, 'fetch', wire.fetch);
  const context = {
    config: { configPath, env: {
      HUAQING_STATE_HOME: join(directory, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
      HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 218).toString('base64'), FIXTURE_KEY: 'FIXTURE_HTTPS_POLICY_KEY', FIXTURE_SECRET: SECRET,
    } }, signal: new AbortController().signal,
  };
  const oldContext = ['oa:connection:v1', 'oa', connection.environment, connection.baseUrl, connection.tenantKey,
    connection.corpId, connection.appKeyRef, connection.appSecretRef];
  let accessExpiresAt: number | null | undefined;
  for (const flag of [undefined, true, false]) {
    await save(flag);
    const budget = new OaBudget(1000);
    try {
      const profile = await loadOaProfile(context, budget);
      const expectedHash = createHash('sha256').update(JSON.stringify([
        ...oldContext, ...(flag === true ? ['allow-private-http:v1'] : []),
      ])).digest('hex');
      assert.equal(profile.contextHash, expectedHash, 'Omitted and false flags must preserve the dev.6 context hash.');
    } finally { budget.dispose(); }
    const reused = await runOaAuth('login', context);
    accessExpiresAt ??= reused.accessExpiresAt;
    assert.equal(reused.status, 'active');
    assert.equal(reused.accessExpiresAt, accessExpiresAt);
    assert.equal(wire.calls.length, 2);
  }
});

test('auth requires exact endpoint fields and rejects secrets in authorize query', async () => {
  const authorize = { corpid: 'FIXTURE_CORP', response_type: 'code', state: 'FixtureState01' };
  const token = { app_key: 'FIXTURE_APP_KEY', app_secret: SECRET, code: 'FIXTURE_CODE', grant_type: 'authorization_code' };
  const refresh = { grant_type: 'refresh_token', refresh_token: SECRET };
  const cases: Array<{ action: 'authorize' | 'token' | 'refresh'; fields: Record<string, string> }> = [
    { action: 'authorize', fields: { ...authorize, app_secret: SECRET } },
    { action: 'authorize', fields: { ...authorize, response_type: 'token' } },
    { action: 'authorize', fields: { ...authorize, state: '' } },
    { action: 'authorize', fields: { ...authorize, state: 'invalid-state' } },
    { action: 'authorize', fields: { ...authorize, state: 'a'.repeat(129) } },
    { action: 'authorize', fields: { corpid: 'FIXTURE_CORP', response_type: 'code' } },
    { action: 'token', fields: { ...token, grant_type: 'client_credentials' } },
    { action: 'token', fields: { ...token, access_token: SECRET } },
    { action: 'token', fields: { ...token, code: '' } },
    { action: 'refresh', fields: { ...refresh, grant_type: 'authorization_code' } },
    { action: 'refresh', fields: { ...refresh, refresh_token: '' } },
    { action: 'refresh', fields: { ...refresh, code: 'UNRELATED_CODE' } },
  ];
  for (const { action, fields } of cases) {
    const wire = stub();
    await assert.rejects(transport(wire.fetch).auth(action, fields), expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(wire.calls.length, 0);
  }
});

test('an elapsed synchronous JSON decoding budget cannot return success', async () => {
  // A real reviver workload spends the budget without yielding to the event loop's timeout callback.
  const response = new Response(`{"errcode":0,"data":[${'1,'.repeat(100_000)}1]}`, {
    headers: { 'content-type': 'application/json' },
  });
  const wire = stub(() => response);
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 1 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_TIMEOUT', 5));
});

test('a token that arrives after the deadline never causes a late business fetch', async () => {
  const wire = stub();
  let finishToken: ((token: string) => void) | undefined;
  const pendingToken = new Promise<string>((resolve) => { finishToken = resolve; });
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 10 }).request({ method: 'GET', path: '/api/person' }, () => pendingToken)),
    expectedError('OA_TIMEOUT', 5));
  finishToken!(TOKEN);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(wire.calls.length, 0);
});

test('immediately available empty chunks cannot starve the absolute response deadline', async () => {
  const maximumChunks = 100_000;
  let produced = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced < maximumChunks) {
        produced++;
        controller.enqueue(new Uint8Array());
      } else {
        controller.enqueue(encoder.encode('{"errcode":0,"data":[]}'));
        controller.close();
      }
    },
    cancel() { cancelled = true; },
  });
  const response = new Response(stream, { headers: { 'content-type': 'application/json' } });
  const wire = stub(() => response);
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 5 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_TIMEOUT', 5));
  assert.ok(produced > 0 && produced < maximumChunks, 'The reader must stop before consuming the finite adversarial stream.');
  assert.equal(cancelled, true);
  assert.equal(wire.calls.length, 1);
});

test('deadline takes precedence over an HTTP error returned after synchronous work exhausted the budget', async () => {
  const wire = stub(() => {
    const stopAt = performance.now() + 15;
    while (performance.now() < stopAt) { /* Finite work deliberately prevents the timer callback from running. */ }
    return new Response(SECRET, { status: 403 });
  });
  await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 5 }).request({ method: 'GET', path: '/api/person' }, async () => TOKEN)),
    expectedError('OA_TIMEOUT', 5));
  assert.equal(wire.calls.length, 1);
});

test('synchronous cancellation followed by a callback throw has no unhandled rejection', async () => {
  const abort = new AbortController();
  const wire = stub();
  await assert.rejects(watchdog(transport(wire.fetch).withAuthDeadline(() => {
    abort.abort(new Error(SECRET));
    throw new Error(SECRET);
  }, { signal: abort.signal })), expectedError('CANCELLED', 130));
  // Allow Node's test runner to observe any rejection emitted after the public promise settled.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(wire.calls.length, 0);
});

test('only the documented HTTP statuses receive internal transient classification, without automatic replay', async () => {
  const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
  for (const status of [301, 302, 303, 304, 307, 308, 400, 401, 403, 404, 408, 409, 422, 429, 500, 501, 502, 503, 504, 505]) {
    const wire = stub(() => new Response(null, { status }));
    const code = status === 401 ? 'OA_AUTH_FAILED' : status === 403 ? 'OA_PERMISSION_DENIED' : status === 429 ? 'OA_RATE_LIMITED' : 'OA_HTTP_ERROR';
    const exitCode = status === 401 ? 3 : status === 403 ? 4 : 5;
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN),
      expectedHttpError(code, exitCode, transientStatuses.has(status)));
    assert.equal(wire.calls.length, 1);
  }
  const redirected = stub(() => {
    const response = new Response(null, { status: 503 });
    Object.defineProperty(response, 'redirected', { value: true });
    return response;
  });
  await assert.rejects(transport(redirected.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN),
    expectedHttpError('OA_HTTP_ERROR', 5, false));
  assert.equal(redirected.calls.length, 1);
});

test('Retry-After seconds preserve zero and long server delays instead of clipping to the request budget', async () => {
  for (const [header, milliseconds] of [['0', 0], ['2', 2000], [' 003 ', 3000], ['4000000000', 4_000_000_000_000],
    ['9007199254740', 9_007_199_254_740_000], ['9007199254741', Number.MAX_SAFE_INTEGER], ['9'.repeat(400), Number.MAX_SAFE_INTEGER]] as const) {
    const wire = stub(() => new Response(null, { status: 429, headers: { 'retry-after': header } }));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN),
      expectedHttpError('OA_RATE_LIMITED', 5, true, milliseconds));
    assert.equal(wire.calls.length, 1);
  }
});

test('Retry-After HTTP dates support the standard and legacy wire forms with past dates becoming zero', async (t) => {
  const now = Date.parse('2026-11-07T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  for (const [header, milliseconds] of [
    ['Sat, 07 Nov 2026 12:00:03 GMT', 3000],
    ['Saturday, 07-Nov-26 12:00:03 GMT', 3000],
    ['Sat Nov  7 12:00:03 2026', 3000],
    ['Fri, 06 Nov 2026 12:00:00 GMT', 0],
    ['Sunday, 07-Nov-76 12:00:03 GMT', 0],
  ] as const) {
    const wire = stub(() => new Response(null, { status: 503, headers: { 'retry-after': header } }));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN),
      expectedHttpError('OA_HTTP_ERROR', 5, true, milliseconds));
    assert.equal(wire.calls.length, 1);
  }
});

test('invalid Retry-After values are ignored without retaining header text', async () => {
  for (const value of ['', '-1', '+1', '1.5', '1e3', 'Infinity',
    '2026-11-07T12:00:03Z', 'Sat, 07 Nov 2026 25:00:00 GMT', 'Mon, 30 Feb 2026 12:00:00 GMT',
    'Sun, 07 Nov 2026 12:00:00 GMT', '1, 2', SECRET]) {
    const wire = stub(() => new Response(null, { status: 503, headers: { 'retry-after': value } }));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN),
      expectedHttpError('OA_HTTP_ERROR', 5, true));
    assert.equal(wire.calls.length, 1);
  }
});

test('protocol, business and deadline errors do not acquire a transient HTTP classification', async () => {
  const cases = [
    { respond: () => new Response('{'), code: 'OA_PROTOCOL_ERROR', exitCode: 6 },
    { respond: () => jsonResponse({ errcode: 'DENIED' }), code: 'OA_BUSINESS_ERROR', exitCode: 6 },
    { respond: () => new Promise<Response>(() => {}), code: 'OA_TIMEOUT', exitCode: 5 },
  ];
  for (const entry of cases) {
    const wire = stub(entry.respond);
    await assert.rejects(watchdog(transport(wire.fetch, { timeoutMs: 15 }).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN)), (error) => {
      expectedError(entry.code, entry.exitCode)(error);
      assert.equal(error instanceof OaHttpError, false);
      return true;
    });
    assert.equal(wire.calls.length, 1);
  }
});

test('each request can override unsafe-integer parsing without changing later calls or authentication', async () => {
  const raw = '{"errcode":0,"data":{"id":900719925474099312345}}';
  const wire = stub(() => new Response(raw));
  const relaxed = transport(wire.fetch);
  await assert.rejects(relaxed.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN, { rejectUnsafeIntegers: true }), expectedError('OA_PROTOCOL_ERROR', 6));
  assert.deepEqual((await relaxed.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN)).data, { id: '900719925474099312345' });
  const strict = transport(wire.fetch, { rejectUnsafeIntegers: true });
  assert.deepEqual((await strict.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN, { rejectUnsafeIntegers: false })).data, { id: '900719925474099312345' });
  await assert.rejects(strict.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN), expectedError('OA_PROTOCOL_ERROR', 6));
  const fields = { grant_type: 'refresh_token', refresh_token: SECRET };
  await assert.rejects(strict.auth('refresh', fields, { rejectUnsafeIntegers: false }), expectedError('OA_PROTOCOL_ERROR', 6));
  assert.deepEqual((await relaxed.auth('refresh', fields, { rejectUnsafeIntegers: true })).data, { id: '900719925474099312345' });
  assert.equal(wire.calls.length, 6);
});

test('number-preserving requests retain exact decimal and exponent text without changing defaults or auth', async () => {
  const raw = '{"errcode":0,"data":{"amount":0.100000000000000001,"count":2,"id":900719925474099312345,"exponent":1e2,"negativeZero":-0,"items":[1.2300]}}';
  const wire = stub(() => new Response(raw));
  const client = transport(wire.fetch);
  const exact = await client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN, { preserveNumbers: true });
  assert.equal(exact.errcode, '0');
  assert.deepEqual(exact.data, { amount: '0.100000000000000001', count: '2', id: '900719925474099312345', exponent: '1e2', negativeZero: '-0', items: ['1.2300'] });
  const ordinary = await client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN);
  assert.equal((ordinary.data as Record<string, unknown>).amount, 0.1);
  const auth = await client.auth('refresh', { grant_type: 'refresh_token', refresh_token: SECRET }, { preserveNumbers: true });
  assert.equal((auth.data as Record<string, unknown>).amount, 0.1);
  await assert.rejects(client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN,
    { preserveNumbers: true, rejectUnsafeIntegers: true }), expectedError('OA_PROTOCOL_ERROR', 6));
  assert.equal(wire.calls.length, 4);
});

test('selective number preservation keeps ID lexemes and metadata number types independently', async () => {
  const wire = stub(() => new Response('{"errcode":0,"formFields":[{"id":9007199254740993123,"title":123,"required":false,"subForm":{"id":1.25}}]}'));
  const keys = ['id'];
  const result = await transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => {
    keys[0] = 'title';
    return TOKEN;
  }, { preserveNumbers: keys });
  assert.deepEqual(result, { errcode: 0, formFields: [{ id: '9007199254740993123', title: 123, required: false, subForm: { id: '1.25' } }] });
  assert.equal(wire.calls.length, 1);
});

test('selective number keys reject malformed sets before requesting a credential', async () => {
  for (const keys of [['id', 'id'], [''], [1], Array.from({ length: 33 }, (_, index) => `key${index}`)]) {
    let credentials = 0;
    const wire = stub();
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => {
      credentials++; return TOKEN;
    }, { preserveNumbers: keys } as OaCallOptions), { code: 'OA_REQUEST_INVALID', exitCode: 2 });
    assert.equal(credentials, 0); assert.equal(wire.calls.length, 0);
  }
});

test('number preservation retains numeric success semantics and still rejects invalid numeric values', async () => {
  for (const raw of ['{"errcode":0.0,"message":{"errcode":0e0}}', '{"errcode":-0,"message":{"errcode":"0"}}']) {
    const wire = stub(() => new Response(raw));
    const result = await transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN, { preserveNumbers: true });
    assert.equal(typeof result.errcode, 'string');
  }
  for (const [raw, code] of [
    ['{"errcode":"0.0"}', 'OA_BUSINESS_ERROR'],
    ['{"errcode":0.5}', 'OA_PROTOCOL_ERROR'],
    ['{"errcode":0,"data":1e400}', 'OA_PROTOCOL_ERROR'],
    ['{"errcode":0,"data":1e-9999}', 'OA_PROTOCOL_ERROR'],
    ['{"errcode":1e-9999}', 'OA_PROTOCOL_ERROR'],
  ] as const) {
    const wire = stub(() => new Response(raw));
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN, { preserveNumbers: true }), expectedError(code, 6));
  }
});

test('number preservation accepts finite large decimals and exponents while strict and default policies stay unchanged', async () => {
  const values = ['12345678901234567890.00', '9007199254740993e0', '-12345678901234567890.123456789'];
  for (const value of values) {
    const wire = stub(() => new Response(`{"errcode":0,"data":{"amount":${value}}}`));
    const client = transport(wire.fetch);
    assert.deepEqual((await client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN,
      { preserveNumbers: true })).data, { amount: value });
    await assert.rejects(client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN,
      { preserveNumbers: true, rejectUnsafeIntegers: true }), expectedError('OA_PROTOCOL_ERROR', 6));
    await assert.rejects(client.request({ method: 'GET', path: BUSINESS_PATH }, async () => TOKEN), expectedError('OA_PROTOCOL_ERROR', 6));
    assert.equal(wire.calls.length, 3);
  }
});

test('invalid per-request parsing options fail before obtaining a token or making HTTP requests', async () => {
  const invalid: unknown[] = [null, [], 'options',
    ...['rejectUnsafeIntegers', 'preserveNumbers'].flatMap(key => [null, 0, 1, 'true', {}, []].map(value => ({ [key]: value })))];
  for (const options of invalid) {
    const wire = stub();
    let tokens = 0;
    await assert.rejects(transport(wire.fetch).request({ method: 'GET', path: BUSINESS_PATH }, async () => { tokens++; return TOKEN; }, options as OaCallOptions), expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(tokens, 0);
    assert.equal(wire.calls.length, 0);
  }
});

test('invoice reads accept only a fixed tenant header and snapshot it before credential resolution', async () => {
  for (const path of ['/api/inc/biz/v1/sync', '/api/inc/biz/v1/get']) {
    const wire = stub(() => jsonResponse({ message: { errcode: 0 }, data: { total: 0 } }));
    const request: OaRequest = { method: 'POST', path, query: { userid: '9007199254740993123' },
      json: { userid: '9007199254740993123' }, tenantKey: 'fixture-tenant' };
    await transport(wire.fetch).request(request, async () => { request.tenantKey = 'changed-tenant'; return TOKEN; });
    assert.equal(wire.calls[0]!.headers.get('tenantKey'), 'fixture-tenant');
    assert.equal(wire.calls[0]!.headers.get('cookie'), null);
    assert.equal(wire.calls[0]!.headers.get('authorization'), null);
    assert.equal(wire.calls[0]!.url.searchParams.get('userid'), '9007199254740993123');
    assert.equal(wire.calls[0]!.url.searchParams.get('access_token'), TOKEN);
  }
  for (const request of [
    { method: 'POST', path: BUSINESS_PATH, json: {}, tenantKey: 'tenant' },
    { method: 'GET', path: '/api/inc/biz/v1/get', tenantKey: 'tenant' },
    { method: 'POST', path: '/api/inc/biz/v1/get', tenantKey: 'tenant' },
    { method: 'POST', path: '/api/inc/biz/v1/get', json: {}, tenantKey: 'bad\r\nheader' },
  ] as OaRequest[]) {
    const wire = stub(); let tokens = 0;
    await assert.rejects(transport(wire.fetch).request(request, async () => { tokens++; return TOKEN; }), expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(tokens, 0); assert.equal(wire.calls.length, 0);
  }
});

function invoiceUploadRequest(): OaRequest {
  return { method: 'POST', path: '/api/inc/file/v1/uploadFileSpilit', multipart: { kind: 'oa-invoice',
    tenantKey: 'SYNTHETIC_TENANT', name: 'invoice.pdf', userid: '9007199254740993123',
    file: new Blob(['%PDF-1.7\nSynthetic invoice'], { type: 'application/pdf' }) } };
}
function invoiceSaveRequest(isSave: 0 | 1): OaRequest {
  return { method: 'POST', path: '/api/inc/biz/v1/ocr', invoiceSave: { tenantKey: 'SYNTHETIC_TENANT',
    userid: '9007199254740993123', imageIndex: '9007199254740993125', fileType: 'pdf', ocrMap: '{"same":"upload"}', isSave } };
}

test('invoice upload injects its credential only into the fixed multipart form', async () => {
  const wire = stub();
  await transport(wire.fetch).request(invoiceUploadRequest(), async () => TOKEN);
  const actual = wire.calls[0]!;
  assert.equal(actual.url.pathname, '/papi/openapi/api/inc/file/v1/uploadFileSpilit');
  assert.equal(actual.url.search, ''); assert.equal(actual.headers.get('tenantKey'), 'SYNTHETIC_TENANT');
  assert.equal(actual.headers.get('cookie'), null); assert.equal(actual.headers.get('authorization'), null);
  const fields = await new Request(BASE_URL, { method: 'POST', headers: actual.headers, body: actual.body }).formData();
  assert.deepEqual([...fields.keys()], ['access_token', 'userid', 'ocr', 'file']);
  assert.equal(fields.get('access_token'), TOKEN); assert.equal(fields.get('userid'), '9007199254740993123');
  assert.equal(fields.get('ocr'), '1'); assert.equal(await (fields.get('file') as File).text(), '%PDF-1.7\nSynthetic invoice');
});

test('OFD preview and save preserve the file type supplied by the invoice admission receipt', async () => {
  for (const mode of [1, 0] as const) {
    const wire = stub();
    const request = invoiceSaveRequest(mode);
    request.invoiceSave!.fileType = 'ofd';
    await transport(wire.fetch).request(request, async () => TOKEN);
    const actual = wire.calls[0]!;
    assert.equal(actual.url.pathname, '/papi/openapi/api/inc/biz/v1/ocr');
    const body = JSON.parse(actual.body);
    assert.equal(body.fileTypeStr, 'ofd');
    assert.equal(body.is_save, mode);
  }
});

test('preview and save use runtime JSON credentials and snapshot fixed source fields before token lookup', async () => {
  for (const mode of [0, 1] as const) {
    const wire = stub(); const request = invoiceSaveRequest(mode);
    await transport(wire.fetch).request(request, async () => { request.invoiceSave!.ocrMap = 'changed'; request.invoiceSave!.userid = '7'; return TOKEN; });
    const actual = wire.calls[0]!;
    assert.equal(actual.url.search, ''); assert.equal(actual.headers.get('tenantKey'), 'SYNTHETIC_TENANT');
    assert.deepEqual(JSON.parse(actual.body), { access_token: TOKEN, userid: '9007199254740993123',
      image_index: '9007199254740993125', fileTypeStr: 'pdf', ocrMap: '{"same":"upload"}', operate_type: 0, is_save: mode, flag: 13,
      ...(mode === 1 ? { is_sync: 1 } : {}) });
  }
});

test('invoice descriptors reject other paths, credential fields, mixed bodies and malformed values before token lookup', async () => {
  const base = invoiceSaveRequest(0), upload = invoiceUploadRequest();
  const requests: OaRequest[] = [
    { ...base, path: '/api/other' }, { ...base, method: 'GET' }, { ...base, json: {} }, { ...base, query: { userid: '1' } },
    { ...base, invoiceSave: { ...base.invoiceSave!, access_token: SECRET } } as OaRequest,
    { ...base, invoiceSave: { ...base.invoiceSave!, isSave: 2 } } as unknown as OaRequest,
    { ...base, invoiceSave: { ...base.invoiceSave!, userid: '1\n' } },
    { ...base, invoiceSave: { ...base.invoiceSave!, ocrMap: '' } },
    { ...base, invoiceSave: { ...base.invoiceSave!, fileType: 'exe' } },
    { ...upload, path: '/api/file/v2/common/upload' }, { ...upload, json: {} }, { ...upload, invoiceSave: base.invoiceSave! },
    { ...upload, multipart: { ...upload.multipart!, file: new Blob(['bad'], { type: 'image/png' }) } },
  ];
  for (const request of requests) {
    const wire = stub(); let tokens = 0;
    await assert.rejects(transport(wire.fetch).request(request, async () => { tokens++; return TOKEN; }), expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(tokens, 0); assert.equal(wire.calls.length, 0);
  }
});

test('decoded invoice upload and save acknowledgements survive late cancellation but rejected envelopes do not', async t => {
  for (const request of [invoiceUploadRequest(), invoiceSaveRequest(0), invoiceSaveRequest(1)]) {
    for (const kind of ['cancel', 'timeout'] as const) await t.test(`${request.path}:${request.invoiceSave?.isSave ?? 'upload'}:${kind}`, async child => {
      const body = { message: { errcode: '0' }, data: { id: '9007199254740993125' } }; const raw = JSON.stringify(body);
      const signal = interruptJsonResult(child, raw, kind); const wire = stub(() => new Response(raw));
      assert.deepEqual(await transport(wire.fetch, { timeoutMs: 50 }).request(request, async () => TOKEN, { signal }), body);
      assert.equal(wire.calls.length, 1);
    });
    await t.test(`${request.path}:${request.invoiceSave?.isSave ?? 'upload'}:business failure`, async child => {
      const raw = '{"message":{"errcode":"DENIED"},"data":{"id":"not-admitted"}}';
      const signal = interruptJsonResult(child, raw, 'cancel'); const wire = stub(() => new Response(raw));
      await assert.rejects(transport(wire.fetch).request(request, async () => TOKEN, { signal }), expectedError('CANCELLED', 130));
      assert.equal(wire.calls.length, 1);
    });
  }
});

test('invoice recognition exposes only fixed duplicate and policy classes without upstream text', async () => {
  for (const [marker, code] of [['1686', 'OA_INVOICE_ALREADY_ADDED'], ['1705', 'OA_INVOICE_DUPLICATE'], ['2059', 'OA_INVOICE_POLICY_REJECTED'],
    ['2069', 'OA_INVOICE_POLICY_REJECTED'], ['OTHER_PRIVATE_CODE', 'OA_BUSINESS_ERROR']] as const) {
    for (const request of [invoiceSaveRequest(0), invoiceSaveRequest(1)]) {
      const wire = stub(() => new Response(JSON.stringify({ message: { errcode: marker, detail: SECRET }, data: { id: 'not-owned' } })));
      await assert.rejects(transport(wire.fetch).request(request, async () => TOKEN), error => {
        assert.ok(error instanceof CliError); assert.equal(error.code, code); assert.equal(error.retryable, false);
        assert.equal(JSON.stringify(error).includes(SECRET), false); assert.equal(error.message.includes(marker), false); return true;
      });
      assert.equal(wire.calls.length, 1);
    }
    const wire = stub(() => new Response(JSON.stringify({ message: { errcode: marker } })));
    await assert.rejects(transport(wire.fetch).request({ method: 'POST', path: BUSINESS_PATH, json: {} }, async () => TOKEN), expectedError('OA_BUSINESS_ERROR', 6));
  }
});

test('decoded workflow form-patch acknowledgement survives a late cancellation without inventing an object ID', async t => {
  for (const kind of ['cancel', 'timeout'] as const) await t.test(kind, async child => {
    const body = { message: { errcode: '0', requestId: 'tracking-only' } }, raw = JSON.stringify(body);
    const signal = interruptJsonResult(child, raw, kind), wire = stub(() => new Response(raw));
    const request: OaRequest = { method: 'POST', path: '/api/workflow/core/paService/v1/saveFormData',
      json: { userid: '17', requestId: '9007199254740993123', formData: { dataDetails: [] } } };
    assert.deepEqual(await transport(wire.fetch, { timeoutMs: 50 }).request(request, async () => TOKEN, { signal }), body);
    assert.equal(wire.calls.length, 1); assert.equal(wire.calls[0]!.url.searchParams.get('access_token'), TOKEN);
    assert.equal(wire.calls[0]!.headers.get('tenantKey'), null);
  });
});

function invoiceVerifyRequest(): OaRequest {
  return { method: 'POST', path: '/sapi/inc/biz/v1/valid', invoiceVerify: {
    tenantKey: 'SYNTHETIC_TENANT', userid: '9007199254740993123', infoId: '9007199254740993125',
  } };
}
test('invoice verification uses the fixed source body with a raw numeric operator and no query credentials', async () => {
  const wire = stub(), request = invoiceVerifyRequest();
  await transport(wire.fetch).request(request, async () => { request.invoiceVerify!.userid = '7'; request.invoiceVerify!.infoId = '8'; return TOKEN; });
  const actual = wire.calls[0]!;
  assert.equal(actual.url.pathname, '/papi/openapi/sapi/inc/biz/v1/valid'); assert.equal(actual.url.search, '');
  assert.equal(actual.headers.get('tenantKey'), 'SYNTHETIC_TENANT'); assert.equal(actual.headers.get('authorization'), null);
  assert.match(actual.body, /"userid":9007199254740993123[,}]/u);
  const body = JSON.parse(actual.body) as Record<string, unknown>;
  assert.equal(body.access_token, TOKEN); assert.deepEqual(body.info, { id: '9007199254740993125' });
  assert.equal(body.scan, ''); assert.equal(body.flag, 100); assert.equal(body.is_cut, 0); assert.equal(body.is_save, 0); assert.equal(body.operate_type, 0);
  const base = body.req_base as Record<string, unknown>;
  assert.match(String(base.trace), /^[0-9]+$/u); assert.equal(base.dev, 1);
  assert.deepEqual(Object.keys(body).sort(), ['access_token','userid','info','scan','flag','is_cut','is_save','operate_type','req_base'].sort());
});
test('invoice verification rejects endpoint, descriptor and mixed credential overrides before token lookup', async () => {
  const base = invoiceVerifyRequest();
  for (const request of [
    { ...base, path: '/api/inc/valid' }, { ...base, method: 'GET' }, { ...base, json: {} }, { ...base, query: { token: SECRET } },
    { ...base, invoiceSave: invoiceSaveRequest(0).invoiceSave }, { ...base, multipart: invoiceUploadRequest().multipart },
    { ...base, invoiceVerify: { ...base.invoiceVerify!, userid: '1\n' } },
    { ...base, invoiceVerify: { ...base.invoiceVerify!, infoId: '0' } },
    { ...base, invoiceVerify: { ...base.invoiceVerify!, access_token: SECRET } },
  ] as OaRequest[]) {
    const wire = stub(); let tokens = 0;
    await assert.rejects(transport(wire.fetch).request(request, async () => { tokens++; return TOKEN; }), expectedError('OA_REQUEST_INVALID', 2));
    assert.equal(tokens, 0); assert.equal(wire.calls.length, 0);
  }
});
test('invoice verification business rejections never imply a verified invoice or reveal raw text', async () => {
  for (const [marker, code] of [['1674','OA_INVOICE_VERIFICATION_NOT_APPLICABLE'],['6022','OA_INVOICE_VERIFICATION_QUOTA'],['6028','OA_INVOICE_VERIFICATION_QUOTA']] as const) {
    const wire = stub(() => jsonResponse({ message: { errcode: marker, errmsg: SECRET } }));
    await assert.rejects(transport(wire.fetch).request(invoiceVerifyRequest(), async () => TOKEN), expectedError(code, 6));
    assert.equal(wire.calls.length, 1);
  }
});
test('decoded verify and submit acknowledgements remain available after late interruption', async t => {
  const submit: OaRequest = { method: 'POST', path: '/api/workflow/core/paService/v1/submitRequest', json: { userid: '17', requestId: '19' } };
  for (const request of [invoiceVerifyRequest(), submit]) for (const kind of ['cancel','timeout'] as const) await t.test(`${request.path}:${kind}`, async child => {
    const body = { message: { errcode: '0' }, data: { info: { id: '9007199254740993125' } } }, raw = JSON.stringify(body);
    const signal = interruptJsonResult(child, raw, kind), wire = stub(() => new Response(raw));
    assert.deepEqual(await transport(wire.fetch, { timeoutMs: 50 }).request(request, async () => TOKEN, { signal }), body);
    assert.equal(wire.calls.length, 1);
  });
});

test('workflow node envelopes are strict, limited to the documented methods and redact OA error text', async () => {
  const prefix = '/api/workflow/core/paService/v1/';
  const success = { code: 200, status: true, fail: false, data: {} };
  const call = (body: unknown, path: string, method: 'GET' | 'POST' = 'POST', options?: OaCallOptions) =>
    transport(stub(() => jsonResponse(body)).fetch).request({ method, path }, async () => TOKEN, options);
  for (const [name, method] of [['rightMenu', 'GET'], ['batchVerifyMustField', 'POST'], ['getSubmitShowNodes', 'POST'], ['canFlowNextNode', 'POST']] as const) {
    assert.deepEqual(await call(success, prefix + name, method), success);
    assert.deepEqual(await call(success, prefix + name, method, { preserveNumbers: true }), { ...success, code: '200' });
    for (const body of [{ ...success, fail: true }, { ...success, code: '200' }, { code: 200, data: {} }, { ...success, data: null }]) {
      await assert.rejects(call(body, prefix + name, method), expectedError('OA_PROTOCOL_ERROR', 6));
    }
    await assert.rejects(call({ code: 100001, status: false, fail: true, msg: SECRET }, prefix + name, method), expectedError('OA_BUSINESS_ERROR', 6));
    await assert.rejects(call({ ...success, message: { errcode: 9, errmsg: SECRET } }, prefix + name, method), expectedError('OA_BUSINESS_ERROR', 6));
    await assert.rejects(call(success, prefix + name, method === 'POST' ? 'GET' : 'POST'), expectedError('OA_PROTOCOL_ERROR', 6));
  }
  await assert.rejects(call(success, BUSINESS_PATH), expectedError('OA_PROTOCOL_ERROR', 6));
});
