import { Ajv } from 'ajv';
import { basename, isAbsolute } from 'node:path';
import { exclusiveDownloadTarget, publishDownload } from '../../runtime/download.js';
import { CliError } from '../../runtime/errors.js';
import type { FileWritePolicy } from '../../runtime/file-read-policy.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaInvocationContext } from './session.js';
import { isOaAttachmentName, isOaFileId, isOaFileModule } from './transport.js';

const maxIds = 100;
export const MAX_OA_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const fileId = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
export { fileId as oaFileIdSchema };
const moduleName = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_.-]{0,63}(?![\\s\\S])' };
const contentType = { type: ['string', 'null'], maxLength: 256 };

export const oaFileInfoInputSchema = { type: 'object', additionalProperties: false, required: ['fileIds'], properties: {
  fileIds: { type: 'array', minItems: 1, maxItems: maxIds, uniqueItems: true, items: fileId }, module: moduleName,
} };
export const oaFileInfoOutputSchema = { type: 'object', additionalProperties: false, required: ['items', 'missingFileIds'], properties: {
  items: { type: 'array', maxItems: maxIds, items: { type: 'object', additionalProperties: false,
    required: ['fileId', 'fileName', 'sizeBytes', 'contentType', 'extName', 'module'], properties: {
      fileId, fileName: { type: 'string', minLength: 1, maxLength: 255 }, sizeBytes: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      contentType, extName: { type: ['string', 'null'], maxLength: 64 }, module: { anyOf: [moduleName, { type: 'null' }] },
    } } },
  missingFileIds: { type: 'array', maxItems: maxIds, uniqueItems: true, items: fileId },
} };
export const oaFileDownloadInputSchema = { type: 'object', additionalProperties: false, required: ['fileId', 'targetPath'], properties: {
  fileId, targetPath: { type: 'string', minLength: 1, maxLength: 4096 }, module: moduleName,
  maxBytes: { type: 'integer', minimum: 1, maximum: MAX_OA_DOWNLOAD_BYTES },
} };
export const oaFileDownloadOutputSchema = { type: 'object', additionalProperties: false, required: ['fileId', 'path', 'bytes', 'sha256', 'contentType'], properties: {
  fileId, path: { type: 'string', minLength: 1, maxLength: 8192 }, bytes: { type: 'integer', minimum: 0, maximum: MAX_OA_DOWNLOAD_BYTES },
  sha256: { type: 'string', pattern: '^[a-f0-9]{64}(?![\\s\\S])' }, contentType,
} };

interface InfoInput { fileIds: string[]; module?: string }
interface DownloadInput { fileId: string; targetPath: string; module?: string; maxBytes?: number }
const ajv = new Ajv({ strict: true, ownProperties: true });
const validateInfo = ajv.compile<InfoInput>(oaFileInfoInputSchema);
const validateDownload = ajv.compile<DownloadInput>(oaFileDownloadInputSchema);

function invalidInput(): never {
  throw new CliError('OA_FILE_INPUT_INVALID', 'Use canonical OA file IDs and, for downloads, a new absolute target path.', { exitCode: 2 });
}
function invalidResponse(): never {
  throw new CliError('OA_FILE_RESPONSE_INVALID', 'OA returned unsupported or inconsistent file data.', { exitCode: 6 });
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function count(value: unknown): number {
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)(?![\s\S])/u.test(value)) value = Number(value);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidResponse();
  return value;
}
function metadata(value: unknown, tenantKey: string, requestedModule: string | undefined) {
  if (!object(value)) invalidResponse();
  const id = value.fileId ?? value.fileid, name = value.fileName ?? value.name;
  if (!isOaFileId(id) || !isOaAttachmentName(name) ||
      (value.fileId !== undefined && value.fileid !== undefined && value.fileId !== value.fileid) ||
      (value.fileName !== undefined && value.name !== undefined && value.fileName !== value.name) ||
      (value.tenantKey != null && value.tenantKey !== tenantKey)) invalidResponse();
  const extName = value.extName ?? null, type = value.type ?? null, module = value.module ?? null;
  if (extName !== null && (typeof extName !== 'string' || extName.length > 64 || /[\\/\p{Cc}]/u.test(extName))) invalidResponse();
  if (type !== null && (typeof type !== 'string' || type.length > 256 || /\p{Cc}/u.test(type))) invalidResponse();
  if (module !== null && (!isOaFileModule(module) || (requestedModule !== undefined && module !== requestedModule))) invalidResponse();
  return { fileId: id, fileName: name, sizeBytes: count(value.size), contentType: type, extName, module };
}

/** Check ACLs in the selected OA tenant and report only complete results for the requested IDs. */
export async function runOaFileInfo(raw: unknown, context: OaInvocationContext) {
  if (!validateInfo(raw) || !raw.fileIds.every(isOaFileId)) invalidInput();
  return withOaClient(context, async client => readOaFileInfo(client, await verifyOaOperator(client), raw), { requireOperator: true });
}

export async function readOaFileInfo(client: OaClient, operator: VerifiedOaOperator, { fileIds: ids, module }: InfoInput) {
  const tenantKey = client.profile.connection.tenantKey;
  const rawId = (JSON as JSON & { rawJSON(text: string): object }).rawJSON;
  const requested = new Set(ids), items: ReturnType<typeof metadata>[] = [];
  const fileIdList = ids.map(id => rawId(id));
  let expectedTotal: number | undefined, expectedPageSize: number | undefined;
  for (let pageNo = 1; pageNo <= ids.length; pageNo++) {
    const response = await client.request({ method: 'POST', path: '/api/file/v2/common/file/queryFileInfo',
      json: operator.json({ fileIdList, tenantKey, auth: true, queryAll: false, pageNo, pageSize: ids.length,
        ...(module === undefined ? {} : { module }) }) }, { preserveNumbers: ['fileId', 'fileid', 'size'] });
    operator.query();
    const page = response.data;
    if (!object(page) || !Array.isArray(page.result) || count(page.pageNo) !== pageNo) invalidResponse();
    const total = count(page.totalCount), pageSize = count(page.pageSize);
    const hasNext = page.hasNext === true || page.hasNext === 'true';
    if (total > ids.length || pageSize < 1 || (expectedTotal !== undefined && total !== expectedTotal) ||
        (expectedPageSize !== undefined && pageSize !== expectedPageSize) || page.result.length !== Math.min(pageSize, total - items.length) ||
        (!hasNext && page.hasNext !== false && page.hasNext !== 'false') || hasNext !== (items.length + page.result.length < total)) invalidResponse();
    expectedTotal = total; expectedPageSize = pageSize;
    for (const row of page.result) {
      const item = metadata(row, tenantKey, module);
      if (!requested.delete(item.fileId)) invalidResponse();
      items.push(item);
    }
    if (!hasNext) return { items, missingFileIds: ids.filter(id => requested.has(id)) };
  }
  return invalidResponse();
}

export async function runOaFileDownload(raw: unknown, context: OaInvocationContext & { fileWritePolicy?: FileWritePolicy }) {
  if (!validateDownload(raw) || !isOaFileId(raw.fileId) || !isAbsolute(raw.targetPath) ||
      /\p{Cc}|[\\/]$/u.test(raw.targetPath) || !isOaAttachmentName(basename(raw.targetPath))) invalidInput();
  const { fileId: id, targetPath, module, maxBytes = MAX_OA_DOWNLOAD_BYTES } = raw;
  const grant = await context.fileWritePolicy?.authorizeWrite(targetPath, context.signal);
  return withOaClient(context, async client => {
    const target = await exclusiveDownloadTarget(grant?.path ?? targetPath, client.budget).catch(error => {
      if (error instanceof CliError) throw error;
      throw new CliError('FILE_TARGET_UNWRITABLE', 'Choose a new file in an existing writable directory.', { exitCode: 2 });
    });
    if (grant && target !== grant.path) {
      throw new CliError('FILE_WRITE_CONTEXT_CHANGED', 'The authorized download directory changed before publication.', { exitCode: 6 });
    }
    const operator = await verifyOaOperator(client);
    const response = await client.downloadFile(id, operator.query().userid!, module);
    const downloaded = await publishDownload(response, target, maxBytes, {
      budget: client.budget, invalidResponse,
      ...(grant ? { beforeOpen: () => grant.verify(client.budget.signal) } : {}),
      beforeCommit: async () => { if (grant) await grant.verify(client.budget.signal); operator.query(); },
      markCommitted: client.markCommitted,
    });
    return { fileId: id, ...downloaded };
  }, { requireOperator: true });
}
