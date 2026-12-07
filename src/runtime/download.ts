import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CliError } from './errors.js';

interface DownloadBudget {
  check(): void;
  wait<T>(run: () => Promise<T>): Promise<T>;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function targetExists(): CliError {
  return new CliError('FILE_TARGET_EXISTS', 'The download target already exists.', { exitCode: 2 });
}

export async function exclusiveDownloadTarget(path: string, budget: DownloadBudget): Promise<string> {
  const parent = await budget.wait(() => realpath(dirname(path)));
  const target = join(parent, basename(path));
  try { await lstat(target); throw targetExists(); }
  catch (failure) { if (!hasCode(failure, 'ENOENT')) throw failure; }
  return target;
}

/** Stream to a private sibling, then publish with one exclusive filesystem operation. */
export async function publishDownload(response: Response, target: string, maxBytes: number, options: {
  budget: DownloadBudget; invalidResponse: () => never; beforeOpen?: () => Promise<void>;
  beforeCommit?: () => void | Promise<void>; markCommitted: () => void;
}): Promise<{ path: string; bytes: number; sha256: string; contentType: string | null }> {
  const { budget, invalidResponse } = options;
  const declared = response.headers.get('content-length');
  if (!response.body || (declared !== null && (!/^[0-9]+$/u.test(declared) || !Number.isSafeInteger(Number(declared)) || Number(declared) > maxBytes))) {
    await response.body?.cancel().catch(() => {});
    throw new CliError('DOWNLOAD_LIMIT_EXCEEDED', 'The download response is missing or exceeds its declared limit.', { exitCode: 6 });
  }
  const contentType = response.headers.get('content-type');
  if (contentType !== null && (contentType.length > 256 || /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(contentType) ||
      Buffer.from(contentType).toString() !== contentType)) {
    await response.body.cancel().catch(() => {});
    invalidResponse();
  }
  const parent = dirname(target), temporary = join(parent, `.huaqing-download-${randomUUID()}.partial`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes = 0, temporaryCreated = false, targetCreated = false;
  const hash = createHash('sha256');
  try {
    if (options.beforeOpen) await options.beforeOpen();
    budget.check();
    file = await open(temporary, 'wx', 0o600);
    temporaryCreated = true;
    reader = response.body.getReader();
    for (;;) {
      const part = await budget.wait(() => reader!.read());
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new CliError('DOWNLOAD_LIMIT_EXCEEDED', 'The download exceeded its configured byte limit.', { exitCode: 6 });
      hash.update(part.value);
      let offset = 0;
      while (offset < part.value.byteLength) {
        budget.check();
        const written = await file.write(part.value, offset, part.value.byteLength - offset);
        if (!written.bytesWritten) throw new CliError('DOWNLOAD_WRITE_FAILED', 'The download could not be written.', { exitCode: 5 });
        offset += written.bytesWritten;
      }
    }
    if (declared !== null && Number(declared) !== bytes) invalidResponse();
    await file.sync(); await file.close(); file = undefined;
    budget.check();
    if (options.beforeCommit) { await options.beforeCommit(); budget.check(); }
    await link(temporary, target); targetCreated = true; options.markCommitted();
    return { path: target, bytes, sha256: hash.digest('hex'), contentType };
  } catch (failure) {
    if (hasCode(failure, 'EEXIST')) throw targetExists();
    if (failure instanceof CliError) throw failure;
    throw new CliError('DOWNLOAD_FAILED', 'The authenticated download could not be completed.', { exitCode: 5 });
  } finally {
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    else await response.body.cancel().catch(() => {});
    await file?.close().catch(() => {});
    if (temporaryCreated) await unlink(temporary).catch(failure => {
      if (!hasCode(failure, 'ENOENT')) throw new CliError('DOWNLOAD_CLEANUP_REQUIRED', 'The temporary download could not be removed. Inspect the selected download directory before continuing.', { exitCode: 11 });
    });
    if (targetCreated && process.platform !== 'win32') {
      try {
        const directory = await open(parent, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      } catch { throw new CliError('DOWNLOAD_COMMIT_UNCERTAIN', 'The downloaded file exists but its durable directory commit could not be confirmed. Inspect the selected target.', { exitCode: 11 }); }
    }
  }
}
