import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { CliError } from '../../runtime/errors.js';
import type { FileReadPolicy } from '../../runtime/file-read-policy.js';
import { hasOfdPackageSignature, hasWordBinarySignature, hasWordPackageSignature, oaDocumentExtension, oaDocumentMediaTypes, oaInvoiceExtension, oaInvoiceMediaTypes } from './attachment-format.js';
import type { VerifiedOaOperator } from './identity.js';
import type { OaBudget, OaClient } from './session.js';
import { isOaAttachmentName, isOaTenantKey, MAX_OA_ATTACHMENT_BYTES } from './transport.js';

export interface OaAttachmentSnapshot {
  readonly path: string;
  readonly name: string;
  readonly byteLength: number;
  /** Standard SHA-256 of the original bytes; execution input also binds path and name. */
  readonly sha256: string;
}

const documents = Object.values(oaDocumentMediaTypes);
export const OA_INSPECT_MEDIA_TYPES = [...documents, oaInvoiceMediaTypes.ofd, 'image/png', 'image/jpeg'] as const;
export type OaMaterialMediaType = typeof OA_INSPECT_MEDIA_TYPES[number];
export interface OaMaterialSnapshot extends OaAttachmentSnapshot { readonly mediaType: OaMaterialMediaType }

export interface OaAttachmentReceipt { fileId: string; name: string | null; extName: string | null }

const snapshots = new WeakMap<OaAttachmentSnapshot, Blob>();
export const MAX_OA_MATERIAL_FILES = 10;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const formats = { invoice: Object.values(oaInvoiceMediaTypes), document: documents, inspect: OA_INSPECT_MEDIA_TYPES } as const;
type Intake = keyof typeof formats;
const formatLabels = { invoice: 'PDF or OFD invoices', document: 'PDF, DOC or DOCX attachments',
  inspect: 'PDF, OFD, DOC, DOCX, PNG or JPEG materials' } as const;

function invalid(intake: Intake = 'document'): never {
  throw new CliError('OA_ATTACHMENT_INPUT_INVALID', `Provide at most ten ${formatLabels[intake]} with absolute paths and supported filenames.`, { exitCode: 2 });
}
function changed(): never {
  throw new CliError('OA_ATTACHMENT_CHANGED', 'An attachment changed while its snapshot was being read.', { exitCode: 6,
    hint: 'Keep the source files stable and prepare the operation again.' });
}
function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError('CANCELLED', 'Attachment processing was cancelled.', { exitCode: 130 });
}
function same(first: BigIntStats, second: BigIntStats): boolean {
  return second.isFile() && first.dev === second.dev && first.ino === second.ino && first.size === second.size &&
    first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function format(name: string): OaMaterialMediaType | undefined {
  const document = oaDocumentExtension(name);
  if (document) return oaDocumentMediaTypes[document];
  if (oaInvoiceExtension(name) === 'ofd') return oaInvoiceMediaTypes.ofd;
  if (/\.png$/iu.test(name)) return 'image/png';
  if (/\.jpe?g$/iu.test(name)) return 'image/jpeg';
  return undefined;
}
function formatInvalid(): never {
  throw new CliError('OA_ATTACHMENT_FORMAT_INVALID', 'The attachment signature does not match the filename extension.', { exitCode: 2 });
}
function signatureMatches(bytes: Buffer, mediaType: OaMaterialMediaType): boolean {
  if (mediaType === 'application/pdf') return bytes.subarray(0, 5).equals(Buffer.from('%PDF-', 'ascii'));
  if (mediaType === oaInvoiceMediaTypes.ofd) return hasOfdPackageSignature(bytes);
  if (mediaType === oaDocumentMediaTypes.doc) return hasWordBinarySignature(bytes);
  if (mediaType === oaDocumentMediaTypes.docx) return hasWordPackageSignature(bytes);
  if (mediaType === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return bytes.length >= 5 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
    bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
}

async function snapshot(path: string, remaining: number, mediaType: OaMaterialMediaType, signal?: AbortSignal,
  fileReadPolicy?: FileReadPolicy): Promise<OaMaterialSnapshot> {
  const name = basename(path);
  check(signal);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const grant = await fileReadPolicy?.authorizeRead(path, signal);
    const readPath = grant?.path ?? path;
    const initial = await lstat(path, { bigint: true });
    check(signal);
    if (!initial.isFile()) throw new CliError('OA_ATTACHMENT_NOT_FILE', 'Attachments must be regular files, without a symbolic-link final component.', { exitCode: 2 });
    if (initial.size > BigInt(MAX_OA_ATTACHMENT_BYTES) || initial.size > BigInt(remaining)) {
      throw new CliError('OA_ATTACHMENT_TOO_LARGE', 'Attachments exceed the 16 MiB per-file or 32 MiB total limit.', { exitCode: 2 });
    }
    if (initial.size === 0n) formatInvalid();
    await grant?.verify(signal);
    handle = await open(readPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    check(signal);
    const opened = await handle.stat({ bigint: true });
    check(signal);
    if (!same(initial, opened)) changed();
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      check(signal);
      const { bytesRead } = await handle.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      check(signal);
      if (bytesRead === 0) changed();
      offset += bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
    check(signal);
    const final = await handle.stat({ bigint: true });
    check(signal);
    const currentPath = await lstat(path, { bigint: true });
    check(signal);
    if (extra.bytesRead !== 0 || !same(opened, final) || !same(opened, currentPath)) changed();
    if (grant) {
      if (!same(opened, await lstat(readPath, { bigint: true }))) changed();
      await grant.verify(signal);
    }
    if (!signatureMatches(bytes, mediaType)) formatInvalid();
    const result = Object.freeze({ path, name, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mediaType });
    if (documents.some(type => type === mediaType) || mediaType === oaInvoiceMediaTypes.ofd) {
      snapshots.set(result, new Blob([bytes], { type: mediaType }));
    }
    check(signal);
    return result;
  } catch (failure) {
    check(signal);
    if (failure instanceof CliError) throw failure;
    if (typeof failure === 'object' && failure !== null && 'code' in failure &&
        (failure.code === 'ELOOP' || (handle !== undefined && failure.code === 'ENOENT'))) changed();
    throw new CliError('OA_ATTACHMENT_UNREADABLE', 'An attachment could not be read.', { exitCode: 2,
      hint: 'Check the absolute file path, permissions and availability.' });
  } finally { await handle?.close().catch(() => {}); }
}

function checkedSourcePaths(paths: readonly string[], intake: Intake): string[] {
  if (!Array.isArray(paths)) invalid(intake);
  const sources = [...paths];
  if (sources.length > MAX_OA_MATERIAL_FILES || sources.some(path => typeof path !== 'string' || !isAbsolute(path) || !isOaAttachmentName(basename(path)))) invalid(intake);
  if (sources.some(path => {
    const mediaType = format(basename(path));
    return !formats[intake].some(allowed => allowed === mediaType);
  })) {
    throw new CliError('OA_ATTACHMENT_FORMAT_INVALID', `The supported formats are ${formatLabels[intake]}.`, { exitCode: 2 });
  }
  return sources;
}

export function validateOaAttachmentPaths(paths: readonly string[]): void {
  checkedSourcePaths(paths, 'invoice');
}

export function validateOaDocumentPaths(paths: readonly string[]): void {
  checkedSourcePaths(paths, 'document');
}

type SnapshotOptions = { signal?: AbortSignal; fileReadPolicy?: FileReadPolicy | undefined };
async function snapshotSet(paths: readonly string[], options: SnapshotOptions, intake: Intake): Promise<readonly OaMaterialSnapshot[]> {
  check(options.signal);
  const sources = checkedSourcePaths(paths, intake);
  const results: OaMaterialSnapshot[] = [];
  let total = 0;
  for (const path of sources) {
    const current = await snapshot(path, MAX_TOTAL_BYTES - total, format(basename(path))!, options.signal, options.fileReadPolicy);
    total += current.byteLength;
    results.push(current);
  }
  check(options.signal);
  return Object.freeze(results);
}

/** Read invoice originals for the dedicated invoice upload. */
export function snapshotOaAttachments(paths: readonly string[], options: SnapshotOptions = {}): Promise<readonly OaAttachmentSnapshot[]> {
  return snapshotSet(paths, options, 'invoice');
}

/** Each successful document set owns immutable in-memory bytes. Upload uses those bytes. */
export function snapshotOaDocuments(paths: readonly string[], options: SnapshotOptions = {}): Promise<readonly OaAttachmentSnapshot[]> {
  return snapshotSet(paths, options, 'document');
}

/** Binds stable original bytes for local intake. Signatures do not prove decoding, page count or authenticity. */
export function snapshotOaMaterials(paths: readonly string[], options: SnapshotOptions = {}): Promise<readonly OaMaterialSnapshot[]> {
  return snapshotSet(paths, options, 'inspect');
}

/** Internal byte access for the source-confirmed invoice uploader; fabricated snapshots have no bytes. */
export function oaInvoiceSnapshotBlob(snapshot: OaAttachmentSnapshot): Blob {
  const file = snapshots.get(snapshot);
  if (!file || !formats.invoice.some(type => type === file.type)) {
    throw new CliError('OA_ATTACHMENT_SNAPSHOT_INVALID', 'Upload requires a prepared PDF or OFD invoice.', { exitCode: 2 });
  }
  return file;
}

function invalidReceipt(): never {
  throw new CliError('OA_ATTACHMENT_RESPONSE_INVALID', 'OA returned an unsupported or incomplete attachment receipt.', { exitCode: 6 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function receipt(response: Record<string, unknown>, uploadedName: string): OaAttachmentReceipt {
  const data = response.data;
  // Every acknowledged ID must also fit the execution tracker and its recovery envelope.
  if (!object(data) || typeof data.fileid !== 'string' || !/^[A-Za-z0-9._:-]{1,256}(?![\s\S])/u.test(data.fileid)) invalidReceipt();
  const name = data.name === undefined || data.name === null ? null : data.name;
  if (name !== null && !isOaAttachmentName(name)) invalidReceipt();
  let extName: string | null = null;
  if (data.extName !== undefined && data.extName !== null) {
    if (typeof data.extName !== 'string') invalidReceipt();
    extName = data.extName.replace(/^\./u, '').toLowerCase();
    if (extName !== oaDocumentExtension(uploadedName)) invalidReceipt();
  }
  return { fileId: data.fileid, name, extName };
}

/** One remote write only. Its caller must record dispatch and uncertainty before sending. */
export class OaAttachmentUploader {
  constructor(private readonly options: { request: OaClient['request']; operator: VerifiedOaOperator; budget: OaBudget; tenantKey: string }) {
    if (!isOaTenantKey(options.tenantKey)) invalid();
  }

  #actor(): string {
    this.options.budget.check();
    const userid = this.options.operator.query().userid;
    if (typeof userid !== 'string' || userid !== this.options.operator.operatorId) invalid();
    return userid;
  }

  async upload(snapshot: OaAttachmentSnapshot): Promise<OaAttachmentReceipt> {
    const file = snapshots.get(snapshot);
    if (!file || !documents.some(type => type === file.type)) {
      throw new CliError('OA_ATTACHMENT_SNAPSHOT_INVALID', 'Upload requires a prepared document attachment.', { exitCode: 2 });
    }
    const userid = this.#actor();
    let response: Record<string, unknown>;
    try {
      response = await this.options.request({ method: 'POST', path: '/api/file/v2/common/upload', multipart: {
        kind: 'oa-document', tenantKey: this.options.tenantKey, name: snapshot.name, userid, file,
      } }, { signal: this.options.budget.signal, rejectUnsafeIntegers: true });
    } catch (failure) {
      if (failure instanceof CliError && failure.code === 'CANCELLED') this.options.budget.check();
      throw failure;
    }
    // Let the execution tracker persist an acknowledged ID before handling late cancellation.
    return receipt(response, snapshot.name);
  }
}
