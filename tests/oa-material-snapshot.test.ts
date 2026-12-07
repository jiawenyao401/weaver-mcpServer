import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, open, rename, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OaAttachmentUploader, snapshotOaAttachments, snapshotOaMaterials } from '../src/providers/oa/attachments.js';
import { CliError } from '../src/runtime/errors.js';
import { OaBudget } from '../src/providers/oa/session.js';

const PDF = Buffer.from('%PDF-1.7\nsynthetic material\n%%EOF');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==', 'base64');
const CANARY = 'private-material-snapshot-canary';
const MiB = 1024 * 1024;

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'huaqing-material-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function failure(code: string, exitCode = 2) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.equal(error.retryable, false);
    assert.equal((error.message + JSON.stringify(error)).includes(CANARY), false);
    return true;
  };
}
async function prototype(parent: string): Promise<FileHandle> {
  const handle = await open(join(parent, 'probe'), 'wx');
  try { return Object.getPrototypeOf(handle) as FileHandle; } finally { await handle.close(); }
}

test('local material snapshots bind PDF, PNG and both JPEG extensions to their original bytes', async (t) => {
  const parent = await directory(t);
  const inputs = [
    { name: '申请.pdf', bytes: PDF, mediaType: 'application/pdf' },
    { name: '票据.PNG', bytes: PNG, mediaType: 'image/png' },
    { name: '票据.jpg', bytes: JPEG, mediaType: 'image/jpeg' },
    { name: '另一票据.JPEG', bytes: JPEG, mediaType: 'image/jpeg' },
  ];
  for (const input of inputs) await writeFile(join(parent, input.name), input.bytes);
  const result = await snapshotOaMaterials(inputs.map(input => join(parent, input.name)));
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, inputs.map(input => ({ path: join(parent, input.name), name: input.name,
    byteLength: input.bytes.length, sha256: createHash('sha256').update(input.bytes).digest('hex'), mediaType: input.mediaType })));
  for (const snapshot of result) assert.ok(Object.isFrozen(snapshot));
  assert.deepEqual(await snapshotOaMaterials([]), []);
});

test('image intake cannot acquire a PDF upload proof or widen the existing attachment interface', async (t) => {
  const parent = await directory(t);
  const image = join(parent, 'image.png');
  const pdf = join(parent, 'document.pdf');
  await writeFile(image, PNG); await writeFile(pdf, PDF);
  await assert.rejects(snapshotOaAttachments([image]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  await assert.rejects(snapshotOaAttachments([join(parent, 'not-opened.jpg')]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  const snapshots = await snapshotOaMaterials([image, pdf]);
  const budget = new OaBudget(1000); t.after(() => budget.dispose());
  let actors = 0, requests = 0;
  const writer = new OaAttachmentUploader({ budget, tenantKey: 'SYNTHETIC_TENANT',
    operator: { operatorId: '17', verifiedAt: 1, expiresAt: 2,
      query: (fields = {}) => { actors++; return { ...fields, userid: '17' }; },
      json: () => { throw new Error('No JSON write.'); } },
    request: async request => {
      requests++;
      assert.equal(request.multipart?.file.type, 'application/pdf');
      assert.deepEqual(Buffer.from(await request.multipart!.file.arrayBuffer()), PDF);
      return { errcode: 0, data: { fileid: 'existing-pdf-upload-proof' } };
    } });
  await assert.rejects(writer.upload(snapshots[0]!), failure('OA_ATTACHMENT_SNAPSHOT_INVALID'));
  const forged = { ...snapshots[0]!, mediaType: 'application/pdf', name: 'forged.pdf' };
  await assert.rejects(writer.upload(forged), failure('OA_ATTACHMENT_SNAPSHOT_INVALID'));
  assert.equal(actors, 0); assert.equal(requests, 0);
  await writeFile(pdf, '%PDF-1.7\nchanged after intake');
  assert.equal((await writer.upload(snapshots[1]!)).fileId, 'existing-pdf-upload-proof');
  assert.equal(requests, 1);
});

test('local intake rejects unsupported or disguised formats rather than trusting a filename', async (t) => {
  const parent = await directory(t);
  const invalid = [
    { name: 'pdf.png', bytes: PDF }, { name: 'png.pdf', bytes: PNG },
    { name: 'png.jpg', bytes: PNG }, { name: 'jpg.png', bytes: JPEG },
    { name: 'missing-end.jpeg', bytes: JPEG.subarray(0, -2) },
    { name: 'missing-start.jpg', bytes: JPEG.subarray(1) },
    { name: 'short.png', bytes: PNG.subarray(0, 7) }, { name: 'empty.jpg', bytes: Buffer.alloc(0) },
    { name: 'unsupported.gif', bytes: PNG },
  ];
  for (const input of invalid) {
    const path = join(parent, input.name); await writeFile(path, input.bytes);
    await assert.rejects(snapshotOaMaterials([path]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  }
});

test('material intake validates path/count and rejects symlinks and non-files before reading bytes', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'original.png'); await writeFile(path, PNG);
  await symlink(path, join(parent, 'symlink.png')); await mkdir(join(parent, 'directory.jpg'));
  await assert.rejects(snapshotOaMaterials(['relative.png']), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaMaterials(Array<string>(1)), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaMaterials(Array<string>(11).fill(path)), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaMaterials([join(parent, 'bad\nname.jpg')]), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaMaterials([join(parent, 'symlink.png')]), failure('OA_ATTACHMENT_NOT_FILE'));
  await assert.rejects(snapshotOaMaterials([join(parent, 'directory.jpg')]), failure('OA_ATTACHMENT_NOT_FILE'));
  await assert.rejects(snapshotOaMaterials([join(parent, CANARY + '.png')]), failure('OA_ATTACHMENT_UNREADABLE'));
});

test('image material intake retains the existing per-file and aggregate byte bounds', async (t) => {
  const parent = await directory(t);
  const large = join(parent, 'large.png'), small = join(parent, 'small.jpg');
  const bytes = Buffer.alloc(16 * MiB); PNG.copy(bytes);
  await writeFile(large, bytes); await writeFile(small, JPEG);
  assert.equal((await snapshotOaMaterials([large]))[0]!.byteLength, 16 * MiB);
  await assert.rejects(snapshotOaMaterials([large, large, small]), failure('OA_ATTACHMENT_TOO_LARGE'));
  await writeFile(large, Buffer.concat([bytes, Buffer.from([0])]));
  await assert.rejects(snapshotOaMaterials([large]), failure('OA_ATTACHMENT_TOO_LARGE'));
});

test('an image changed or replaced during reading never yields a mixed or stale digest', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'changing.png'); await writeFile(path, PNG);
  const handle = await prototype(parent), original = handle.read;
  let mutation: 'append' | 'replace' = 'append', changed = false;
  t.mock.method(handle, 'read', (async function (this: FileHandle, ...args: unknown[]) {
    const result = await Reflect.apply(original, this, args);
    if (!changed) {
      changed = true;
      if (mutation === 'append') await writeFile(path, Buffer.concat([PNG, Buffer.from([1])]));
      else { await rename(path, join(parent, 'old.png')); await writeFile(path, PNG); }
    }
    return result;
  }) as FileHandle['read']);
  await assert.rejects(snapshotOaMaterials([path]), failure('OA_ATTACHMENT_CHANGED', 6));
  mutation = 'replace'; changed = false; await writeFile(path, PNG);
  await assert.rejects(snapshotOaMaterials([path]), failure('OA_ATTACHMENT_CHANGED', 6));
});

test('local image intake preserves cancellation before I/O and after a pending read', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'cancel.jpg'); await writeFile(path, JPEG);
  const early = new AbortController(); early.abort(new Error(CANARY));
  await assert.rejects(snapshotOaMaterials([path], { signal: early.signal }), failure('CANCELLED', 130));
  const controller = new AbortController(), handle = await prototype(parent), original = handle.read;
  t.mock.method(handle, 'read', (async function (this: FileHandle, ...args: unknown[]) {
    const result = await Reflect.apply(original, this, args); controller.abort(new Error(CANARY)); return result;
  }) as FileHandle['read']);
  await assert.rejects(snapshotOaMaterials([path], { signal: controller.signal }), failure('CANCELLED', 130));
});
