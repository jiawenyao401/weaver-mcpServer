import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  getProfile, listProfiles, loadConfig, loadLegacyOaConfig, resolveConfigPaths, saveDefaultProfile, selectProfile,
  type ConfigOptions, type OaConnectionConfig,
} from '../src/runtime/config.js';
import { CliError } from '../src/runtime/errors.js';
import { execute } from '../src/runtime/execute.js';

function fixture() {
  return {
    schemaVersion: 1,
    defaultProfile: 'test',
    profiles: {
      test: { connections: { oa: 'oa-test' } },
      production: { connections: { oa: 'oa-production' } },
    },
    connections: {
      'oa-test': {
        provider: 'oa', environment: 'test', baseUrl: 'https://test.example.invalid/papi/openapi',
        tenantKey: 'test-tenant', corpId: 'test-corp', appKeyRef: 'env:TEST_APP_KEY',
        appSecretRef: 'env:TEST_APP_SECRET', operatorId: '9007199254740993123',
      },
      'oa-production': {
        provider: 'oa', environment: 'production', baseUrl: 'https://prod.example.invalid/papi/openapi',
        tenantKey: 'prod-tenant', corpId: 'prod-corp', appKeyRef: 'keyring:huaqing/prod-key',
        appSecretRef: 'keyring:huaqing/prod-secret',
      },
    },
  };
}

async function sandbox(t: TestContext, value: unknown = fixture()) {
  const dir = await mkdtemp(path.join(tmpdir(), 'huaqing-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  const options: ConfigOptions = { configPath: file, env: {}, homeDir: dir, cwd: dir };
  return { dir, file, options };
}

function errorCode(code: string, forbidden?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    if (forbidden) assert.ok(!JSON.stringify(error).includes(forbidden) && !error.message.includes(forbidden));
    return true;
  };
}

test('platform paths are deterministic and do not discover configuration in cwd', () => {
  assert.deepEqual(resolveConfigPaths({ platform: 'linux', homeDir: '/home/tester', env: {}, cwd: '/workspace' }), {
    configPath: '/home/tester/.config/huaqing/config.json',
    configHome: '/home/tester/.config/huaqing', stateHome: '/home/tester/.local/state/huaqing',
  });
  assert.equal(resolveConfigPaths({ platform: 'darwin', homeDir: '/Users/tester', env: {} }).configPath,
    '/Users/tester/Library/Application Support/huaqing/config/config.json');
  assert.deepEqual(resolveConfigPaths({ platform: 'win32', homeDir: 'C:\\Users\\tester', env: {} }), {
    configPath: 'C:\\Users\\tester\\AppData\\Roaming\\huaqing\\config.json',
    configHome: 'C:\\Users\\tester\\AppData\\Roaming\\huaqing',
    stateHome: 'C:\\Users\\tester\\AppData\\Local\\huaqing\\state',
  });
});

test('explicit file overrides config home while state home remains independent', () => {
  assert.deepEqual(resolveConfigPaths({
    platform: 'linux', homeDir: '/home/tester', cwd: '/workspace', configPath: './named.json',
    env: { HUAQING_CONFIG_HOME: '/custom/config', HUAQING_STATE_HOME: '/custom/state', XDG_CONFIG_HOME: '/xdg/config' },
  }), { configPath: '/workspace/named.json', configHome: '/custom/config', stateHome: '/custom/state' });
  assert.equal(resolveConfigPaths({ platform: 'linux', homeDir: '/home/tester', env: { XDG_STATE_HOME: '/xdg/state' } }).stateHome,
    '/xdg/state/huaqing');
  assert.throws(() => resolveConfigPaths({ env: { HUAQING_CONFIG_HOME: 'relative-secret-value' }, homeDir: '/home/tester' }),
    errorCode('CONFIG_INVALID', 'relative-secret-value'));
});

test('missing configured file reports a typed error and never falls back to cwd', async (t) => {
  const { dir, options } = await sandbox(t);
  await assert.rejects(loadConfig({ ...options, configPath: path.join(dir, 'absent.json') }), errorCode('CONFIG_NOT_FOUND'));
  const { configPath: _file, ...defaultOptions } = options;
  await assert.rejects(loadConfig({ ...defaultOptions, env: { HUAQING_CONFIG_HOME: path.join(dir, 'missing') } }),
    errorCode('CONFIG_NOT_FOUND'));
});

test('profiles resolve complete isolated connections and return frozen context', async (t) => {
  const { options } = await sandbox(t);
  const { config } = await loadConfig(options);
  assert.equal(selectProfile(config), 'test');
  assert.equal(selectProfile(config, 'production'), 'production');
  const selected = getProfile(config, 'test');
  assert.equal(selected.connections.oa?.config.provider, 'oa');
  assert.equal((selected.connections.oa?.config as { operatorId: string }).operatorId, '9007199254740993123');
  assert.equal(selected.connections.oa?.supported, true);
  assert.ok(Object.isFrozen(config.profiles));
  assert.ok(Object.isFrozen(selected.connections.oa?.config));
  assert.throws(() => { (selected.connections.oa!.config as { baseUrl: string }).baseUrl = 'https://changed.invalid'; }, TypeError);
  assert.deepEqual(listProfiles(config), [
    { name: 'production', isDefault: false, connections: { oa: 'oa-production' } },
    { name: 'test', isDefault: true, connections: { oa: 'oa-test' } },
  ]);
  assert.throws(() => selectProfile(config, 'unconfigured-secret-name'), errorCode('PROFILE_NOT_FOUND', 'unconfigured-secret-name'));
});

test('a single profile is not selected implicitly when no default was configured', async (t) => {
  const input = fixture();
  const { defaultProfile: _default, ...withoutDefault } = input;
  const { options } = await sandbox(t, { ...withoutDefault, profiles: { test: input.profiles.test } });
  const { config } = await loadConfig(options);
  assert.throws(() => selectProfile(config), errorCode('PROFILE_REQUIRED'));
});

test('a partial connection cannot inherit fields from another profile', async (t) => {
  const input = fixture();
  const { appSecretRef: _secret, ...partial } = input.connections['oa-test'];
  const { options } = await sandbox(t, { ...input, connections: { ...input.connections, 'oa-test': partial } });
  await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
});

test('the OA service rejects non-OA runtime providers', async (t) => {
  const { options } = await sandbox(t, {
    schemaVersion: 1,
    profiles: { future: { connections: { fund: 'future-fund' } } },
    connections: { 'future-fund': { provider: 'fund', baseUrl: 'https://fund.example.invalid', credentialRefs: { token: 'env:FUND_TOKEN' } } },
  });
  await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
});

test('plain secrets and unrecognized fields are rejected without reflecting their values', async (t) => {
  for (const input of [
    { ...fixture(), password: 'secret-sentinel' },
    { schemaVersion: 1, profiles: {}, connections: { future: { provider: 'fund', token: 'secret-sentinel' } } },
    { ...fixture(), connections: { 'oa-test': { ...fixture().connections['oa-test'], appSecret: 'secret-sentinel' } } },
  ]) {
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID', 'secret-sentinel'));
  }
});

test('credential references validate without reading secret contents', async (t) => {
  const input = fixture();
  input.connections['oa-test'].appSecretRef = `file:${path.join(tmpdir(), 'never-read-secret-file')}`;
  const { options } = await sandbox(t, input);
  await loadConfig(options);
  for (const ref of ['literal-secret-sentinel', 'env:INVALID NAME', 'file:relative-secret-sentinel', 'keyring:missing-item']) {
    input.connections['oa-test'].appSecretRef = ref;
    const current = await sandbox(t, input);
    await assert.rejects(loadConfig(current.options), errorCode('CONFIG_INVALID', ref));
  }
});

test('base URLs reject credential material and preserve the OpenAPI prefix', async (t) => {
  for (const address of [
    'https://user:secret-sentinel@example.invalid/papi/openapi',
    'https://example.invalid/papi/openapi?access_token=secret-sentinel',
    'https://example.invalid/papi/openapi#secret-sentinel',
    'http://public.example.invalid/papi/openapi',
  ]) {
    const input = fixture();
    input.connections['oa-test'].baseUrl = address;
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID', 'secret-sentinel'));
  }
  const input = fixture();
  input.connections['oa-test'].baseUrl = 'http://127.0.0.1:1234/papi/openapi/';
  const { options } = await sandbox(t, input);
  assert.equal(getProfile((await loadConfig(options)).config, 'test').connections.oa?.config.baseUrl,
    'http://127.0.0.1:1234/papi/openapi/');
  input.connections['oa-production'].baseUrl = 'http://127.0.0.1:1234/papi/openapi';
  const current = await sandbox(t, input);
  await assert.rejects(loadConfig(current.options), errorCode('CONFIG_INVALID'));
});

test('private HTTP requires explicit OA opt-in and preserves production profile configuration', async (t) => {
  for (const host of ['10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255']) {
    const input = fixture();
    const connection = { ...input.connections['oa-production'], baseUrl: `http://${host}:8080/papi/openapi/`, allowPrivateHttp: true };
    Object.assign(input.connections['oa-production'], connection);
    const { options } = await sandbox(t, input);
    assert.deepEqual(getProfile((await loadConfig(options)).config, 'production').connections.oa?.config, connection);
  }
  for (const allowPrivateHttp of [undefined, false]) {
    const input = fixture();
    Object.assign(input.connections['oa-production'], { baseUrl: 'http://192.168.1.1/papi/openapi', allowPrivateHttp });
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
  }
  for (const allowPrivateHttp of [undefined, false, true]) {
    const input = fixture();
    Object.assign(input.connections['oa-production'], { allowPrivateHttp });
    const { options } = await sandbox(t, input);
    const selected = getProfile((await loadConfig(options)).config, 'production').connections.oa?.config;
    assert.deepEqual(selected, JSON.parse(JSON.stringify(input.connections['oa-production'])));
  }
});

test('private HTTP does not admit public, DNS, alternate IP notation or other address ranges', async (t) => {
  for (const host of [
    '9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0',
    '8.8.8.8', '100.64.0.1', '169.254.1.1', '127.0.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    'localhost', '10.evil', '192.168.example.invalid', '[::1]', '[fc00::1]', '[::ffff:192.168.1.1]',
    '3232235777', '0xc0a80101', '0300.0250.1.1', '192.168.257', '10.1', '167772161', '0x0a000001',
    '010.0.0.1', '192.168.1.1.', '%31%39%32.168.1.1',
  ]) {
    const input = fixture();
    Object.assign(input.connections['oa-production'], { baseUrl: `http://${host}/papi/openapi`, allowPrivateHttp: true });
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
  }
});

test('private HTTP opt-in requires a boolean and cannot permit URL credential material', async (t) => {
  for (const allowPrivateHttp of [null, 0, 1, 'true', 'false', {}, []]) {
    const input = fixture();
    Object.assign(input.connections['oa-production'], { allowPrivateHttp });
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
  }
  for (const baseUrl of [
    'http://user:secret-sentinel@192.168.1.1/papi/openapi',
    'http://192.168.1.1/papi/openapi?access_token=secret-sentinel',
    'http://192.168.1.1/papi/openapi#secret-sentinel',
  ]) {
    const input = fixture();
    Object.assign(input.connections['oa-production'], { baseUrl, allowPrivateHttp: true });
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID', 'secret-sentinel'));
  }
});

test('OA Web addresses are independent and use the same safe URL policy', async t => {
  const input = fixture();
  const connection = input.connections['oa-test'];
  Object.assign(connection, { webBaseUrl: 'https://web.example.invalid/oa/' });
  const { options } = await sandbox(t, input);
  const profile = await execute('profile.show', {}, { config: options, signal: new AbortController().signal }) as {
    connections: { oa: { config: { baseUrl: string; webBaseUrl: string } } };
  };
  assert.equal(profile.connections.oa.config.baseUrl, connection.baseUrl);
  assert.equal(profile.connections.oa.config.webBaseUrl, 'https://web.example.invalid/oa/');
  for (const webBaseUrl of ['https://user:secret-sentinel@web.example.invalid/',
    'https://web.example.invalid/?token=secret-sentinel', 'https://web.example.invalid/#secret-sentinel',
    'http://192.168.1.10:20600/', 'javascript:alert(1)']) {
    Object.assign(connection, { webBaseUrl });
    await assert.rejects(loadConfig((await sandbox(t, input)).options), errorCode('CONFIG_INVALID', 'secret-sentinel'));
  }
  Object.assign(connection, { webBaseUrl: 'http://192.168.1.10:20600/', allowPrivateHttp: true });
  const parsed = await loadConfig((await sandbox(t, input)).options);
  assert.equal((getProfile(parsed.config, 'test').connections.oa?.config as { webBaseUrl: string }).webBaseUrl, 'http://192.168.1.10:20600/');
});

test('invalid structure, references and JSON fail without leaking parser input', async (t) => {
  for (const input of [
    '{"appSecret":"secret-sentinel", BROKEN}',
    '{"schemaVersion":1,"profiles":{"__proto__":{}},"connections":{}}',
    { ...fixture(), schemaVersion: 2 },
    { ...fixture(), defaultProfile: 'missing' },
    { ...fixture(), profiles: { test: { connections: { oa: 'missing' } } } },
    { ...fixture(), profiles: { test: { connections: { agentos: 'oa-test' } } } },
  ]) {
    const { options } = await sandbox(t, input);
    await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID', 'secret-sentinel'));
  }
});

test('UTF-8 BOM is accepted and invalid encoding or oversized input is rejected', async (t) => {
  const { file, options } = await sandbox(t, `\uFEFF${JSON.stringify(fixture())}`);
  await loadConfig(options);
  await writeFile(file, Buffer.from([0xff, 0xfe, 0x01]));
  await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
  await writeFile(file, ' '.repeat(1024 * 1024 + 1));
  await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
});

test('saveDefaultProfile atomically changes only selection and uses owner-only file permissions', async (t) => {
  const { options, file, dir } = await sandbox(t);
  const previous = await loadConfig(options);
  const saved = await saveDefaultProfile(options, 'production');
  assert.equal(saved.config.defaultProfile, 'production');
  assert.equal(previous.config.defaultProfile, 'test');
  assert.deepEqual(saved.config.connections, previous.config.connections);
  assert.deepEqual(saved.config.profiles, previous.config.profiles);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).defaultProfile, 'production');
  assert.deepEqual(await readdir(dir), ['config.json']);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('unknown profile or a held write lock cannot overwrite configuration', async (t) => {
  const { options, file, dir } = await sandbox(t);
  const original = await readFile(file, 'utf8');
  await assert.rejects(saveDefaultProfile(options, 'absent'), errorCode('PROFILE_NOT_FOUND'));
  assert.deepEqual(await readdir(dir), ['config.json']);
  await writeFile(`${file}.lock`, 'test lock', { mode: 0o600 });
  await assert.rejects(saveDefaultProfile(options, 'production'), errorCode('CONFIG_BUSY'));
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readFile(`${file}.lock`, 'utf8'), 'test lock');
});

test('simultaneous profile updates serialize or explicitly report lock contention', async (t) => {
  const { options, file, dir } = await sandbox(t);
  const results = await Promise.allSettled([
    saveDefaultProfile(options, 'test'), saveDefaultProfile(options, 'production'),
  ]);
  assert.ok(results.some((result) => result.status === 'fulfilled'));
  for (const result of results) if (result.status === 'rejected') errorCode('CONFIG_BUSY')(result.reason);
  assert.ok(['test', 'production'].includes(JSON.parse(await readFile(file, 'utf8')).defaultProfile));
  assert.deepEqual(await readdir(dir), ['config.json']);
});

test('saving through a symlink preserves the linked configuration', { skip: process.platform === 'win32' }, async (t) => {
  const { options, file, dir } = await sandbox(t);
  const link = path.join(dir, 'linked.json');
  await symlink(file, link);
  await assert.rejects(saveDefaultProfile({ ...options, configPath: link }, 'production'), errorCode('CONFIG_UNSAFE_PATH'));
  assert.equal(JSON.parse(await readFile(file, 'utf8')).defaultProfile, 'test');
});

test('FIFO configuration is rejected without waiting for a writer', { skip: process.platform === 'win32', timeout: 10_000 }, async (t) => {
  const { dir, options } = await sandbox(t);
  const fifo = path.join(dir, 'config.fifo');
  const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 2_000 });
  assert.equal(created.status, 0, 'The test must be able to create a FIFO.');
  const childOptions = { ...options, configPath: fifo };
  const moduleUrl = new URL('../src/runtime/config.ts', import.meta.url).href;
  const script = `
    import { loadConfig } from ${JSON.stringify(moduleUrl)};
    try {
      await loadConfig(${JSON.stringify(childOptions)});
      process.exitCode = 1;
    } catch (error) {
      process.stdout.write(error.code ?? 'UNEXPECTED_ERROR');
      process.exitCode = error.code === 'CONFIG_INVALID' ? 0 : 1;
    }
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL',
  });
  assert.equal(child.error, undefined, 'Reading FIFO configuration must finish before the process watchdog.');
  assert.equal(child.status, 0);
  assert.equal(child.stdout, 'CONFIG_INVALID');
});

test('pre-aborted configuration operations do not modify or create files', async (t) => {
  const { dir, file, options } = await sandbox(t);
  const before = await readFile(file, 'utf8');
  const abort = new AbortController();
  abort.abort('secret-cancellation-reason');
  const cancelled = { ...options, signal: abort.signal };
  await assert.rejects(loadConfig(cancelled), errorCode('CANCELLED', 'secret-cancellation-reason'));
  await assert.rejects(saveDefaultProfile(cancelled, 'production'), errorCode('CANCELLED', 'secret-cancellation-reason'));
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await readdir(dir), ['config.json']);
});

test('legacy migration projects only the original OA connection out of a mixed configuration', async t => {
  const value = fixture();
  const mixed = { ...value, profiles: { ...value.profiles, test: { connections: { oa: 'oa-test', agentos: 'a', qcc: 'q' } } },
    connections: { ...value.connections, a: { provider: 'agentos', passwordRef: 'file:/secrets/a' },
      q: { provider: 'qcc', tokenRef: 'file:/secrets/q' } } };
  const { options, file } = await sandbox(t, mixed);
  await assert.rejects(loadConfig(options), errorCode('CONFIG_INVALID'));
  const migrated = await loadLegacyOaConfig(options);
  assert.equal(migrated.path, file);
  assert.deepEqual(migrated.config, (await loadConfig((await sandbox(t, value)).options)).config);
});

test('home and travel template bindings coexist without changing legacy OA identity, credentials or optional-binding semantics', async t => {
  const travelExpense = { workflowId: '1302769933046546435', formId: '1253299138274254854', bindingRequestId: '9007199254740993001' };
  const homeTravelExpense = { workflowId: '1290510326722355255', formId: '1253331513746121491', bindingRequestId: '9007199254740993002' };
  for (const bindings of [{}, { travelExpense }, { homeTravelExpense }, { travelExpense, homeTravelExpense }]) {
    const original = fixture(), connection = { ...original.connections['oa-test'], ...bindings };
    const value = { ...original, connections: { ...original.connections, 'oa-test': connection } };
    const f = await sandbox(t, value), selected = getProfile((await loadConfig(f.options)).config, 'test').connections.oa;
    assert.equal(selected?.supported, true);
    assert.deepEqual(selected?.config, connection, 'Template configuration must not infer an operator or alter existing credential references.');
    assert.ok(Object.isFrozen(selected!.config));
    for (const key of ['travelExpense', 'homeTravelExpense']) {
      const configured: unknown = (selected!.config as unknown as Record<string, unknown>)[key];
      if (key in bindings) assert.ok(Object.isFrozen(configured));
      else assert.equal(configured, undefined, 'The other template must not be silently inherited or aliased.');
    }
    assert.equal(getProfile((await loadConfig(f.options)).config, 'production').connections.oa?.config.provider, 'oa');
    assert.equal('homeTravelExpense' in getProfile((await loadConfig(f.options)).config, 'production').connections.oa!.config, false);
  }
});

test('a reference-free generic draft binding is limited to test while existing production references remain valid', async t => {
  const original = fixture(), connection = original.connections['oa-production'];
  const target = { workflowId: '111', formId: '222', fields: [{ fieldId: '333', componentKey: 'Text' }] };
  const live = { ...target, bindingVerification: 'creatable-workflow' };
  const check = (policy: unknown) => sandbox(t, { ...original, connections: { ...original.connections,
    'oa-production': { ...connection, workflowDrafts: [policy] } } });
  const unbound = await check(live);
  await assert.rejects(loadConfig(unbound.options), errorCode('CONFIG_INVALID'));
  for (const valid of [{ ...target, bindingRequestId: '444' }, { ...live, bindingRequestId: '444' }]) {
    const bound = await check(valid);
    const oa = getProfile((await loadConfig(bound.options)).config, 'production').connections.oa!.config as OaConnectionConfig;
    assert.deepEqual(oa.workflowDrafts, [valid]);
  }
});

test('home binding requires all three canonical target IDs and rejects partial, unsupported or secret-bearing descriptors', async t => {
  const valid = { workflowId: '1290510326722355255', formId: '1253331513746121491', bindingRequestId: '9007199254740993002' };
  const badBindings: unknown[] = [null, {}, [], { ...valid, operatorId: '9007199254740993123' }, { ...valid, token: 'HOME_BINDING_SECRET_CANARY' }];
  for (const key of ['workflowId', 'formId', 'bindingRequestId'] as const) {
    const missing = { ...valid } as Record<string, unknown>; delete missing[key]; badBindings.push(missing);
    for (const value of [undefined, null, 123, '', '0', '01', '1.0', '1e10', '123\n', '1'.repeat(129)]) badBindings.push({ ...valid, [key]: value });
  }
  for (const homeTravelExpense of badBindings) {
    const original = fixture();
    const f = await sandbox(t, { ...original, connections: { ...original.connections, 'oa-test': { ...original.connections['oa-test'], homeTravelExpense } } });
    await assert.rejects(loadConfig(f.options), errorCode('CONFIG_INVALID', 'HOME_BINDING_SECRET_CANARY'));
  }
});

for (const bindingName of ['travelExpense', 'homeTravelExpense'] as const) test(`test ${bindingName} templates with creatable-workflow verification may omit the reference in config and profile output`, async t => {
  const original = fixture();
  const testConnection = original.connections['oa-test'];
  const productionConnection = original.connections['oa-production'];
  const target = { workflowId: '1302769933046546435', formId: '1253299138274254854' };
  const legacy = { ...target, bindingRequestId: '9007199254740993001' };
  const creatable = { ...target, bindingVerification: 'creatable-workflow' };
  const check = (connection: unknown, profile: 'test' | 'production' = 'test') => sandbox(t, {
    ...original, connections: { ...original.connections, [`oa-${profile}`]: connection },
  });
  for (const { profile, connection, binding } of [
    { profile: 'test' as const, connection: { ...testConnection, [bindingName]: creatable }, binding: creatable },
    { profile: 'test' as const, connection: { ...testConnection, [bindingName]: { ...legacy, ...creatable } }, binding: legacy },
    { profile: 'test' as const, connection: { ...testConnection, [bindingName]: legacy }, binding: legacy },
    { profile: 'production' as const, connection: { ...productionConnection, [bindingName]: legacy }, binding: legacy },
  ]) {
    const good = await check(connection, profile);
    const selected = getProfile((await loadConfig(good.options)).config, profile);
    assert.deepEqual(selected.connections.oa?.config, connection);
    assert.deepEqual(await execute('profile.show', {}, { profile, config: good.options, signal: new AbortController().signal }), selected);
    const actual = (selected.connections.oa?.config as OaConnectionConfig)[bindingName]!;
    assert.equal(Object.hasOwn(actual, 'bindingRequestId'), Object.hasOwn(binding, 'bindingRequestId'));
  }
  for (const connection of [
    { ...testConnection, [bindingName]: { ...legacy, bindingVerification: 'automatic' } },
    { ...testConnection, [bindingName]: target },
    { ...testConnection, [bindingName]: { ...creatable, formId: `${target.formId}\n` } },
    ...[null, '', 1, '0', '01', '123\n', '1'.repeat(129)].map(bindingRequestId =>
      ({ ...testConnection, [bindingName]: { ...creatable, bindingRequestId } })),
  ]) {
    const bad = await check(connection);
    await assert.rejects(loadConfig(bad.options), errorCode('CONFIG_INVALID'));
  }
  for (const binding of [target, creatable, { ...legacy, ...creatable }]) {
    const bad = await check({ ...productionConnection, [bindingName]: binding }, 'production');
    await assert.rejects(loadConfig(bad.options), errorCode('CONFIG_INVALID'));
  }
});
