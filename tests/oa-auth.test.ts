import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OaAuth } from '../src/providers/oa/auth.js';
import { OaTransport } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';

interface AuthFixture {
  readonly name: string;
  readonly request: { readonly query?: Record<string, string>; readonly json?: Record<string, string> };
  readonly response: { readonly body: Record<string, unknown> };
}

const { cases } = JSON.parse(readFileSync(new URL('./fixtures/oa/auth.json', import.meta.url), 'utf8')) as {
  cases: AuthFixture[];
};
const now = 1_762_450_000_000;
const credentials = { corpId: 'FIXTURE_CORP', appKey: 'FIXTURE_APP_KEY', appSecret: 'FIXTURE_APP_SECRET' };
type AuthTransport = ConstructorParameters<typeof OaAuth>[0];
type AuthAction = Parameters<AuthTransport['auth']>[0];

function fixture(name: string): AuthFixture {
  const entry = cases.find((item) => item.name === name);
  assert.ok(entry, `Missing auth fixture ${name}`);
  return entry;
}

function transport(auth: AuthTransport['auth']): AuthTransport {
  return {
    auth,
    withAuthDeadline: (run, options) => run(options?.signal ?? new AbortController().signal),
  };
}

test('login uses the fixture field names and shares a single deadline across take-code and exchange', async () => {
  const authorize = fixture('authorize-code');
  const exchange = fixture('exchange-access-token');
  const caller = new AbortController();
  const deadline = new AbortController();
  const actions: AuthAction[] = [];
  let deadlines = 0;
  const auth = new OaAuth({
    withAuthDeadline: (run, options) => {
      deadlines++;
      assert.equal(options?.signal, caller.signal);
      return run(deadline.signal);
    },
    auth: async (action, fields, options) => {
      actions.push(action);
      assert.equal(options?.signal, deadline.signal);
      if (action === 'authorize') {
        assert.match(fields.state ?? '', /^[0-9a-f]{64}$/);
        assert.deepEqual({ ...fields, state: 'FixtureState01' }, authorize.request.query);
        return authorize.response.body;
      }
      assert.equal(action, 'token');
      assert.deepEqual(fields, exchange.request.json);
      return { ...exchange.response.body, code: 'FIXTURE_CODE', employeeId: 'fixture-only-unknown-field' };
    },
  }, credentials, { now: () => now });

  assert.deepEqual(await auth.login({ signal: caller.signal }), {
    accessToken: 'FIXTURE_ACCESS_TOKEN',
    refreshToken: 'FIXTURE_REFRESH_TOKEN',
    expiresIn: 7200,
    accessExpiresAt: now + 7_200_000,
  });
  assert.deepEqual(actions, ['authorize', 'token']);
  assert.equal(deadlines, 1);
});

test('refresh sends only its grant fields and accepts a rotated token under the legacy alias', async () => {
  const exchange = fixture('refresh-legacy-access-token-spelling');
  const actions: AuthAction[] = [];
  const auth = new OaAuth(transport(async (action, fields) => {
    actions.push(action);
    assert.deepEqual(fields, exchange.request.json);
    return { ...exchange.response.body, accessToken: '' };
  }), credentials, { now: () => now });

  assert.deepEqual(await auth.refresh('FIXTURE_REFRESH_TOKEN'), {
    accessToken: 'FIXTURE_ROTATED_ACCESS_TOKEN',
    refreshToken: 'FIXTURE_ROTATED_REFRESH_TOKEN',
    expiresIn: 7200,
    accessExpiresAt: now + 7_200_000,
  });
  assert.deepEqual(actions, ['refresh']);
});

test('an absent, whitespace-padded or oversized authorization code prevents exchange', async () => {
  for (const response of [
    fixture('numeric-zero-and-missing-code').response.body,
    { code: ' test-only-code ' },
    { code: 'a'.repeat(16_385) },
  ]) {
    const actions: AuthAction[] = [];
    const auth = new OaAuth(transport(async (action) => {
      actions.push(action);
      return response;
    }), credentials);

    await assert.rejects(auth.login(), { code: 'OA_AUTH_RESPONSE_INVALID', exitCode: 6 });
    assert.deepEqual(actions, ['authorize']);
  }
});

test('ambiguous or unusable token responses fail without exposing the response', async () => {
  const base = { accessToken: 'test-only-access', refreshToken: 'test-only-refresh', expires_in: 7200 };
  const malformed: Record<string, unknown>[] = [
    fixture('success-code-with-empty-token').response.body,
    { ...base, acessToken: 'test-only-conflicting-alias' },
    { ...base, accessToken: '   ' },
    { ...base, accessToken: ' test-only-access ' },
    { ...base, accessToken: 'test-only access' },
    { ...base, accessToken: 'a'.repeat(16_385) },
    { ...base, accessToken: 12 },
    { ...base, refreshToken: '' },
    { ...base, refreshToken: 'test-only-refresh\t' },
    { ...base, refreshToken: 'a'.repeat(16_385) },
    { ...base, expires_in: undefined },
    { ...base, expires_in: '7200' },
    { ...base, expires_in: 0 },
    { ...base, expires_in: 1.5 },
    { ...base, expires_in: Infinity },
    { ...base, expires_in: Number.MAX_SAFE_INTEGER },
  ];
  for (const response of malformed) {
    const auth = new OaAuth(transport(async () => response), credentials, { now: () => now });
    await assert.rejects(auth.refresh('test-only-submitted-refresh'), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'OA_AUTH_RESPONSE_INVALID');
      assert.equal(error.details, undefined);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(String(error.stack), /test-only|FIXTURE_REFRESH_TOKEN/);
      return true;
    });
  }

  const matching = new OaAuth(transport(async () => ({ ...base, acessToken: base.accessToken })), credentials);
  assert.equal((await matching.refresh('test-only-submitted-refresh')).accessToken, base.accessToken);
});

test('access expiry uses the exchange start time and rejects a response that arrives too late', async () => {
  let clock = now;
  let expiresIn = 3;
  const auth = new OaAuth(transport(async () => {
    clock += 2_000;
    return { accessToken: 'test-only-access', refreshToken: 'test-only-refresh', expires_in: expiresIn };
  }), credentials, { now: () => clock });

  assert.equal((await auth.refresh('test-only-submitted-refresh')).accessExpiresAt, now + 3_000);
  expiresIn = 2;
  await assert.rejects(auth.refresh('test-only-submitted-refresh'), { code: 'OA_AUTH_RESPONSE_INVALID' });
});

test('an uncertain exchange abandons the code and preserves only sanitized errors', async () => {
  const actions: AuthAction[] = [];
  const auth = new OaAuth(transport(async (action) => {
    actions.push(action);
    if (action === 'authorize') return { code: 'test-only-code' };
    throw new Error('test-only-code and response tokens must not escape');
  }), credentials);

  await assert.rejects(auth.login(), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, 'OA_AUTH_FAILED');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(String(error.stack), /test-only-code/);
    return true;
  });
  assert.deepEqual(actions, ['authorize', 'token']);

  const timeout = new CliError('TIMEOUT', 'OA request timed out.', { exitCode: 5 });
  const timedOut = new OaAuth(transport(async () => { throw timeout; }), credentials);
  await assert.rejects(timedOut.refresh('test-only-refresh'), { code: 'TIMEOUT', exitCode: 5 });
});

test('missing credentials or refresh input fails before transport', async () => {
  const unexpected = transport(async () => assert.fail('No OA request expected'));
  for (const invalid of ['', ' test-only ', 'test\u00a0only', 'a'.repeat(16_385)]) {
    assert.throws(() => new OaAuth(unexpected, { ...credentials, appSecret: invalid }), { code: 'OA_AUTH_CONFIG_INVALID' });
    await assert.rejects(new OaAuth(unexpected, credentials).refresh(invalid), { code: 'OA_REFRESH_TOKEN_INVALID' });
  }
});

test('authorize and exchange hit one total deadline through the real transport', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let notifyAuthorizeStarted!: () => void;
  const authorizeStarted = new Promise<void>((resolve) => { notifyAuthorizeStarted = resolve; });
  let notifyExchangeStarted!: () => void;
  const exchangeStarted = new Promise<void>((resolve) => { notifyExchangeStarted = resolve; });
  const requests: Array<string | undefined> = [];
  const liveTransport = new OaTransport({
    baseUrl: 'https://oa.example.test/papi/openapi',
    environment: 'test',
    // The simulated delays are large enough that the real monotonic clock cannot
    // accidentally exhaust the deadline on a slow test runner.
    timeoutMs: 50_000,
    fetch: async (_input, init) => {
      const method = init?.method;
      requests.push(method);
      const response = fixture(method === 'GET' ? 'authorize-code' : 'exchange-access-token').response.body;
      if (method === 'GET') notifyAuthorizeStarted();
      if (method === 'POST') notifyExchangeStarted();
      return new Promise((resolve) => {
        setTimeout(() => resolve(Response.json(response)), 35_000);
      });
    },
  });
  const rejected = assert.rejects(new OaAuth(liveTransport, credentials).login(), {
    code: 'OA_TIMEOUT', exitCode: 5, retryable: false,
  });
  await authorizeStarted;
  t.mock.timers.tick(35_000);
  await exchangeStarted;
  assert.deepEqual(requests, ['GET', 'POST']);
  t.mock.timers.tick(15_000);
  await rejected;
  t.mock.timers.tick(35_000);
  assert.deepEqual(requests, ['GET', 'POST']);
});

test('a pre-cancelled caller makes no fetch through the real transport', async () => {
  const caller = new AbortController();
  caller.abort(new Error('test-only-cancellation-reason'));
  let calls = 0;
  const liveTransport = new OaTransport({
    baseUrl: 'https://oa.example.test/papi/openapi',
    environment: 'test',
    fetch: async () => {
      calls++;
      return Response.json({});
    },
  });
  const auth = new OaAuth(liveTransport, credentials);
  await assert.rejects(auth.login({ signal: caller.signal }), { code: 'CANCELLED', exitCode: 130 });
  await assert.rejects(auth.refresh('test-only-refresh', { signal: caller.signal }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(calls, 0);
});
