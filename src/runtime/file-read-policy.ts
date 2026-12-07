import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { CliError } from './errors.js';

export interface AuthorizedFileRead {
  /** Canonical path to open, never the untrusted alias supplied by a tool call. */
  readonly path: string;
  verify(signal?: AbortSignal): Promise<void>;
}
export interface FileReadPolicy {
  readonly hasRoots: boolean;
  authorizeRead(path: string, signal?: AbortSignal): Promise<AuthorizedFileRead>;
}
export interface AuthorizedFileWrite {
  /** Destination in the canonical authorized parent, without traversing the target itself. */
  readonly path: string;
  verify(signal?: AbortSignal): Promise<void>;
}
export interface FileWritePolicy {
  readonly roots: readonly string[];
  authorizeWrite(path: string, signal?: AbortSignal): Promise<AuthorizedFileWrite>;
}
interface DirectoryProof { path: string; dev: bigint; ino: bigint }
interface RootProof extends DirectoryProof { configured: string }

function invalid(): never { throw new CliError('FILE_ROOT_INVALID', 'Use explicit existing material directories without shared write access.', { exitCode: 2 }); }
function denied(): never { throw new CliError('FILE_READ_NOT_ALLOWED', 'This file is outside the configured material read roots.', { exitCode: 4 }); }
function changed(): never { throw new CliError('FILE_READ_CONTEXT_CHANGED', 'A material directory or file reference changed during the read.', { exitCode: 6 }); }
function invalidWriteRoot(): never { throw new CliError('DOWNLOAD_ROOT_INVALID', 'Use explicit existing download directories without shared write access.', { exitCode: 2 }); }
function writeDenied(): never { throw new CliError('FILE_WRITE_NOT_ALLOWED', 'Choose a new file in an existing configured download directory.', { exitCode: 4 }); }
function writeChanged(): never { throw new CliError('FILE_WRITE_CONTEXT_CHANGED', 'The authorized download directory changed before publication.', { exitCode: 6 }); }
function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError('CANCELLED', 'Material authorization was cancelled.', { exitCode: 130 });
}
function inside(root: string, path: string): boolean {
  const tail = relative(root, path);
  return tail.length > 0 && !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}
function validPath(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && path.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(path) &&
    Buffer.from(path, 'utf8').toString('utf8') === path;
}
async function directory(path: string, fail: () => never): Promise<DirectoryProof> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o022n) !== 0n)) fail();
    return { path, dev: stat.dev, ino: stat.ino };
  } catch (error) { if (error instanceof CliError) throw error; return fail(); }
}
async function unchanged(proof: DirectoryProof, fail: () => never): Promise<void> {
  const current = await directory(proof.path, fail);
  if (current.dev !== proof.dev || current.ino !== proof.ino) fail();
}

async function resolveRoots(paths: readonly string[], fail: () => never): Promise<RootProof[]> {
  if (!Array.isArray(paths)) fail();
  const sources = [...paths];
  if (sources.length > 16 || sources.some(path => !validPath(path))) fail();
  const roots: RootProof[] = [];
  for (const path of sources) {
    const configured = resolve(path);
    const canonical = await realpath(configured).catch(fail);
    if (canonical === parse(canonical).root) fail();
    const proof = await directory(canonical, fail);
    if (!roots.some(root => root.path === canonical)) roots.push(Object.freeze({ ...proof, configured }));
  }
  return roots;
}

/** Explicit deployment roots authorize business file reads; this is not an OS sandbox against local writers. */
export async function createFileReadPolicy(paths: readonly string[]): Promise<FileReadPolicy> {
  const roots = await resolveRoots(paths, invalid);
  return Object.freeze({
    hasRoots: roots.length > 0,
    async authorizeRead(path: string, signal?: AbortSignal): Promise<AuthorizedFileRead> {
      check(signal);
      if (!validPath(path) || !roots.length) denied();
      let canonical: string;
      try { canonical = await realpath(path); } catch { denied(); }
      check(signal);
      const root = roots.filter(root => inside(root.path, canonical)).sort((a, b) => b.path.length - a.path.length)[0];
      if (!root) denied();
      const directories = [root];
      const parts = relative(root.path, canonical).split(sep);
      let parent = root.path;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        check(signal);
        directories.push({ ...await directory(parent, changed), configured: parent });
      }
      async function verify(currentSignal?: AbortSignal): Promise<void> {
        check(currentSignal);
        try {
          if (await realpath(root!.configured) !== root!.path || await realpath(path) !== canonical) changed();
          for (const proof of directories) { check(currentSignal); await unchanged(proof, changed); }
        } catch (error) { if (error instanceof CliError) throw error; changed(); }
        check(currentSignal);
      }
      await verify(signal);
      return Object.freeze({ path: canonical, verify });
    },
  });
}

/** Download roots grant local publication independently of source material reads. */
export async function createFileWritePolicy(paths: readonly string[]): Promise<FileWritePolicy> {
  const roots = await resolveRoots(paths, invalidWriteRoot);
  return Object.freeze({
    roots: Object.freeze(roots.map(root => root.path)),
    async authorizeWrite(path: string, signal?: AbortSignal): Promise<AuthorizedFileWrite> {
      check(signal);
      if (!validPath(path) || !roots.length || ['.', '..', ''].includes(basename(path))) writeDenied();
      const requestedParent = dirname(path);
      let canonical: string;
      try { canonical = await realpath(requestedParent); } catch { writeDenied(); }
      check(signal);
      const root = roots.filter(root => root.path === canonical || inside(root.path, canonical))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!root) writeDenied();
      const directories: DirectoryProof[] = [root];
      let parent = root.path;
      for (const part of relative(root.path, canonical).split(sep).filter(Boolean)) {
        parent = join(parent, part);
        check(signal);
        directories.push(await directory(parent, writeDenied));
      }
      async function verify(currentSignal?: AbortSignal): Promise<void> {
        check(currentSignal);
        try {
          if (await realpath(root!.configured) !== root!.path || await realpath(requestedParent) !== canonical) writeChanged();
          for (const proof of directories) { check(currentSignal); await unchanged(proof, writeChanged); }
        } catch (error) { if (error instanceof CliError) throw error; writeChanged(); }
        check(currentSignal);
      }
      await verify(signal);
      return Object.freeze({ path: join(canonical, basename(path)), verify });
    },
  });
}
