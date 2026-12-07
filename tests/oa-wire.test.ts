import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { OaAuth } from '../src/providers/oa/auth.js';
import { OaTransport } from '../src/providers/oa/transport.js';

async function server(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const http = createServer(handler);
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    http.closeAllConnections();
    await closed;
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}/papi/openapi`;
}

test('Node fetch sends independent OA login, refresh and authenticated business wire requests', async t => {
  const requests: { url: URL; method: string | undefined; body: string; contentType?: string | undefined }[] = [];
  const replies = [
    '{"errcode":0,"code":"WIRE_CODE"}',
    '{"errcode":"0","accessToken":"WIRE_ACCESS","refreshToken":"WIRE_REFRESH","expires_in":7200}',
    '{"message":{"errcode":0},"acessToken":"WIRE_ROTATED","refreshToken":"WIRE_NEXT","expires_in":3600}',
    '{"message":{"errcode":"0"},"data":[{"id":9007199254740993123}]}',
  ];
  const baseUrl = await server(t, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ url: new URL(req.url!, 'http://localhost'), method: req.method,
        body: Buffer.concat(chunks).toString('utf8'), contentType: req.headers['content-type'] });
      res.setHeader('Content-Type', 'application/json');
      res.end(replies[requests.length - 1]);
    });
  });
  const transport = new OaTransport({ baseUrl, environment: 'test' });
  const auth = new OaAuth(transport, { corpId: 'WIRE_CORP', appKey: 'WIRE_KEY', appSecret: 'WIRE_SECRET' });
  const login = await auth.login();
  const refreshed = await auth.refresh(login.refreshToken);
  const body = await transport.request({ method: 'POST', path: '/api/hrm/restful/queryEmployee',
    json: { ids: ['123'], current: 1, pageSize: 1 } }, async () => refreshed.accessToken);

  assert.deepEqual(body.data, [{ id: '9007199254740993123' }]);
  assert.equal(requests.length, 4);
  assert.equal(requests[0]!.method, 'GET');
  assert.equal(requests[0]!.url.pathname, '/papi/openapi/oauth2/authorize');
  assert.deepEqual([...requests[0]!.url.searchParams.keys()].sort(), ['corpid', 'response_type', 'state']);
  assert.equal(requests[0]!.url.searchParams.get('corpid'), 'WIRE_CORP');
  assert.equal(requests[0]!.url.searchParams.get('response_type'), 'code');
  assert.match(requests[0]!.url.searchParams.get('state')!, /^[a-zA-Z0-9]{64}$/);
  assert.equal(requests[0]!.body, '');
  assert.equal(requests[1]!.url.pathname, '/papi/openapi/oauth2/access_token');
  assert.equal(requests[1]!.url.search, '');
  assert.equal(requests[1]!.method, 'POST');
  assert.equal(requests[1]!.contentType, 'application/json');
  assert.deepEqual(JSON.parse(requests[1]!.body), {
    app_key: 'WIRE_KEY', app_secret: 'WIRE_SECRET', grant_type: 'authorization_code', code: 'WIRE_CODE',
  });
  assert.equal(requests[2]!.url.pathname, '/papi/openapi/oauth2/refresh_token');
  assert.equal(requests[2]!.method, 'POST');
  assert.deepEqual(JSON.parse(requests[2]!.body), { grant_type: 'refresh_token', refresh_token: 'WIRE_REFRESH' });
  assert.equal(requests[3]!.url.pathname, '/papi/openapi/api/hrm/restful/queryEmployee');
  assert.equal(requests[3]!.url.searchParams.get('access_token'), 'WIRE_ROTATED');
  assert.deepEqual(JSON.parse(requests[3]!.body), { ids: ['123'], current: 1, pageSize: 1 });
});

test('actual redirects are not followed and stalled response bodies obey the deadline', async t => {
  const paths: string[] = [];
  const baseUrl = await server(t, (req, res) => {
    const pathname = new URL(req.url!, 'http://localhost').pathname;
    paths.push(pathname);
    if (pathname.endsWith('/redirect')) {
      res.writeHead(307, { Location: '/papi/openapi/should-not-receive-token' });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"errcode":0,"data":');
    }
  });
  const transport = new OaTransport({ baseUrl, environment: 'test', timeoutMs: 100 });
  await assert.rejects(transport.request({ method: 'GET', path: '/redirect' }, async () => 'WIRE_TOKEN'),
    { code: 'OA_HTTP_ERROR', exitCode: 5, retryable: false });
  await assert.rejects(transport.request({ method: 'GET', path: '/stalled' }, async () => 'WIRE_TOKEN'),
    { code: 'OA_TIMEOUT', exitCode: 5, retryable: false });
  assert.deepEqual(paths, ['/papi/openapi/redirect', '/papi/openapi/stalled']);
});
