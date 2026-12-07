import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runOaIdentity, verifyOaOperator } from '../src/providers/oa/identity.js';
import { resolveOaApplicantOrganization } from '../src/providers/oa/organization.js';
import { loadOaProfile, OaBudget, type OaClient } from '../src/providers/oa/session.js';
import { OaTransport, type OaRequest } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';
import { LocalState } from '../src/runtime/state.js';

const operatorId = '9007199254740993123';
const baseUrl = 'https://oa.example.invalid/papi/openapi';
const scope = createHash('sha256').update('fixture application scope').digest('hex');
const lifetime = 15 * 60_000;
const personPage = {
  message: { errcode: '0', errmsg: 'success' },
  data: { current: 1, pageSize: 100, total: 1, data: [{
    id: operatorId, username: '合成测试员工', user_id: '10002', userId: '10003', mobile: 'private fixture field',
  }] },
};

async function setup(t: TestContext, id: string | null = operatorId) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-oa-identity-'));
  const stateHome = join(directory, 'state');
  const configPath = join(directory, 'config.json');
  const controller = new AbortController();
  const budget = new OaBudget(3000, controller.signal);
  const clock = { value: Date.now() };
  const config = { schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'fixture-oa' } } },
    connections: { 'fixture-oa': { provider: 'oa', environment: 'test', baseUrl, tenantKey: 'fixture-tenant', corpId: 'fixture-corp',
      appKeyRef: 'env:FIXTURE_OA_APP_KEY', appSecretRef: 'env:FIXTURE_OA_APP_SECRET', ...(id === null ? {} : { operatorId: id }) } } };
  const context = { config: { configPath, env: { HUAQING_CONFIG_HOME: directory, HUAQING_STATE_HOME: stateHome } }, signal: controller.signal };
  const states: LocalState[] = [];
  t.after(async () => {
    budget.dispose();
    for (const state of states) state.close();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const { env: _env, ...loaded } = await loadOaProfile(context, budget);
  const connection = { ...loaded.connection };
  const profile = { ...loaded, connection };
  const open = () => {
    const state = new LocalState(stateHome, { now: () => clock.value });
    states.push(state);
    return state;
  };
  const state = open();
  const attach = () => {
    const lease = state.claimAuth(scope, 10_000);
    assert.ok(lease);
    assert.equal(state.markAuthDispatch(lease, profile.binding), true);
    assert.equal(state.publishSession(lease, { secretRef: randomUUID(), accessExpiresAt: clock.value + 3_600_000, storeId: 'fixture-store' }), true);
  };
  attach();
  const detach = () => {
    const other = open();
    const current = other.claimAuth(scope, 10_000);
    assert.ok(current);
    assert.equal(other.logoutAuth(current, profile.binding)?.detached, true);
  };

  const calls: OaRequest[] = [];
  const client = (response?: OaClient['request']): OaClient => ({
    profile, scope, state, budget,
    markCommitted() {},
    async downloadFile() { assert.fail('Identity verification cannot download a file.'); },
    async request(request, options) {
      calls.push(request);
      assert.equal(options?.signal, budget.signal);
      return response ? response(request, options) : personPage;
    },
  });
  const verify = (response?: OaClient['request']) => verifyOaOperator(client(response), { now: () => clock.value });
  return { attach, budget, calls, client, clock, configPath, context, controller, connection, detach, open, profile, state, verify };
}

test('verification uses the configured queryEmployee.id and persists only its scoped proof', async (t) => {
  const fixture = await setup(t);
  const initialConfig = await readFile(fixture.configPath, 'utf8');
  const actor = await fixture.verify();
  assert.deepEqual(fixture.calls, [{
    method: 'POST', path: '/api/hrm/restful/queryEmployee', json: {
      ids: [operatorId], current: 1, pageSize: 100, returnFieldList: ['id', 'username', 'department'],
    },
  }]);
  assert.equal(actor.operatorId, operatorId);
  assert.equal(Object.hasOwn(actor, 'departmentId'), false);
  assert.equal(actor.verifiedAt, fixture.clock.value);
  assert.equal(actor.expiresAt - actor.verifiedAt, lifetime);
  const proof = fixture.open().getOperatorVerification(fixture.profile.binding);
  assert.deepEqual(proof, { scope, contextHash: fixture.profile.contextHash, operatorId,
    verifiedAt: actor.verifiedAt, expiresAt: actor.expiresAt, source: 'oa.queryEmployee.id' });
  assert.equal(await readFile(fixture.configPath, 'utf8'), initialConfig);
  const status = await runOaIdentity('show', fixture.context);
  assert.deepEqual(status, { provider: 'oa', profile: 'fixture', connection: 'fixture-oa', operatorId,
    verificationStatus: 'verified', verifiedAt: actor.verifiedAt, expiresAt: actor.expiresAt,
    source: 'oa.queryEmployee.id', permissionsVerified: false });
});

test('applicant organization uses the verified operator and exact typed OA department and subcompany records', async t => {
  const fixture = await setup(t);
  const departmentId = '9007199254740993134', subcompanyId = '9007199254740993135';
  const withDepartment = structuredClone(personPage);
  const row = { ...withDepartment.data.data[0]!, department: departmentId, otherDepartments: ['10004'] };
  const exactEmployee = { ...withDepartment, data: { ...withDepartment.data, data: [row] } };
  const orgPage = (nodes: unknown[]) => ({ message: { errcode: '0' }, data: { current: 1, total: nodes.length, pageSize: 2, data: nodes } });
  const department = { id: departmentId, type: 'department', subcompanyid: subcompanyId };
  const company = { id: subcompanyId, type: 'subcompany' };
  const reply = new Map<string, Record<string, unknown>>([
    [departmentId, orgPage([department])], [subcompanyId, orgPage([company])],
  ]);
  const client = fixture.client(async (request, options) => {
    if (request.path === '/api/hrm/restful/queryEmployee') return exactEmployee;
    assert.equal(request.path, '/api/hrm/restful/queryOrg');
    assert.equal(request.method, 'POST');
    assert.equal(options?.rejectUnsafeIntegers, true);
    const ids = request.json?.ids;
    assert.ok(Array.isArray(ids));
    const id = (ids[0] as { rawJSON: string }).rawJSON;
    assert.equal(JSON.stringify(request.json), `{"ids":[${id}],"containExtend":false,"loadAllChilds":false,"current":1,"pageSize":2}`);
    const value = reply.get(id);
    assert.ok(value);
    return value;
  });
  const actor = await verifyOaOperator(client, { includeDepartment: true, now: () => fixture.clock.value });
  assert.equal(actor.departmentId, departmentId);
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(await resolveOaApplicantOrganization(client, actor), { departmentId, subcompanyId });
  assert.deepEqual(fixture.calls.map(call => call.path), [
    '/api/hrm/restful/queryEmployee', '/api/hrm/restful/queryOrg', '/api/hrm/restful/queryOrg',
  ]);
  const proof = fixture.open().getOperatorVerification(fixture.profile.binding);
  assert.ok(proof);
  assert.equal(Object.hasOwn(proof, 'departmentId'), false);

  reply.set(subcompanyId, orgPage([]));
  assert.equal(await resolveOaApplicantOrganization(client, actor), null);
  reply.set(subcompanyId, orgPage([{ ...company, type: 'department' }]));
  await assert.rejects(resolveOaApplicantOrganization(client, actor), { code: 'OA_APPLICANT_ORGANIZATION_INVALID' });
  reply.set(departmentId, orgPage([department, department]));
  await assert.rejects(resolveOaApplicantOrganization(client, actor), { code: 'OA_APPLICANT_ORGANIZATION_INVALID' });
  reply.set(departmentId, orgPage([{ ...department, subcompanyid: departmentId }]));
  await assert.rejects(resolveOaApplicantOrganization(client, actor), { code: 'OA_APPLICANT_ORGANIZATION_INVALID' });
  reply.set(departmentId, { message: { errcode: '0' }, data: { current: 1, total: 1, pageSize: 2, data: [] } });
  await assert.rejects(resolveOaApplicantOrganization(client, actor), { code: 'OA_APPLICANT_ORGANIZATION_INVALID' });
});

test('missing or mismatched configured actors cannot be verified with an alias ID', async (t) => {
  const noActor = await setup(t, null);
  await assert.rejects(noActor.verify(), { code: 'OA_OPERATOR_REQUIRED', exitCode: 2 });
  assert.deepEqual(noActor.calls, []);

  const alias = await setup(t, '10002');
  await assert.rejects(alias.verify(), { code: 'OA_OPERATOR_NOT_FOUND', exitCode: 6 });
  assert.deepEqual(alias.calls[0]?.json?.ids, ['10002']);
  assert.equal(alias.state.getOperatorVerification(alias.profile.binding), undefined);
});

test('verified actors inject an exact query string and a lossless JSON integer on the wire', async (t) => {
  const fixture = await setup(t);
  const actor = await fixture.verify();
  const seen: { url: URL; body?: BodyInit | null }[] = [];
  const transport = new OaTransport({ baseUrl, environment: 'test', fetch: async (url, init) => {
    seen.push({ url: new URL(String(url)), ...(init?.body === undefined ? {} : { body: init.body }) });
    return new Response('{"errcode":0}');
  } });
  const token = async () => 'FIXTURE_ACCESS_TOKEN';
  await transport.request({ method: 'GET', path: '/workflow/detail', query: actor.query({ requestId: '7' }) }, token);
  await transport.request({ method: 'POST', path: '/workflow/todo', json: actor.json({ pageNo: 1 }) }, token);
  assert.equal(seen[0]?.url.searchParams.get('userid'), operatorId);
  assert.equal(seen[0]?.url.searchParams.get('requestId'), '7');
  assert.equal(seen[1]?.body, `{"pageNo":1,"userid":${operatorId}}`);
});

test('verified actor injection rejects top-level operator overrides for query and JSON', async (t) => {
  const fixture = await setup(t);
  const actor = await fixture.verify();
  for (const key of ['userid', 'userId', 'operator_id', 'OperatorID']) {
    for (const inject of [actor.query, actor.json]) {
      assert.throws(() => inject({ [key]: 'synthetic override' }), { code: 'OA_OPERATOR_OVERRIDE', exitCode: 2 });
    }
  }
});

for (const cause of ['logout', 'expiry', 'cancellation', 'changed operator'] as const) {
  test(`a verified actor cannot inject after ${cause}`, async (t) => {
    const fixture = await setup(t);
    const actor = await fixture.verify();
    let expected = { code: 'OA_OPERATOR_VERIFICATION_STALE', exitCode: 6 };
    switch (cause) {
      case 'logout': fixture.detach(); break;
      case 'expiry': fixture.clock.value = actor.expiresAt; break;
      case 'cancellation':
        fixture.controller.abort(new Error('synthetic private abort reason'));
        expected = { code: 'CANCELLED', exitCode: 130 };
        break;
      case 'changed operator': fixture.connection.operatorId = '10004'; break;
    }
    assert.throws(() => actor.query(), expected);
    assert.throws(() => actor.json(), expected);
    if (cause === 'logout') {
      const status = await runOaIdentity('show', fixture.context);
      assert.equal(status.verificationStatus, 'unverified');
      assert.equal(status.source, null);
      assert.equal(status.permissionsVerified, false);
    }
  });
}

test('logging back into the same application scope does not reactivate the previous proof or actor', async (t) => {
  const fixture = await setup(t);
  const actor = await fixture.verify();
  const stale = { code: 'OA_OPERATOR_VERIFICATION_STALE', exitCode: 6 };
  fixture.detach();
  fixture.attach();
  assert.equal(fixture.state.getAuthBinding(fixture.profile.binding), scope);
  assert.equal((await runOaIdentity('show', fixture.context)).verificationStatus, 'unverified');
  assert.throws(() => actor.query(), stale);
  assert.throws(() => actor.json(), stale);

  fixture.clock.value++;
  const replacement = await fixture.verify();
  assert.deepEqual(replacement.query(), { userid: operatorId });
  assert.throws(() => actor.query(), stale);
  assert.throws(() => actor.json(), stale);
});

test('a verification storage failure is uncertain and does not report a committed proof', async (t) => {
  const fixture = await setup(t);
  await assert.rejects(fixture.verify(async () => {
    fixture.state.close();
    return personPage;
  }), { code: 'IDENTITY_COMMIT_UNCERTAIN', exitCode: 11 });
  assert.equal(fixture.open().getOperatorVerification(fixture.profile.binding), undefined);
});

test('a binding detached while the personnel request is in flight cannot acquire a proof', async (t) => {
  const fixture = await setup(t);
  await assert.rejects(fixture.verify(async () => {
    fixture.detach();
    return personPage;
  }), { code: 'OA_IDENTITY_CHANGED', exitCode: 6 });
  assert.equal(fixture.state.getOperatorVerification(fixture.profile.binding), undefined);
});

test('a later no-match verification prevents an older response from restoring the proof', async (t) => {
  const fixture = await setup(t);
  const actor = await fixture.verify();
  fixture.clock.value++;
  let begin!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const delayed = assert.rejects(fixture.verify(async () => {
    begin();
    await held;
    return personPage;
  }), { code: 'OA_IDENTITY_CHANGED', exitCode: 6 });
  const stale = { code: 'OA_OPERATOR_VERIFICATION_STALE', exitCode: 6 };
  try {
    await Promise.race([started, delayed]);
    assert.throws(() => actor.query(), stale);
    fixture.clock.value++;
    await assert.rejects(fixture.verify(async () => ({ data: { current: 1, pageSize: 100, total: 0, data: [] } })), {
      code: 'OA_OPERATOR_NOT_FOUND', exitCode: 6,
    });
    assert.equal(fixture.state.getOperatorVerification(fixture.profile.binding), undefined);
    assert.throws(() => actor.query(), stale);
    assert.throws(() => actor.json(), stale);
  } finally {
    release();
    await delayed.catch(() => undefined);
  }
  await delayed;
  assert.equal(fixture.open().getOperatorVerification(fixture.profile.binding), undefined);
});

test('changed credential references make the identity proof stale without detaching the application binding', async (t) => {
  const fixture = await setup(t);
  await fixture.verify();
  const before = await runOaIdentity('show', fixture.context);
  assert.equal(before.verificationStatus, 'verified');
  const config = JSON.parse(await readFile(fixture.configPath, 'utf8')) as {
    connections: { 'fixture-oa': { appSecretRef: string } };
  };
  config.connections['fixture-oa'].appSecretRef = 'env:FIXTURE_CHANGED_OA_SECRET';
  await writeFile(fixture.configPath, JSON.stringify(config));
  const after = await runOaIdentity('show', fixture.context);
  assert.equal(after.verificationStatus, 'stale');
  assert.equal(after.permissionsVerified, false);
  assert.equal(fixture.state.getAuthBinding(fixture.profile.binding), scope);
});

test('strict personnel transport rejects unsafe numeric IDs and the default preserves their raw digits', async (t) => {
  const fixture = await setup(t);
  const raw = `{"errcode":0,"data":{"current":1,"pageSize":100,"total":1,"data":[{"id":${operatorId},"username":"合成员工"}]}}`;
  const fetch: typeof globalThis.fetch = async () => new Response(raw);
  const transport = new OaTransport({ baseUrl, environment: 'test', fetch });
  const strict = new OaTransport({ baseUrl, environment: 'test', fetch, rejectUnsafeIntegers: true });
  const token = async () => 'FIXTURE_ACCESS_TOKEN';
  const result = await transport.request({ method: 'POST', path: '/api/hrm/restful/queryEmployee', json: {} }, token);
  assert.deepEqual(result.data, { current: 1, pageSize: 100, total: 1, data: [{ id: operatorId, username: '合成员工' }] });
  await assert.rejects(fixture.verify((request, options) => strict.request(request, token, options)), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, 'OA_PROTOCOL_ERROR');
    assert.equal(error.exitCode, 6);
    assert.doesNotMatch(error.message, /9007199254740993123|合成员工/);
    return true;
  });
  assert.equal(fixture.state.getOperatorVerification(fixture.profile.binding), undefined);
});
