import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OaSessionManager } from '../src/providers/oa/session.js';
import type { OaAuthSession } from '../src/providers/oa/auth.js';
import type { CredentialStore } from '../src/runtime/credentials.js';
import { CliError } from '../src/runtime/errors.js';
import { LocalState } from '../src/runtime/state.js';

const scope = 'oa:test:fixture-application';
const firstBinding = 'a'.repeat(64);
const secondBinding = 'b'.repeat(64);
const storeId = 'c'.repeat(64);
const accessLifetime = 120_000;

type ManagerOptions = ConstructorParameters<typeof OaSessionManager>[0];
type Auth = NonNullable<ManagerOptions['auth']>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-oa-session-'));
  const clock = { now: 1_700_000_000_000 };
  const now = () => clock.now;
  const states: LocalState[] = [];
  t.after(() => {
    for (const state of states) state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const records = new Map<string, string>();
  const store: CredentialStore = {
    async create(scope, value) {
      const reference = randomUUID();
      records.set(`${scope}/${reference}`, value);
      return reference;
    },
    async read(scope, reference) { return records.get(`${scope}/${reference}`); },
    async remove(scope, reference) { records.delete(`${scope}/${reference}`); },
  };
  const loadStore = async () => ({ store, id: storeId });
  const open = () => {
    const state = new LocalState(directory, { now });
    states.push(state);
    return state;
  };
  const manager = (options: Partial<ManagerOptions> = {}) => new OaSessionManager({
    scope, binding: firstBinding, state: options.state ?? open(), loadStore, now, timeoutMs: 3000, ...options,
  });
  const issue = (name: string): OaAuthSession => ({
    accessToken: `fixture-access-${name}`,
    refreshToken: `fixture-refresh-${name}`,
    expiresIn: accessLifetime / 1000,
    accessExpiresAt: now() + accessLifetime,
  });
  return { clock, records, store, manager, issue };
}

test('concurrent logins for two profiles share one application session and use cache on later reads', async (t) => {
  const fixture = setup(t);
  const started = deferred<void>();
  const completion = deferred<OaAuthSession>();
  let loginCalls = 0;
  const auth: Auth = {
    async login() {
      loginCalls++;
      started.resolve();
      return completion.promise;
    },
    async refresh() { assert.fail('fresh application session must not refresh'); },
  };
  const first = fixture.manager({ auth });
  const second = fixture.manager({ binding: secondBinding, auth });
  const logInFirst = first.login();
  await started.promise;
  const logInSecond = second.login();
  completion.resolve(fixture.issue('shared'));
  const [left, right] = await Promise.all([logInFirst, logInSecond]);
  assert.equal(left.status, 'active');
  assert.deepEqual(right, left);
  assert.equal(loginCalls, 1);
  assert.equal(fixture.records.size, 1);

  const cacheOnly = fixture.manager({ binding: secondBinding });
  assert.equal(await cacheOnly.getToken(), 'fixture-access-shared');
  assert.deepEqual(cacheOnly.status(), left);
  assert.equal(loginCalls, 1);
});

test('two expired profile reads rotate the application refresh token once', async (t) => {
  const fixture = setup(t);
  const started = deferred<void>();
  const completion = deferred<OaAuthSession>();
  const refreshTokens: string[] = [];
  let loginCalls = 0;
  const auth: Auth = {
    async login() { loginCalls++; return fixture.issue('initial'); },
    async refresh(refreshToken) {
      refreshTokens.push(refreshToken);
      started.resolve();
      return completion.promise;
    },
  };
  const first = fixture.manager({ auth });
  const second = fixture.manager({ binding: secondBinding, auth });
  await first.login();
  await second.login();
  fixture.clock.now += accessLifetime;
  assert.equal(first.status().status, 'expired');
  const left = first.getToken();
  await started.promise;
  const right = second.getToken();
  completion.resolve(fixture.issue('rotated'));
  assert.deepEqual(await Promise.all([left, right]), ['fixture-access-rotated', 'fixture-access-rotated']);
  assert.deepEqual(refreshTokens, ['fixture-refresh-initial']);
  assert.equal(loginCalls, 1);
  assert.equal(fixture.records.size, 1);
  assert.equal(fixture.manager().status().status, 'active');
  assert.equal(await fixture.manager().getToken(), 'fixture-access-rotated');
});

test('logout detaches only the selected profile and deletes the credential on final detach', async (t) => {
  const fixture = setup(t);
  let loginCalls = 0;
  const auth: Auth = {
    async login() { loginCalls++; return fixture.issue('shared'); },
    async refresh() { assert.fail('logout must not call OA'); },
  };
  const first = fixture.manager({ auth });
  const second = fixture.manager({ binding: secondBinding, auth });
  await first.login();
  await second.login();

  assert.equal((await first.logout()).status, 'logged-out');
  assert.equal(first.status().status, 'logged-out');
  assert.equal(fixture.records.size, 1);
  await assert.rejects(first.getToken(), { code: 'OA_LOGIN_REQUIRED', exitCode: 3 });
  assert.equal(await second.getToken(), 'fixture-access-shared');
  assert.equal(loginCalls, 1);

  assert.equal((await second.logout()).status, 'logged-out');
  assert.equal(fixture.records.size, 0);
  assert.equal(second.status().status, 'logged-out');
  await assert.rejects(second.getToken(), { code: 'OA_LOGIN_REQUIRED', exitCode: 3 });
  assert.equal(loginCalls, 1);
});

test('an uncertain last logout cannot expose a token whose removal is still in flight', async (t) => {
  const fixture = setup(t);
  const removalStarted = deferred<void>();
  const finishRemoval = deferred<void>();
  const removed = deferred<void>();
  let loginCalls = 0;
  const auth: Auth = {
    async login() { return fixture.issue(++loginCalls === 1 ? 'initial' : 'recovered'); },
    async refresh() { assert.fail('an uncertain logout must not refresh the old token'); },
  };
  const active = fixture.manager({ auth });
  await active.login();
  const slowStore: CredentialStore = {
    ...fixture.store,
    async remove(scope, reference) {
      removalStarted.resolve();
      await finishRemoval.promise;
      await fixture.store.remove(scope, reference);
      removed.resolve();
    },
  };
  const loggingOut = fixture.manager({ loadStore: async () => ({ store: slowStore, id: storeId }), timeoutMs: 100 });
  const failed = assert.rejects(loggingOut.logout(), { code: 'AUTH_COMMIT_UNCERTAIN', exitCode: 11 });
  try {
    await Promise.race([removalStarted.promise, failed]);
    await failed;
    assert.equal(active.status().status, 'uncertain');
    await assert.rejects(active.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
    assert.equal((await active.login()).status, 'active');
  } finally { finishRemoval.resolve(); }
  await removed.promise;
  assert.equal(await active.getToken(), 'fixture-access-recovered');
  assert.equal(loginCalls, 2);
  assert.equal(fixture.records.size, 1);
});

test('a lost refresh response prevents old refresh replay until an explicit login obtains a fresh grant', async (t) => {
  const fixture = setup(t);
  let loginCalls = 0;
  const refreshTokens: string[] = [];
  const auth: Auth = {
    async login() { return fixture.issue(++loginCalls === 1 ? 'initial' : 'recovered'); },
    async refresh(refreshToken) {
      refreshTokens.push(refreshToken);
      throw new Error('synthetic private upstream failure');
    },
  };
  const first = fixture.manager({ auth });
  const second = fixture.manager({ binding: secondBinding, auth });
  await first.login();
  await second.login();
  fixture.clock.now += accessLifetime;
  await assert.rejects(first.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(first.status().status, 'uncertain');
  assert.equal(second.status().status, 'uncertain');
  await assert.rejects(second.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.deepEqual(refreshTokens, ['fixture-refresh-initial']);
  assert.equal(loginCalls, 1);

  assert.equal((await second.login()).status, 'active');
  assert.equal(await first.getToken(), 'fixture-access-recovered');
  assert.equal(loginCalls, 2);
  assert.deepEqual(refreshTokens, ['fixture-refresh-initial']);
  assert.equal(fixture.records.size, 1);
});

test('credential creation failure after a returned refresh cannot reuse the old token', async (t) => {
  const fixture = setup(t);
  let failCreation = false;
  let refreshCalls = 0;
  let loginCalls = 0;
  const store: CredentialStore = {
    ...fixture.store,
    async create(scope, value) {
      if (failCreation) throw new Error('synthetic storage failure');
      return fixture.store.create(scope, value);
    },
  };
  const manager = fixture.manager({
    loadStore: async () => ({ store, id: storeId }),
    auth: {
      async login() { return fixture.issue(++loginCalls === 1 ? 'initial' : 'fresh'); },
      async refresh() { refreshCalls++; return fixture.issue('not-saved'); },
    },
  });
  await manager.login();
  fixture.clock.now += accessLifetime;
  failCreation = true;
  await assert.rejects(manager.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(manager.status().status, 'uncertain');
  assert.equal(fixture.records.size, 1);
  failCreation = false;
  await assert.rejects(manager.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(refreshCalls, 1);

  assert.equal((await manager.login()).status, 'active');
  assert.equal(await manager.getToken(), 'fixture-access-fresh');
  assert.equal(loginCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal(fixture.records.size, 1);
});

test('a credential that expires after creation is discarded before publication', async (t) => {
  const fixture = setup(t);
  let createdRef: string | undefined;
  const removals: string[] = [];
  const store: CredentialStore = {
    ...fixture.store,
    async create(scope, value) {
      createdRef = await fixture.store.create(scope, value);
      fixture.clock.now += 1000;
      return createdRef;
    },
    async remove(scope, reference) {
      removals.push(reference);
      await fixture.store.remove(scope, reference);
    },
  };
  const manager = fixture.manager({
    loadStore: async () => ({ store, id: storeId }),
    auth: {
      async login() { return { ...fixture.issue('short-lived'), expiresIn: 1, accessExpiresAt: fixture.clock.now + 1000 }; },
      async refresh() { assert.fail('no previous session can be refreshed'); },
    },
  });
  await assert.rejects(manager.login(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.ok(createdRef);
  assert.deepEqual(removals, [createdRef]);
  assert.equal(fixture.records.size, 0);
  assert.equal(manager.status().status, 'uncertain');
  assert.equal(manager.options.state.getAuth(scope)?.secretRef, null);
});

test('failed old-token cleanup stays pending until the last profile logs out', async (t) => {
  const fixture = setup(t);
  let failRemoval = false;
  let refreshCalls = 0;
  const store: CredentialStore = {
    ...fixture.store,
    async remove(scope, reference) {
      if (failRemoval) throw new Error('synthetic unavailable credential store');
      await fixture.store.remove(scope, reference);
    },
  };
  const manager = fixture.manager({
    loadStore: async () => ({ store, id: storeId }),
    auth: {
      async login() { return fixture.issue('initial'); },
      async refresh() { refreshCalls++; return fixture.issue('rotated'); },
    },
  });
  await manager.login();
  const retired = manager.options.state.getAuth(scope)?.secretRef;
  assert.ok(retired);
  fixture.clock.now += accessLifetime;
  failRemoval = true;
  const rotated = await manager.login();
  assert.equal(rotated.status, 'active');
  assert.equal(rotated.cleanupPending, true);
  assert.equal(refreshCalls, 1);
  assert.equal(fixture.records.size, 2);
  assert.equal(await manager.getToken(), 'fixture-access-rotated');
  const reopened = fixture.manager();
  assert.equal(reopened.status().cleanupPending, true);
  assert.deepEqual(reopened.options.state.getAuthCleanup(scope), [{ secretRef: retired, storeId }]);

  failRemoval = false;
  const loggedOut = await manager.logout();
  assert.equal(loggedOut.status, 'logged-out');
  assert.equal(loggedOut.cleanupPending, false);
  assert.equal(reopened.status().cleanupPending, false);
  assert.deepEqual(reopened.options.state.getAuthCleanup(scope), []);
  assert.equal(fixture.records.size, 0);
});

test('a stale refresh completion cannot replace a newer generation after lease expiry', async (t) => {
  const fixture = setup(t);
  const started = deferred<void>();
  const completion = deferred<OaAuthSession>();
  let loginCalls = 0;
  let refreshCalls = 0;
  const auth: Auth = {
    async login() { return fixture.issue(++loginCalls === 1 ? 'initial' : 'winner'); },
    async refresh() { refreshCalls++; started.resolve(); return completion.promise; },
  };
  const first = fixture.manager({ auth });
  const second = fixture.manager({ binding: secondBinding, auth });
  await first.login();
  await second.login();
  fixture.clock.now += accessLifetime;
  const stale = first.getToken();
  try {
    await Promise.race([started.promise, stale]);
    assert.equal(second.status().status, 'authenticating');
    fixture.clock.now += 10_000;
    assert.equal(second.status().status, 'uncertain');
    assert.equal((await second.login()).status, 'active');
  } finally {
    completion.resolve(fixture.issue('stale'));
    await stale.catch(() => undefined);
  }
  await assert.rejects(stale, { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(await first.getToken(), 'fixture-access-winner');
  assert.equal(await second.getToken(), 'fixture-access-winner');
  assert.equal(loginCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal(fixture.records.size, 1);
});

for (const replaceSession of [false, true]) {
  test(`a cached read with an expired lease cannot return a token after ${replaceSession ? 'logout and re-login' : 'logout'}`, async (t) => {
    const fixture = setup(t);
    const readStarted = deferred<void>();
    const finishRead = deferred<void>();
    let loginCalls = 0;
    const current = fixture.manager({ auth: {
      async login() { return fixture.issue(++loginCalls === 1 ? 'original' : 'replacement'); },
      async refresh() { assert.fail('this scenario must not dispatch a refresh'); },
    } });
    await current.login();
    const slowStore: CredentialStore = {
      ...fixture.store,
      async read(scope, reference) {
        const captured = await fixture.store.read(scope, reference);
        readStarted.resolve();
        await finishRead.promise;
        return captured;
      },
    };
    const reader = fixture.manager({ loadStore: async () => ({ store: slowStore, id: storeId }) });
    const staleRead = reader.getToken();
    try {
      await Promise.race([readStarted.promise, staleRead]);
      fixture.clock.now += 10_000;
      assert.equal((await current.logout()).status, 'logged-out');
      if (replaceSession) assert.equal((await current.login()).status, 'active');
    } finally {
      finishRead.resolve();
      await staleRead.catch(() => undefined);
    }
    await assert.rejects(staleRead, { code: replaceSession ? 'AUTH_SESSION_CHANGED' : 'OA_LOGIN_REQUIRED', exitCode: 3 });
    if (replaceSession) assert.equal(await current.getToken(), 'fixture-access-replacement');
    else assert.equal(reader.status().status, 'logged-out');
  });
}

test('a lost first authentication response leaves an uncertain profile binding and requires explicit recovery', async (t) => {
  const fixture = setup(t);
  let loginCalls = 0;
  const manager = fixture.manager({ auth: {
    async login() {
      if (++loginCalls === 1) throw new Error('synthetic lost first response');
      return fixture.issue('recovered');
    },
    async refresh() { assert.fail('there is no existing token to refresh'); },
  } });
  await assert.rejects(manager.login(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(manager.options.state.getAuthBinding(firstBinding), scope);
  assert.equal(fixture.manager().status().status, 'uncertain');
  assert.equal(fixture.records.size, 0);
  await assert.rejects(manager.getToken(), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(loginCalls, 1);
  assert.equal((await manager.login()).status, 'active');
  assert.equal(await manager.getToken(), 'fixture-access-recovered');
  assert.equal(loginCalls, 2);
});

test('a definitive OA authentication rejection keeps its exit code and leaves no usable token', async (t) => {
  const fixture = setup(t);
  const manager = fixture.manager({ auth: {
    async login() { throw new CliError('OA_AUTH_FAILED', 'OA rejected application authentication.', { exitCode: 3 }); },
    async refresh() { assert.fail('a failed initial authentication must not refresh'); },
  } });
  await assert.rejects(manager.login(), { code: 'OA_AUTH_FAILED', exitCode: 3 });
  assert.equal(manager.options.state.getAuthBinding(firstBinding), scope);
  assert.equal(manager.status().status, 'uncertain');
  assert.equal(fixture.records.size, 0);
});

test('a changed backend identity refuses existing reads, reauthentication and final removal', async (t) => {
  const fixture = setup(t);
  let loginCalls = 0;
  let backendOperations = 0;
  const auth: Auth = {
    async login() { loginCalls++; return fixture.issue('initial'); },
    async refresh() { assert.fail('a mismatched backend must not refresh'); },
  };
  const original = fixture.manager({ auth });
  await original.login();
  const wrongStore: CredentialStore = {
    async create() { backendOperations++; assert.fail('must not create in mismatched backend'); },
    async read() { backendOperations++; assert.fail('must not read mismatched backend'); },
    async remove() { backendOperations++; assert.fail('must not delete from mismatched backend'); },
  };
  const mismatched = fixture.manager({ auth, loadStore: async () => ({ store: wrongStore, id: 'd'.repeat(64) }) });
  for (const invoke of [() => mismatched.getToken(), () => mismatched.login(), () => mismatched.logout()]) {
    await assert.rejects(invoke(), { code: 'AUTH_STORE_MISMATCH', exitCode: 3 });
  }
  assert.equal(backendOperations, 0);
  assert.equal(loginCalls, 1);
  assert.equal(mismatched.status().status, 'active');
  assert.equal(await original.getToken(), 'fixture-access-initial');
  assert.equal(fixture.records.size, 1);
});
