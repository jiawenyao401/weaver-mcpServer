import { constants } from 'node:fs';
import { open, link, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { CliError } from './errors.js';

export const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export async function readInput(options: {
  input?: string; json?: string; stdin?: Readable; signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  if (options.input !== undefined && options.json !== undefined) {
    throw new CliError('INPUT_CONFLICT', 'Use either --input or --json.');
  }
  let raw = options.json;
  if (options.input !== undefined) {
    let stream: Readable | undefined;
    let file: FileHandle | undefined;
    const abort = (): void => { stream?.destroy(new CliError('CANCELLED', 'Input reading was cancelled.', { exitCode: 130 })); };
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      if (options.signal?.aborted) throw new CliError('CANCELLED', 'Input reading was cancelled.', { exitCode: 130 });
      if (options.input === '-') stream = options.stdin ?? process.stdin;
      else {
        file = await open(resolve(options.input), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const stat = await file.stat();
        if (!stat.isFile()) throw new CliError('INPUT_NOT_FILE', 'Use a regular input file, or --input - for streams.');
        if (stat.size > MAX_INPUT_BYTES) throw new CliError('INPUT_TOO_LARGE', 'Input exceeds the 8 MiB limit.');
        stream = file.createReadStream({ autoClose: false });
      }
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += buffer.length;
        if (size > MAX_INPUT_BYTES) throw new CliError('INPUT_TOO_LARGE', 'Input exceeds the 8 MiB limit.');
        chunks.push(buffer);
      }
      raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError('INPUT_UNREADABLE', 'Input could not be read as UTF-8 JSON.', { hint: 'Check the input path, encoding and permissions.' });
    } finally {
      options.signal?.removeEventListener('abort', abort);
      stream?.destroy();
      await file?.close();
    }
  }
  if (raw === undefined) return {};
  if (Buffer.byteLength(raw, 'utf8') > MAX_INPUT_BYTES) throw new CliError('INPUT_TOO_LARGE', 'Input exceeds the 8 MiB limit.');
  try {
    const value: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
    return value as Record<string, unknown>;
  } catch {
    throw new CliError('INVALID_JSON', 'Input must be one JSON object.');
  }
}

/** Publish only a fully written file. Hard-link creation refuses existing files/symlinks. */
export async function saveResult(path: string, content: string, signal?: AbortSignal): Promise<void> {
  const target = resolve(path);
  const temp = join(dirname(target), `.huaqing-${randomUUID()}.tmp`);
  try {
    if (signal?.aborted) throw new CliError('CANCELLED', 'Output saving was cancelled.', { exitCode: 130 });
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    if (signal?.aborted) throw new CliError('CANCELLED', 'Output saving was cancelled.', { exitCode: 130 });
    await link(temp, target);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new CliError(code === 'EEXIST' ? 'OUTPUT_EXISTS' : 'OUTPUT_UNWRITABLE',
      code === 'EEXIST' ? 'The output file already exists.' : 'The output file could not be saved.',
      { hint: 'Choose a new file in an existing writable directory.' });
  } finally { await unlink(temp).catch(() => undefined); }
}
