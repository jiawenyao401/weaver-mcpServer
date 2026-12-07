import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, open, readFile, rename, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { oaInvoiceSnapshotBlob, snapshotOaAttachments, snapshotOaDocuments, OaAttachmentUploader, type OaAttachmentSnapshot } from '../src/providers/oa/attachments.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaBudget, type OaClient } from '../src/providers/oa/session.js';
import { OaTransport } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';
import { inspectOaFiles } from '../src/providers/oa/file-inspect.js';
import { syntheticDocSignature, syntheticDocx } from './fixtures/oa/word.js';
import { storedXmlPackage, syntheticOfd } from './fixtures/oa/zip.js';

const PDF = Buffer.from('%PDF-1.7\nsynthetic attachment\n%%EOF');
const CANARY = 'private-attachment-error-canary';
const operatorId = '9007199254740993123';
const MiB = 1024 * 1024;

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'huaqing-attachment-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function failure(code: string, exitCode = 2) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message + JSON.stringify(error), new RegExp(CANARY, 'u'));
    return true;
  };
}

async function prototype(parent: string): Promise<FileHandle> {
  const handle = await open(join(parent, 'probe'), 'wx');
  try { return Object.getPrototypeOf(handle) as FileHandle; } finally { await handle.close(); }
}

function uploader(t: TestContext, respond: (request: Request) => Response | Promise<Response>, options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  const budget = new OaBudget(options.timeoutMs ?? 3000, options.signal);
  t.after(() => budget.dispose());
  let active = true;
  let calls = 0;
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 1, expiresAt: 2,
    query: (fields = {}) => {
      if (!active) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'Synthetic stale proof.', { exitCode: 6 });
      return { ...fields, userid: operatorId };
    }, json: () => { throw new Error('Multipart cannot use a JSON operator.'); } };
  const transport = new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test', fetch: async (input, init) => {
    calls++;
    return respond(new Request(input, init));
  } });
  const request: OaClient['request'] = (request, options) => transport.request(request, async () => 'SYNTHETIC_ACCESS', options);
  return { writer: new OaAttachmentUploader({ request, operator, budget, tenantKey: 'SYNTHETIC_TENANT' }),
    budget, operator, request, calls: () => calls, invalidate: () => { active = false; } };
}

test('PDF snapshot binds original name, absolute path and byte digest; upload never rereads a replaced file', async (t) => {
  const parent = await directory(t);
  const path = join(parent, '武 文斌申请单.pdf');
  await writeFile(path, PDF);
  const snapshots = await snapshotOaAttachments([path]);
  const snapshot = snapshots[0]!;
  assert.deepEqual(snapshot, { path, name: '武 文斌申请单.pdf', byteLength: PDF.length,
    sha256: createHash('sha256').update(PDF).digest('hex'), mediaType: 'application/pdf' });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshots));
  await writeFile(path, '%PDF-1.7\ncaller changed source after preparation');
  const fixture = uploader(t, async request => {
    assert.equal(new URL(request.url).pathname, '/papi/openapi/api/file/v2/common/upload');
    const form = await request.formData();
    assert.equal(form.get('userid'), operatorId);
    assert.equal(form.get('name'), snapshot.name);
    assert.equal(form.get('module'), 'document');
    const file = form.get('file');
    assert.ok(file instanceof File);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), PDF);
    return new Response(JSON.stringify({ message: { errcode: '0' }, data: {
      fileid: 'file-1', name: '服务端名字.pdf', extName: '.PDF', private: CANARY,
    } }));
  });
  assert.deepEqual(await fixture.writer.upload(snapshot), { fileId: 'file-1', name: '服务端名字.pdf', extName: 'pdf' });
  assert.equal(fixture.calls(), 1);
});

test('ordinary file inspection recognizes a real WordprocessingML package', async (t) => {
  const parent = await directory(t);
  const bytes = syntheticDocx();
  const path = join(parent, '出差材料.DOCX');
  await writeFile(path, bytes);
  const { signal } = new AbortController();
  assert.deepEqual(await inspectOaFiles([path], { signal }), { files: [{ index: 0, byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }] });
});

test('invoice intake recognizes original OFD bytes without enabling ordinary OFD attachments', async t => {
  const path = join(await directory(t), '原件.OFD');
  const bytes = syntheticOfd();
  await writeFile(path, bytes);
  const expected = { index: 0, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mediaType: 'application/ofd' };
  assert.deepEqual(await inspectOaFiles([path], { signal: new AbortController().signal }), { files: [expected] });
  const [original] = await snapshotOaAttachments([path]);
  assert.equal(original?.sha256, expected.sha256);
  await assert.rejects(snapshotOaDocuments([path]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  const fixture = uploader(t, () => assert.fail('OFD must not reach the ordinary document upload'));
  await assert.rejects(fixture.writer.upload(original!), failure('OA_ATTACHMENT_SNAPSHOT_INVALID'));
  for (const disguised of [syntheticDocx(), storedXmlPackage({ 'nested/OFD.xml': '<OFD/>' }), bytes.subarray(0, -12)]) {
    await writeFile(path, disguised);
    await assert.rejects(snapshotOaAttachments([path]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  }
});

test('ordinary attachments upload DOCX and DOC snapshots with original bytes and MIME types', async (t) => {
  const parent = await directory(t);
  for (const [extension, mediaType, source] of [
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', syntheticDocx()],
    ['doc', 'application/msword', syntheticDocSignature()],
  ] as const) {
    const path = join(parent, `差旅资料.${extension.toUpperCase()}`);
    await writeFile(path, source);
    const [snapshot] = await snapshotOaDocuments([path]);
    await assert.rejects(snapshotOaAttachments([path]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
    assert.throws(() => oaInvoiceSnapshotBlob(snapshot!), failure('OA_ATTACHMENT_SNAPSHOT_INVALID'));
    await writeFile(path, 'changed after snapshot');
    const fixture = uploader(t, async request => {
      const form = await request.formData();
      assert.equal(form.get('name'), snapshot!.name);
      const file = form.get('file');
      assert.ok(file instanceof File);
      assert.equal(file.name, snapshot!.name);
      assert.equal(file.type, mediaType);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), source);
      return Response.json({ message: { errcode: '0' }, data: { fileid: 'word-file', extName: `.${extension.toUpperCase()}` } });
    });
    assert.deepEqual(await fixture.writer.upload(snapshot!), { fileId: 'word-file', name: null, extName: extension });
    const wrongReceipt = uploader(t, () => Response.json({ errcode: '0', data: { fileid: 'word-file', extName: 'pdf' } }));
    await assert.rejects(wrongReceipt.writer.upload(snapshot!), failure('OA_ATTACHMENT_RESPONSE_INVALID', 6));
    assert.equal(wrongReceipt.calls(), 1);
  }
});

test('non-Word archives, malformed Word containers and images cannot be uploaded as Word documents', async (t) => {
  const parent = await directory(t);
  const otherPackage = syntheticDocx();
  for (let offset = otherPackage.indexOf('word/document.xml'); offset !== -1; offset = otherPackage.indexOf('word/document.xml')) {
    otherPackage[offset] = 0x78;
  }
  const otherCompound = syntheticDocSignature();
  otherCompound.write('WorkDocument', 640, 'utf16le');
  for (const [name, bytes] of [
    ['compressed.docx', otherPackage], ['truncated.docx', syntheticDocx().subarray(0, -10)],
    ['spreadsheet.doc', otherCompound], ['not-word.docx', PDF], ['image.png', Buffer.from('89504e470d0a1a0a', 'hex')],
  ] as const) {
    const path = join(parent, name);
    await writeFile(path, bytes);
    await assert.rejects(snapshotOaDocuments([path]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  }
});

test('snapshot rejects relative paths, symlinks, non-files, invalid names and non-PDF content safely', async (t) => {
  const parent = await directory(t);
  const pdf = join(parent, 'original.pdf');
  await writeFile(pdf, PDF);
  await symlink(pdf, join(parent, 'symlink.pdf'));
  await mkdir(join(parent, 'directory.pdf'));
  for (const [name, content] of [['not-pdf.pdf', 'not a PDF'], ['empty.pdf', ''], ['document.txt', PDF], ['bad\nname.pdf', PDF]] as const) {
    await writeFile(join(parent, name), content);
  }
  await assert.rejects(snapshotOaAttachments(['relative.pdf']), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaAttachments(Array<string>(1)), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaAttachments([join(parent, 'symlink.pdf')]), failure('OA_ATTACHMENT_NOT_FILE'));
  await assert.rejects(snapshotOaAttachments([join(parent, 'directory.pdf')]), failure('OA_ATTACHMENT_NOT_FILE'));
  for (const name of ['not-pdf.pdf', 'empty.pdf', 'document.txt']) {
    await assert.rejects(snapshotOaAttachments([join(parent, name)]), failure('OA_ATTACHMENT_FORMAT_INVALID'));
  }
  await assert.rejects(snapshotOaAttachments([join(parent, 'bad\nname.pdf')]), failure('OA_ATTACHMENT_INPUT_INVALID'));
  await assert.rejects(snapshotOaAttachments([join(parent, CANARY + '.pdf')]), failure('OA_ATTACHMENT_UNREADABLE'));
  assert.deepEqual(await snapshotOaAttachments([]), []);
});

test('attachment counts and per-file/aggregate byte limits are bounded before producing any snapshot set', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'large.pdf');
  const bytes = Buffer.alloc(16 * MiB, 32); PDF.copy(bytes);
  await writeFile(path, bytes);
  assert.equal((await snapshotOaAttachments([path]))[0]!.byteLength, 16 * MiB);
  await assert.rejects(snapshotOaAttachments(Array.from({ length: 11 }, () => join(parent, 'missing.pdf'))), failure('OA_ATTACHMENT_INPUT_INVALID'));
  const small = join(parent, 'small.pdf');
  await writeFile(small, PDF);
  assert.equal((await snapshotOaAttachments(Array.from({ length: 10 }, () => small))).length, 10);
  await assert.rejects(snapshotOaAttachments([path, path, small]), failure('OA_ATTACHMENT_TOO_LARGE'));
  await writeFile(path, Buffer.concat([bytes, Buffer.from('x')]));
  await assert.rejects(snapshotOaAttachments([path]), failure('OA_ATTACHMENT_TOO_LARGE'));
});

test('source mutation while reading is rejected instead of hashing mixed bytes', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'changing.pdf');
  await writeFile(path, PDF);
  const handle = await prototype(parent);
  const original = handle.read;
  let changed = false;
  t.mock.method(handle, 'read', (async function (this: FileHandle, ...args: unknown[]) {
    const result = await Reflect.apply(original, this, args);
    if (!changed) { changed = true; await writeFile(path, Buffer.concat([PDF, Buffer.from('changed')])); }
    return result;
  }) as FileHandle['read']);
  await assert.rejects(snapshotOaAttachments([path]), failure('OA_ATTACHMENT_CHANGED', 6));
});

test('a source path replaced with another file during reading is rejected', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'replaced.pdf');
  await writeFile(path, PDF);
  const handle = await prototype(parent);
  const original = handle.read;
  let changed = false;
  t.mock.method(handle, 'read', (async function (this: FileHandle, ...args: unknown[]) {
    const result = await Reflect.apply(original, this, args);
    if (!changed) { changed = true; await rename(path, join(parent, 'old.pdf')); await writeFile(path, PDF); }
    return result;
  }) as FileHandle['read']);
  await assert.rejects(snapshotOaAttachments([path]), failure('OA_ATTACHMENT_CHANGED', 6));
});

test('snapshot cancellation rejects before reading or immediately after a pending read settles', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'cancel.pdf');
  await writeFile(path, PDF);
  const early = new AbortController(); early.abort(new Error(CANARY));
  await assert.rejects(snapshotOaAttachments([path], { signal: early.signal }), failure('CANCELLED', 130));
  const controller = new AbortController();
  const handle = await prototype(parent);
  const original = handle.read;
  t.mock.method(handle, 'read', (async function (this: FileHandle, ...args: unknown[]) {
    const result = await Reflect.apply(original, this, args); controller.abort(new Error(CANARY)); return result;
  }) as FileHandle['read']);
  await assert.rejects(snapshotOaAttachments([path], { signal: controller.signal }), failure('CANCELLED', 130));
});

test('FIFO paths are rejected without waiting for a writer', { skip: process.platform === 'win32' }, async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'pipe.pdf');
  assert.equal(spawnSync('mkfifo', [path]).status, 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await assert.rejects(Promise.race([snapshotOaAttachments([path]), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('FIFO snapshot blocked.')), 1000);
    })]), failure('OA_ATTACHMENT_NOT_FILE'));
  } finally { clearTimeout(timer); }
});

test('upload rejects forged snapshots and stale actor proofs before dispatch; optional response metadata stays null', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'valid.pdf');
  await writeFile(path, PDF);
  const snapshot = (await snapshotOaAttachments([path]))[0]!;
  const fixture = uploader(t, () => new Response('{"errcode":0,"data":{"fileid":"opaque-id_1:part.2"}}'));
  await assert.rejects(fixture.writer.upload({ ...snapshot } as OaAttachmentSnapshot), failure('OA_ATTACHMENT_SNAPSHOT_INVALID'));
  assert.equal(fixture.calls(), 0);
  assert.deepEqual(await fixture.writer.upload(snapshot), { fileId: 'opaque-id_1:part.2', name: null, extName: null });
  fixture.invalidate();
  await assert.rejects(fixture.writer.upload(snapshot), failure('OA_OPERATOR_VERIFICATION_STALE', 6));
  assert.equal(fixture.calls(), 1);
});

test('malformed upload receipts and upstream failures are never retried or retained as raw errors', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'valid.pdf'); await writeFile(path, PDF);
  const snapshot = (await snapshotOaAttachments([path]))[0]!;
  for (const data of [null, [], {}, { id: 'unconfirmed-alias' }, { fileid: '' }, { fileid: ' whitespace ' },
    { fileid: 17 }, { fileid: true }, { fileid: 'x'.repeat(257) }, { fileid: 'opaque/+id-1' }, { fileid: '附件-1' },
    { fileid: 'file-1\n' }, { fileid: 'ok', name: '../a.pdf' },
    { fileid: 'ok', name: 17 }, { fileid: 'ok', extName: 'exe' }, { fileid: 'ok', extName: 17 }]) {
    const fixture = uploader(t, () => new Response(JSON.stringify({ errcode: 0, data, private: CANARY })));
    await assert.rejects(fixture.writer.upload(snapshot), failure('OA_ATTACHMENT_RESPONSE_INVALID', 6));
    assert.equal(fixture.calls(), 1);
  }
  const transient = uploader(t, () => new Response(CANARY, { status: 503 }));
  await assert.rejects(transient.writer.upload(snapshot), failure('OA_HTTP_ERROR', 5));
  assert.equal(transient.calls(), 1);
  assert.deepEqual(await readFile(path), PDF);
});

test('a 256-byte supported ASCII file ID is returned intact for execution persistence', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'valid.pdf'); await writeFile(path, PDF);
  const snapshot = (await snapshotOaAttachments([path]))[0]!;
  const fileId = 'file-1_2.3:4'.padEnd(256, 'x');
  const fixture = uploader(t, () => new Response(JSON.stringify({ errcode: 0, data: { fileid: fileId } })));
  assert.deepEqual(await fixture.writer.upload(snapshot), { fileId, name: null, extName: null });
  assert.equal(fixture.calls(), 1);
});

test('an acknowledged upload receipt survives late cancellation or actor invalidation and blocks the next write', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'valid.pdf'); await writeFile(path, PDF);
  const snapshot = (await snapshotOaAttachments([path]))[0]!;
  for (const kind of ['cancel', 'stale'] as const) {
    const controller = new AbortController();
    const fixture = uploader(t, () => { throw new Error('The request seam already supplied its decoded receipt.'); }, { signal: controller.signal });
    let calls = 0;
    const writer = new OaAttachmentUploader({ budget: fixture.budget, operator: fixture.operator, tenantKey: 'SYNTHETIC_TENANT',
      request: async () => {
        calls++;
        if (kind === 'cancel') controller.abort(new Error(CANARY)); else fixture.invalidate();
        return { errcode: 0, data: { fileid: 'acknowledged-file-1' } };
      } });
    assert.deepEqual(await writer.upload(snapshot), { fileId: 'acknowledged-file-1', name: null, extName: null });
    await assert.rejects(writer.upload(snapshot), failure(kind === 'cancel' ? 'CANCELLED' : 'OA_OPERATOR_VERIFICATION_STALE', kind === 'cancel' ? 130 : 6));
    assert.equal(calls, 1);
  }
});

test('upload obeys shared cancellation/deadline and preserves typed uncertain session errors', async (t) => {
  const parent = await directory(t);
  const path = join(parent, 'valid.pdf'); await writeFile(path, PDF);
  const snapshot = (await snapshotOaAttachments([path]))[0]!;
  const early = new AbortController(); early.abort();
  const cancelled = uploader(t, () => { throw new Error('No upload is permitted.'); }, { signal: early.signal });
  await assert.rejects(cancelled.writer.upload(snapshot), failure('CANCELLED', 130));
  assert.equal(cancelled.calls(), 0);
  cancelled.budget.dispose();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started: () => void = () => {};
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const timeout = uploader(t, () => { started(); return new Promise<Response>(() => {}); }, { timeoutMs: 50 });
  const pending = timeout.writer.upload(snapshot); await dispatched; t.mock.timers.tick(50);
  await assert.rejects(pending, failure('OA_TIMEOUT', 5));
  assert.equal(timeout.calls(), 1);
  const uncertain = new CliError('AUTH_SESSION_UNCERTAIN', 'Synthetic uncertain session.', { exitCode: 11 });
  const fixture = uploader(t, () => new Response('{}'));
  const writer = new OaAttachmentUploader({ budget: fixture.budget, operator: fixture.operator, tenantKey: 'SYNTHETIC_TENANT',
    request: async () => { throw uncertain; } });
  await assert.rejects(writer.upload(snapshot), error => error === uncertain);
  assert.equal(fixture.calls(), 0);
});
