import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createConfiguredCredentialStore, KeyringCredentialStore, resolveCredentialReference } from '../src/runtime/credentials.js';
import { CliError } from '../src/runtime/errors.js';

const maximum = 16 * 1024;
const envKey = Buffer.alloc(32, 17).toString('base64');
const encrypted = { HUAQING_CREDENTIAL_STORE: 'encrypted-file' };

test('environment references use only the selected variable and preserve the secret text', async () => {
  const fixture = '  a test-only value  ';
  assert.equal(await resolveCredentialReference('env:FIXTURE', { env: { FIXTURE: fixture } }), fixture);
  const multibyte = 'é'.repeat(maximum / 2);
  assert.equal(await resolveCredentialReference('env:FIXTURE', { env: { FIXTURE: multibyte } }), multibyte);
  for (const value of ['', '  ', `${multibyte}x`, undefined]) {
    await assert.rejects(resolveCredentialReference('env:FIXTURE', { env: { FIXTURE: value } }), {
      code: 'CREDENTIAL_REFERENCE_UNAVAILABLE', exitCode: 3,
    });
  }
  for (const reference of ['FIXTURE_SECRET', 'env:NAME=FIXTURE_SECRET', 'file:relative', 'file://root/secret', 'keyring:service/account/extra']) {
    await assert.rejects(resolveCredentialReference(reference, { env: {} }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'CREDENTIAL_REFERENCE_INVALID');
      assert.doesNotMatch(error.message, /FIXTURE_SECRET|relative|root|extra/);
      return true;
    });
  }
});

test('secret files are bounded UTF-8 and remove at most one final LF or CRLF', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credential-sources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture secret');
  const reference = `file:${path}`;
  const value = '  test-only file text  ';
  for (const suffix of ['', '\n', '\r\n']) {
    await writeFile(path, value + suffix, { mode: 0o600 });
    assert.equal(await resolveCredentialReference(reference), value);
  }
  const limit = 'x'.repeat(maximum);
  await writeFile(path, `${limit}\r\n`);
  assert.equal(await resolveCredentialReference(reference), limit);
  for (const content of ['', '\n', `${value}\n\n`, `${limit}x`, Buffer.from([0xff, 0xfe])]) {
    await writeFile(path, content);
    await assert.rejects(resolveCredentialReference(reference), { code: 'CREDENTIAL_REFERENCE_UNAVAILABLE', exitCode: 3 });
  }
  for (const invalidPath of [directory, join(directory, 'absent')]) {
    await assert.rejects(resolveCredentialReference(`file:${invalidPath}`), { code: 'CREDENTIAL_REFERENCE_UNAVAILABLE' });
  }
});

test('file references allow group-readable mounts and reject broader access', { skip: process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credential-mount-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'target');
  const mounted = join(directory, 'mount');
  await writeFile(path, 'fixture');
  await chmod(path, 0o440);
  await symlink(path, mounted);
  assert.equal(await resolveCredentialReference(`file:${mounted}`), 'fixture');
  for (const mode of [0o644, 0o660]) {
    await chmod(path, mode);
    await assert.rejects(resolveCredentialReference(`file:${mounted}`), { code: 'CREDENTIAL_REFERENCE_UNAVAILABLE' });
  }
});

test('file references reject an unopened FIFO without blocking', { skip: process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credential-fifo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fifo = join(directory, 'fifo');
  const run = promisify(execFile);
  await run('mkfifo', ['-m', '600', fifo], { timeout: 4000, killSignal: 'SIGKILL' });
  const source = new URL('../src/runtime/credentials.ts', import.meta.url).href;
  const script = `
    import { resolveCredentialReference } from ${JSON.stringify(source)};
    try { await resolveCredentialReference(${JSON.stringify(`file:${fifo}`)}); }
    catch (error) { process.stdout.write(error.code); }
  `;
  const result = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 4000, killSignal: 'SIGKILL' });
  assert.equal(result.stdout, 'CREDENTIAL_REFERENCE_UNAVAILABLE');
  assert.equal(result.stderr, '');
});

test('keyring references pass the exact service and account and sanitize native failures', async () => {
  const reference = 'keyring:Fixture.Service/fixture-account';
  assert.equal(await resolveCredentialReference(reference, {
    keyringRead: async (service, account) => {
      assert.equal(service, 'Fixture.Service');
      assert.equal(account, 'fixture-account');
      return '  test-only keyring text  ';
    },
  }), '  test-only keyring text  ');
  for (const keyringRead of [async () => undefined, async () => '', async () => 'x'.repeat(maximum + 1), async () => {
    throw new Error('synthetic native secret and service/account details');
  }]) {
    await assert.rejects(resolveCredentialReference(reference, { keyringRead }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'CREDENTIAL_REFERENCE_UNAVAILABLE');
      assert.doesNotMatch(error.message, /synthetic|fixture|service|account/i);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('credential reads cancel without exposing the supplied abort reason or leaving listeners', async () => {
  const controller = new AbortController();
  let readStarted = false;
  let complete!: (value: string) => void;
  const late = new Promise<string>((resolve) => { complete = resolve; });
  const promise = resolveCredentialReference('keyring:fixture/entry', {
    signal: controller.signal,
    keyringRead: async () => { readStarted = true; return late; },
  });
  await Promise.resolve();
  assert.equal(readStarted, true);
  controller.abort(new Error('synthetic private reason'));
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, 'CANCELLED');
    assert.equal(error.exitCode, 130);
    assert.doesNotMatch(error.message, /synthetic private reason/);
    return true;
  });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  complete('fixture late value');
  await assert.rejects(resolveCredentialReference('env:FIXTURE', { env: { FIXTURE: 'value' }, signal: controller.signal }), { code: 'CANCELLED' });
});

test('configured encrypted stores preserve identity across key sources and isolate key and directory changes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-configured-vault-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateHome = join(directory, 'state');
  await mkdir(stateHome, { mode: 0o700 });
  const filePath = join(directory, 'synthetic-external-key');
  await writeFile(filePath, `${envKey}\n`, { mode: 0o600 });
  const environmentStore = await createConfiguredCredentialStore({ stateHome, env: { ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY: envKey } });
  const mountedStore = await createConfiguredCredentialStore({ stateHome, env: { ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY_FILE: filePath } });
  assert.match(environmentStore.id, /^[a-f0-9]{64}$/);
  assert.equal(mountedStore.id, environmentStore.id);
  assert.deepEqual(await readdir(stateHome), []);

  const ref = await environmentStore.store.create('scope', 'test-only-session');
  assert.equal(await mountedStore.store.read('scope', ref), 'test-only-session');
  const changedKey = await createConfiguredCredentialStore({
    stateHome, env: { ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 18).toString('base64') },
  });
  const changedDirectory = await createConfiguredCredentialStore({
    stateHome: join(stateHome, 'other'), env: { ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY: envKey },
  });
  assert.notEqual(changedKey.id, environmentStore.id);
  assert.notEqual(changedDirectory.id, environmentStore.id);
  await assert.rejects(changedKey.store.read('scope', ref), { code: 'CREDENTIAL_DATA_INVALID' });
});

test('configured storage defaults to keyring and rejects invalid or missing encryption setup', async (t) => {
  const stateHome = await mkdtemp(join(tmpdir(), 'huaqing-vault-selection-'));
  t.after(() => rm(stateHome, { recursive: true, force: true }));
  const defaultStore = await createConfiguredCredentialStore({ stateHome, env: {} });
  const configured = await createConfiguredCredentialStore({ stateHome, env: { HUAQING_CREDENTIAL_STORE: 'keyring' } });
  assert.ok(defaultStore.store instanceof KeyringCredentialStore);
  assert.equal(defaultStore.id, configured.id);
  assert.deepEqual(await readdir(stateHome), []);
  await assert.rejects(createConfiguredCredentialStore({ stateHome, env: { HUAQING_CREDENTIAL_STORE: 'fixture-unknown-backend' } }), {
    code: 'CREDENTIAL_STORE_INVALID',
  });
  await assert.rejects(createConfiguredCredentialStore({ stateHome, env: encrypted }), { code: 'CREDENTIAL_MASTER_KEY_SOURCE_REQUIRED' });
  await assert.rejects(createConfiguredCredentialStore({ stateHome, env: {
    ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY: envKey, HUAQING_CREDENTIAL_MASTER_KEY_FILE: join(stateHome, 'missing'),
  } }), { code: 'CREDENTIAL_MASTER_KEY_SOURCE_REQUIRED' });
  await assert.rejects(createConfiguredCredentialStore({ stateHome, env: {
    ...encrypted, HUAQING_CREDENTIAL_MASTER_KEY_FILE: 'relative-file',
  } }), { code: 'CREDENTIAL_MASTER_KEY_FILE_UNAVAILABLE' });
});
