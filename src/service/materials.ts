import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_OA_DOWNLOAD_BYTES } from '../providers/oa/file-read.js';
import { isOaAttachmentName, MAX_OA_ATTACHMENT_BYTES } from '../providers/oa/transport.js';
import { findOperation } from '../catalog/operations.js';
import { CliError } from '../runtime/errors.js';
import { materialDirectory, type Principal, type ServiceConfig } from './config.js';

const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const allocations = new Map<string, Promise<void>>();
const materialLifetimeMs = 6 * 60 * 60 * 1000;
const filename = 'file';
const manifest = 'record.json';
interface Material { name: string; bytes: number; sha256: string; expiresAt: number; download: boolean }

function invalidMaterial(): never {
  throw new CliError('OA_MATERIAL_INVALID', 'The OA material ID is expired or unavailable.', { exitCode: 6 });
}

export async function provisionMaterialRoot(config: ServiceConfig, principal: Principal): Promise<string> {
  const root = materialDirectory(config, principal);
  await mkdir(root, { mode: 0o700, recursive: true });
  const st = await lstat(root);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) invalidMaterial();
  return realpath(root);
}

async function material(root: string, id: unknown): Promise<Material> {
  if (typeof id !== 'string' || !idPattern.test(id)) invalidMaterial();
  try {
    const folder = join(root, id);
    if (!(await lstat(folder)).isDirectory()) invalidMaterial();
    const value: Material = JSON.parse(await readFile(join(folder, manifest), 'utf8'));
    if (!isOaAttachmentName(value.name) || !shaPattern.test(value.sha256) ||
        typeof value.download !== 'boolean' || !Number.isSafeInteger(value.bytes) ||
        value.bytes < (value.download ? 0 : 1) || value.bytes > (value.download ? MAX_OA_DOWNLOAD_BYTES : MAX_OA_ATTACHMENT_BYTES) ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now())
      invalidMaterial();
    return value;
  } catch { return invalidMaterial(); }
}

async function reserveMaterial(root: string) {
  const previous = allocations.get(root);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  allocations.set(root, pending);
  try {
    await previous;
    const entries = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && idPattern.test(entry.name));
    let remaining = entries.length;
    if (remaining >= 64) {
      for (const entry of entries) {
        const path = join(root, entry.name);
        const age = Date.now() - (await lstat(path)).mtimeMs;
        if (age > materialLifetimeMs + 300000) {
          await rm(path, { recursive: true, force: true });
          remaining--;
        }
      }
      if (remaining >= 64) throw new CliError('OA_MATERIAL_LIMIT', 'The private material capacity for this client is exhausted.', { exitCode: 5 });
    }
    const id = randomUUID();
    const folder = join(root, id);
    await mkdir(folder, { mode: 0o700 });
    return { id, folder };
  } finally {
    release();
    if (allocations.get(root) === pending) allocations.delete(root);
  }
}

async function save(root: string, id: string, record: Material): Promise<void> {
  await writeFile(join(root, id, manifest), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
}

function reply(response: ServerResponse, code: number, data?: unknown): void {
  response.writeHead(code, { 'Cache-Control': 'no-store', ...(data ? { 'Content-Type': 'application/json' } : {}) });
  response.end(data ? JSON.stringify(data) : undefined);
}

export async function materialTransfer(request: IncomingMessage, response: ServerResponse, config: ServiceConfig, principal: Principal) {
  const mayUpload = principal.tools.some(id => findOperation(id)?.mcp?.files === 'read');
  if (request.url === '/materials' && request.method === 'POST') {
    if (!mayUpload) { reply(response, 403); return; }
    const header = request.headers['x-oa-filename'];
    const digest = request.headers['x-oa-sha256'];
    let name: string;
    try { name = decodeURIComponent(typeof header === 'string' ? header : ''); }
    catch { reply(response, 400); return; }
    const length = Number(request.headers['content-length']);
    if (!isOaAttachmentName(name) || name.toLowerCase() === manifest ||
        typeof digest !== 'string' || !shaPattern.test(digest) || !Number.isSafeInteger(length) || length < 1) {
      reply(response, 400); return;
    }
    if (length > MAX_OA_ATTACHMENT_BYTES) { reply(response, 413); return; }
    const root = await provisionMaterialRoot(config, principal);
    let slot: Awaited<ReturnType<typeof reserveMaterial>>;
    try { slot = await reserveMaterial(root); }
    catch (error) { if (error instanceof CliError) { reply(response, 429); return; } throw error; }
    const { id, folder } = slot;
    let completed = false;
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      const measure = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          if (bytes > length) { done(new Error('Material body exceeds its declared length.')); return; }
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(request, measure, createWriteStream(join(folder, name), { mode: 0o600, flags: 'wx' }));
      const sha256 = hash.digest('hex');
      if (bytes !== length || sha256 !== digest) { reply(response, 422); return; }
      const expiresAt = Date.now() + materialLifetimeMs;
      await save(root, id, { name, bytes, sha256, expiresAt, download: false });
      completed = true;
      reply(response, 201, { materialId: id, name, bytes, sha256, expiresAt });
    } finally {
      if (!completed) await rm(folder, { force: true, recursive: true });
    }
    return;
  }
  if (request.method === 'GET' && principal.tools.includes('oa.file.download')) {
    const id = request.url?.slice('/materials/'.length);
    const root = await provisionMaterialRoot(config, principal);
    let entry: Material;
    try { entry = await material(root, id); } catch { reply(response, 404); return; }
    if (!entry.download) { reply(response, 404); return; }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': entry.bytes,
      'X-OA-SHA256': entry.sha256, 'Cache-Control': 'no-store' });
    await pipeline(createReadStream(join(root, id!, entry.name)), response);
    return;
  }
  reply(response, 404);
}

export async function resolveMaterialInputs(value: unknown, root: string, paths: Map<string, string>): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(item => resolveMaterialInputs(item, root, paths)));
  if (value === null || typeof value !== 'object') return value;
  const entries = await Promise.all(Object.entries(value).map(async ([key, field]): Promise<[string, unknown]> => {
    if (key === 'path' || key === 'paths' || key === 'targetPath') invalidMaterial();
    if (key === 'materialIds') {
      if (!Array.isArray(field) || field.length > 32) invalidMaterial();
      return ['paths', await Promise.all(field.map(async id => {
        const entry = await material(root, id);
        const local = join(root, id as string, entry.name);
        paths.set(local, id as string);
        return local;
      }))];
    }
    if (key !== 'materialId') return [key, await resolveMaterialInputs(field, root, paths)];
    const entry = await material(root, field);
    const path = join(root, field as string, entry.name);
    paths.set(path, field as string);
    return ['path', path];
  }));
  return Object.fromEntries(entries);
}

export async function startMaterialDownload(root: string) {
  const { id, folder } = await reserveMaterial(root);
  const path = join(folder, filename);
  return { id, path, async publish(bytes: number, sha256: string) {
    const found = await lstat(path);
    if (!found.isFile() || found.size !== bytes || !shaPattern.test(sha256) || basename(path) !== filename) invalidMaterial();
    await chmod(path, 0o600);
    await save(root, id, { name: filename, bytes, sha256, expiresAt: Date.now() + materialLifetimeMs, download: true });
  }, cancel: () => rm(folder, { recursive: true, force: true }) };
}

export function remoteSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter(item => item !== 'targetPath').map(item => item === 'path' ? 'materialId' : item === 'paths' ? 'materialIds' : remoteSchema(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => {
    if (key === 'targetPath') return [];
    if (key === 'path') return [['materialId', { type: 'string', pattern: idPattern.source }]];
    if (key === 'paths') return [['materialIds', { ...(field as object), items: { type: 'string', pattern: idPattern.source } }]];
    return [[key, remoteSchema(field)]];
  }));
}

export function remoteMaterialOutput(value: unknown, paths: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map(item => remoteMaterialOutput(item, paths));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => {
    if (key === 'path' && typeof field === 'string' && paths.has(field)) return ['materialId', paths.get(field)];
    return [key, remoteMaterialOutput(field, paths)];
  }));
}
