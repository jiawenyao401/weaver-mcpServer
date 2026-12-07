import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, rename, symlink, chmod, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createFileReadPolicy } from '../src/runtime/file-read-policy.js';
import { snapshotOaAttachments, snapshotOaMaterials, oaInvoiceSnapshotBlob } from '../src/providers/oa/attachments.js';
import { CliError } from '../src/runtime/errors.js';

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-file-policy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'materials'); await mkdir(root, { mode: 0o700 });
  const file = join(root, 'original.pdf'); await writeFile(file, '%PDF-1.7\nPrivate original\n%%EOF');
  const outside = join(home, 'outside.pdf'); await writeFile(outside, '%PDF-1.7\nOUTSIDE_PRIVATE_CANARY\n%%EOF');
  return { home, root, file, outside };
}
function failure(code: string, exitCode: number) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError); assert.equal(error.code, code); assert.equal(error.exitCode, exitCode);
    assert.equal(JSON.stringify(error).includes('OUTSIDE_PRIVATE_CANARY'), false); return true;
  };
}
test('configured roots authorize stable immutable material bytes and preserve the caller path', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([f.root]);
  assert.equal(policy.hasRoots, true);
  const [snapshot] = await snapshotOaAttachments([f.file], { fileReadPolicy: policy }); assert.ok(snapshot);
  assert.equal(snapshot.path, f.file); assert.equal(await oaInvoiceSnapshotBlob(snapshot).text(), '%PDF-1.7\nPrivate original\n%%EOF');
  await writeFile(f.file, '%PDF-1.7\nchanged after snapshot');
  assert.equal(await oaInvoiceSnapshotBlob(snapshot).text(), '%PDF-1.7\nPrivate original\n%%EOF');
});
test('an empty policy denies files even when a wrapper would otherwise accept them', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([]); assert.equal(policy.hasRoots, false);
  await assert.rejects(snapshotOaAttachments([f.file], { fileReadPolicy: policy }), failure('FILE_READ_NOT_ALLOWED', 4));
  await assert.rejects(snapshotOaMaterials([f.file], { fileReadPolicy: policy }), failure('FILE_READ_NOT_ALLOWED', 4));
});
test('root prefix collisions and lexical parent traversal cannot authorize outside files', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([f.root]);
  await assert.rejects(snapshotOaAttachments([f.outside], { fileReadPolicy: policy }), failure('FILE_READ_NOT_ALLOWED', 4));
  const prefix = join(f.home, 'materials-extra'); await mkdir(prefix); const file = join(prefix, 'extra.pdf'); await writeFile(file, '%PDF-1.7\nextra');
  await assert.rejects(policy.authorizeRead(file), failure('FILE_READ_NOT_ALLOWED', 4));
});
test('parent links escaping configured roots and final symbolic links cannot enter an upload snapshot', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([f.root]);
  await symlink(f.home, join(f.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(snapshotOaAttachments([join(f.root, 'escape', 'outside.pdf')], { fileReadPolicy: policy }), failure('FILE_READ_NOT_ALLOWED', 4));
  const final = join(f.root, 'linked.pdf'); await symlink(f.file, final, 'file');
  await assert.rejects(snapshotOaAttachments([final], { fileReadPolicy: policy }), failure('OA_ATTACHMENT_NOT_FILE', 2));
});
test('replacing a root or nested material directory invalidates an existing grant', async t => {
  const f = await fixture(t); const sub = join(f.root, 'nested'); await mkdir(sub); const file = join(sub, 'receipt.pdf'); await writeFile(file, '%PDF-1.7\nreceipt');
  const policy = await createFileReadPolicy([f.root]), grant = await policy.authorizeRead(file);
  await rename(sub, join(f.root, 'old-nested')); await mkdir(sub); await writeFile(file, '%PDF-1.7\nreplacement');
  await assert.rejects(grant.verify(), failure('FILE_READ_CONTEXT_CHANGED', 6));
  const grant2 = await policy.authorizeRead(f.file); await rename(f.root, join(f.home, 'old-root')); await mkdir(f.root, { mode: 0o700 });
  await assert.rejects(grant2.verify(), failure('FILE_READ_CONTEXT_CHANGED', 6));
});
test('actual file reads verify the grant again after reading and reject a replaced parent', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([f.root]);
  const handle = await open(f.file), prototype = Object.getPrototypeOf(handle) as { read: (...args: unknown[]) => Promise<unknown> };
  await handle.close(); const original = prototype.read; let replaced = false;
  t.mock.method(prototype, 'read', async function(this: object, ...args: unknown[]) {
    const result = await original.apply(this, args);
    if (!replaced) { replaced = true; await rename(f.root, join(f.home, 'previous')); await mkdir(f.root, { mode: 0o700 }); await writeFile(f.file, '%PDF-1.7\nreplacement'); }
    return result;
  });
  await assert.rejects(snapshotOaAttachments([f.file], { fileReadPolicy: policy }), error => {
    assert.ok(error instanceof CliError); assert.equal(error.exitCode, 6);
    assert.ok(['OA_ATTACHMENT_CHANGED', 'FILE_READ_CONTEXT_CHANGED'].includes(error.code)); return true;
  });
});
test('startup rejects relative, filesystem-wide and unsafe shared-writable roots', async t => {
  const f = await fixture(t);
  for (const root of ['relative', process.platform === 'win32' ? 'C:\\' : '/', f.outside]) await assert.rejects(createFileReadPolicy([root]), failure('FILE_ROOT_INVALID', 2));
  if (process.platform !== 'win32') { await chmod(f.root, 0o777); await assert.rejects(createFileReadPolicy([f.root]), failure('FILE_ROOT_INVALID', 2)); }
});
test('file authorization observes cancellation without returning material bytes', async t => {
  const f = await fixture(t), policy = await createFileReadPolicy([f.root]); const abort = new AbortController(); abort.abort();
  await assert.rejects(snapshotOaMaterials([f.file], { fileReadPolicy: policy, signal: abort.signal }), failure('CANCELLED', 130));
});

test('startup snapshots the granted root list before asynchronous filesystem checks', async t => {
  const f = await fixture(t), roots = [f.root];
  const starting = createFileReadPolicy(roots); roots.push(f.home);
  const policy = await starting;
  await assert.rejects(policy.authorizeRead(f.outside), failure('FILE_READ_NOT_ALLOWED', 4));
});
