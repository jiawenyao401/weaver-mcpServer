import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { EncryptedFileCredentialStore, KeyringCredentialStore, loadCredentialMasterKey } from '../src/runtime/credentials.js';

const scope = 'oa:test:app';
const masterKey = Buffer.alloc(32, 11);

test('encrypted credential slots persist across instances and do not expose the value', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credentials-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = new EncryptedFileCredentialStore(directory, masterKey);
  const value = 'test-only-credential-value';
  const first = await store.create(scope, value);
  const second = await store.create(scope, value);
  assert.notEqual(first, second);

  const files = await readdir(directory);
  assert.equal(files.length, 2);
  const path = join(directory, files.find((file) => file.includes(first))!);
  const ciphertext = await readFile(path);
  assert.equal(ciphertext.includes(value), false);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);

  const reopened = new EncryptedFileCredentialStore(directory, masterKey);
  assert.equal(await reopened.read(scope, first), value);
  assert.equal(await reopened.read('oa:production:app', first), undefined);
  await reopened.remove(scope, first);
  assert.equal(await store.read(scope, first), undefined);
  assert.equal(await store.read(scope, second), value);
});

test('wrong key, slot substitution and corrupted ciphertext fail without deleting records', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credentials-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = new EncryptedFileCredentialStore(directory, masterKey);
  const first = await store.create(scope, 'fixture-a');
  const second = await store.create(scope, 'fixture-b');
  const files = await readdir(directory);
  const firstPath = join(directory, files.find((file) => file.includes(first))!);
  const secondPath = join(directory, files.find((file) => file.includes(second))!);
  const original = await readFile(firstPath);

  const wrong = new EncryptedFileCredentialStore(directory, Buffer.alloc(32, 12));
  await assert.rejects(wrong.read(scope, first), { code: 'CREDENTIAL_DATA_INVALID' });
  await assert.rejects(wrong.remove(scope, first), { code: 'CREDENTIAL_DATA_INVALID' });
  assert.deepEqual(await readFile(firstPath), original);

  await writeFile(secondPath, original);
  await assert.rejects(store.read(scope, second), { code: 'CREDENTIAL_DATA_INVALID' });

  const tampered = Buffer.from(original);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
  await writeFile(firstPath, tampered);
  await assert.rejects(store.read(scope, first), { code: 'CREDENTIAL_DATA_INVALID' });
  assert.deepEqual(await readFile(firstPath), tampered);
});

test('encrypted credential slots reject a symlink', { skip: process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credentials-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = new EncryptedFileCredentialStore(directory, masterKey);
  const reference = await store.create(scope, 'fixture');
  const slot = join(directory, (await readdir(directory))[0]!);
  const other = join(directory, 'other');
  await rename(slot, other);
  await symlink(other, slot);
  await assert.rejects(store.read(scope, reference), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
  await assert.rejects(store.remove(scope, reference), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
  assert.equal((await stat(other)).isFile(), true);
});

test('master key accepts an explicit injected value or restricted file only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credentials-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const encoded = masterKey.toString('base64');
  const filePath = join(directory, 'master-key');
  await writeFile(filePath, `${encoded}\n`, { mode: 0o600 });
  assert.deepEqual(await loadCredentialMasterKey({ envValue: encoded }), masterKey);
  assert.deepEqual(await loadCredentialMasterKey({ filePath }), masterKey);
  await assert.rejects(loadCredentialMasterKey({}), { code: 'CREDENTIAL_MASTER_KEY_SOURCE_REQUIRED' });
  await assert.rejects(loadCredentialMasterKey({ envValue: encoded, filePath }), { code: 'CREDENTIAL_MASTER_KEY_SOURCE_REQUIRED' });
  await assert.rejects(loadCredentialMasterKey({ envValue: encoded.slice(0, -1) }), { code: 'CREDENTIAL_MASTER_KEY_INVALID' });
  const oversized = join(directory, 'oversized');
  await writeFile(oversized, encoded.padEnd(129), { mode: 0o600 });
  await assert.rejects(loadCredentialMasterKey({ filePath: oversized }), { code: 'CREDENTIAL_MASTER_KEY_FILE_UNAVAILABLE' });
  if (process.platform !== 'win32') {
    const mountedPath = join(directory, 'mounted-key');
    await symlink(filePath, mountedPath);
    assert.deepEqual(await loadCredentialMasterKey({ filePath: mountedPath }), masterKey);
    await chmod(filePath, 0o644);
    await assert.rejects(loadCredentialMasterKey({ filePath }), { code: 'CREDENTIAL_MASTER_KEY_FILE_UNAVAILABLE' });
  }
});

test('master key file rejects a FIFO without a writer', { skip: process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-credentials-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const filePath = join(directory, 'fifo');
  const run = promisify(execFile);
  await run('mkfifo', ['-m', '600', filePath], { timeout: 4000, killSignal: 'SIGKILL' });
  const source = new URL('../src/runtime/credentials.ts', import.meta.url).href;
  const code = `
    import { loadCredentialMasterKey } from ${JSON.stringify(source)};
    try {
      await loadCredentialMasterKey({ filePath: ${JSON.stringify(filePath)} });
    } catch (error) {
      process.stdout.write(error.code);
    }
  `;
  const { stdout } = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    timeout: 4000,
    killSignal: 'SIGKILL',
  });
  assert.equal(stdout, 'CREDENTIAL_MASTER_KEY_FILE_UNAVAILABLE');
});

test('desktop adapter keeps versions separate and hides keyring errors', async () => {
  const entries = new Map<string, string>();
  const store = new KeyringCredentialStore({
    get: async (account) => entries.get(account),
    set: async (account, value) => { entries.set(account, value); },
    delete: async (account) => entries.delete(account),
  });
  const first = await store.create(scope, 'fixture-old');
  const second = await store.create(scope, 'fixture-new');
  assert.equal(await store.read(scope, first), 'fixture-old');
  assert.equal(await store.read(scope, second), 'fixture-new');
  assert.equal(await store.read('other-scope', second), undefined);
  await store.remove(scope, second);
  assert.equal(await store.read(scope, second), undefined);
  assert.equal(await store.read(scope, first), 'fixture-old');

  const broken = new KeyringCredentialStore({
    get: async () => { throw new Error('native error with private contents'); },
    set: async () => { throw new Error('native error with private contents'); },
    delete: async () => { throw new Error('native error with private contents'); },
  });
  await assert.rejects(broken.read(scope, first), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'CREDENTIAL_STORE_UNAVAILABLE');
    assert.doesNotMatch(error.message, /private contents/);
    return true;
  });
});
