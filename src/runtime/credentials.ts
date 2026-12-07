import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { CliError } from './errors.js';

const serviceName = 'huaqing-cli';
const header = Buffer.from('HQC1');
const nonceBytes = 12;
const tagBytes = 16;
const maxValueBytes = 64 * 1024;
const maxSourceBytes = 16 * 1024;
const maxMasterKeyFileBytes = 128;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export interface CredentialStore {
  create(scope: string, value: string): Promise<string>;
  read(scope: string, reference: string): Promise<string | undefined>;
  remove(scope: string, reference: string): Promise<void>;
}

export interface KeyringAdapter {
  get(account: string): Promise<string | null | undefined>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<unknown>;
}

export function isCredentialReference(reference: string): boolean {
  return uuid.test(reference);
}

function credentialUnavailable(): CliError {
  return new CliError('CREDENTIAL_STORE_UNAVAILABLE', '凭据存储不可用。', { exitCode: 3 });
}

function slotName(scope: string, reference: string): string {
  if (!scope || Buffer.byteLength(scope) > 2048 || !isCredentialReference(reference)) {
    throw new CliError('CREDENTIAL_REFERENCE_INVALID', '凭据作用域或版本引用无效。', { exitCode: 2 });
  }
  const scopeHash = createHash('sha256').update(scope).digest('hex');
  return `${scopeHash}-${reference}`;
}

function checkValue(value: string): void {
  if (!value || Buffer.byteLength(value) > maxValueBytes) {
    throw new CliError('CREDENTIAL_VALUE_INVALID', '凭据为空或超过存储限制。', { exitCode: 2 });
  }
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function masterKeyInvalid(): CliError {
  return new CliError('CREDENTIAL_MASTER_KEY_INVALID', '加密主密钥必须为标准 Base64 编码的 32 字节密钥。', { exitCode: 3 });
}

function cancelled(): CliError {
  return new CliError('CANCELLED', '凭据读取已取消。', { exitCode: 130 });
}

function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}

async function readRestrictedFile(path: string, limit: number, signal?: AbortSignal): Promise<string> {
  checkActive(signal);
  const flags = process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    checkActive(signal);
    const stats = await file.stat();
    // Permit group-readable secret mounts, but refuse group writes and any other access.
    if (!stats.isFile() || stats.size > limit || (process.platform !== 'win32' && (stats.mode & 0o037) !== 0)) {
      throw new Error('unsafe secret file');
    }
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      checkActive(signal);
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    checkActive(signal);
    if (length > limit) throw new Error('secret file exceeds limit');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } finally {
    await file.close();
  }
}

function absoluteSecretPath(path: string): boolean {
  return isAbsolute(path) && !/[\u0000-\u001f\u007f]/u.test(path) &&
    !(process.platform === 'win32' && /^[\\/]{2}[.?][\\/]/u.test(path));
}

function credentialReferenceUnavailable(): CliError {
  return new CliError('CREDENTIAL_REFERENCE_UNAVAILABLE', '无法读取有效的凭据引用。', { exitCode: 3 });
}

async function readSource(read: () => Promise<string | undefined>, signal?: AbortSignal): Promise<string | undefined> {
  checkActive(signal);
  if (!signal) return read();
  let cancel = (): void => {};
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(cancelled());
      signal.addEventListener('abort', cancel, { once: true });
    });
    const result = await Promise.race([Promise.resolve().then(() => {
      checkActive(signal);
      return read();
    }), aborted]);
    checkActive(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Resolve deployment-managed secrets without revealing the reference or reader errors. */
export async function resolveCredentialReference(reference: string, options: {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  keyringRead?: (service: string, account: string) => Promise<string | undefined>;
} = {}): Promise<string> {
  const { signal } = options;
  checkActive(signal);
  const envRef = /^env:([A-Za-z_][A-Za-z0-9_]*)$/u.exec(reference);
  const keyringRef = /^keyring:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/u.exec(reference);
  const filePath = reference.startsWith('file:') && !reference.startsWith('file://') ? reference.slice(5) : undefined;
  if (!envRef && !keyringRef && (filePath === undefined || !absoluteSecretPath(filePath))) {
    throw new CliError('CREDENTIAL_REFERENCE_INVALID', '凭据引用格式无效。', { exitCode: 2 });
  }

  try {
    let value: string | undefined;
    if (envRef) {
      const env = options.env ?? process.env;
      value = Object.hasOwn(env, envRef[1]!) ? env[envRef[1]!] : undefined;
    } else if (keyringRef) {
      const service = keyringRef[1]!;
      const account = keyringRef[2]!;
      const read = options.keyringRead;
      value = await readSource(() => read ? read(service, account) : readSystemKeyring(service, account, signal), signal);
    } else {
      const text = await readSource(() => readRestrictedFile(filePath!, maxSourceBytes + 2, signal), signal);
      value = text?.replace(/\r?\n$/u, '');
      if (value?.endsWith('\n')) throw credentialReferenceUnavailable();
    }
    if (typeof value !== 'string' || value.trim().length === 0 || Buffer.byteLength(value) > maxSourceBytes) {
      throw credentialReferenceUnavailable();
    }
    return value;
  } catch {
    checkActive(signal);
    throw credentialReferenceUnavailable();
  }
}

export async function loadCredentialMasterKey(source: { envValue?: string; filePath?: string }): Promise<Buffer> {
  if ((source.envValue === undefined) === (source.filePath === undefined)) {
    throw new CliError('CREDENTIAL_MASTER_KEY_SOURCE_REQUIRED', '必须指定一种加密主密钥注入方式。', { exitCode: 3 });
  }

  let encoded = source.envValue;
  if (source.filePath !== undefined) {
    try {
      if (!absoluteSecretPath(source.filePath)) throw new Error('unsafe master key path');
      encoded = await readRestrictedFile(source.filePath, maxMasterKeyFileBytes);
    } catch {
      throw new CliError('CREDENTIAL_MASTER_KEY_FILE_UNAVAILABLE', '无法读取受限的加密主密钥文件。', { exitCode: 3 });
    }
  }

  const text = encoded?.trim() ?? '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) throw masterKeyInvalid();
  const key = Buffer.from(text, 'base64');
  if (key.length !== 32 || key.toString('base64') !== text) throw masterKeyInvalid();
  return key;
}

export class KeyringCredentialStore implements CredentialStore {
  constructor(private readonly adapter: KeyringAdapter) {}

  async create(scope: string, value: string): Promise<string> {
    checkValue(value);
    const reference = randomUUID();
    const account = slotName(scope, reference);
    try {
      await this.adapter.set(account, value);
      return reference;
    } catch {
      throw credentialUnavailable();
    }
  }

  async read(scope: string, reference: string): Promise<string | undefined> {
    const account = slotName(scope, reference);
    try {
      return (await this.adapter.get(account)) ?? undefined;
    } catch {
      throw credentialUnavailable();
    }
  }

  async remove(scope: string, reference: string): Promise<void> {
    const account = slotName(scope, reference);
    try {
      await this.adapter.delete(account);
    } catch {
      throw credentialUnavailable();
    }
  }
}

async function systemKeyringEntry(service: string) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  // The Linux default can fall back to a volatile kernel keyring.
  return (account: string) => new AsyncEntry(service, account, { linux: { store: 'secret-service' } });
}

async function readSystemKeyring(service: string, account: string, signal?: AbortSignal): Promise<string | undefined> {
  const entry = await systemKeyringEntry(service);
  checkActive(signal);
  return (await entry(account).getPassword()) ?? undefined;
}

export async function createSystemKeyringStore(): Promise<CredentialStore> {
  try {
    const entry = await systemKeyringEntry(serviceName);
    return new KeyringCredentialStore({
      get: (account) => entry(account).getPassword(),
      set: (account, value) => entry(account).setPassword(value),
      delete: (account) => entry(account).deleteCredential(),
    });
  } catch {
    throw credentialUnavailable();
  }
}

/** Select one persistent backend and bind its identity to existing session records. */
export async function createConfiguredCredentialStore(options: {
  stateHome: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ store: CredentialStore; id: string }> {
  const env = options.env ?? process.env;
  const backend = env.HUAQING_CREDENTIAL_STORE ?? 'keyring';
  if (backend === 'keyring') {
    const id = createHash('sha256').update(JSON.stringify(['huaqing:credential-store:v1', backend, process.platform, serviceName])).digest('hex');
    return { store: await createSystemKeyringStore(), id };
  }
  if (backend !== 'encrypted-file' || !absoluteSecretPath(options.stateHome)) {
    throw new CliError('CREDENTIAL_STORE_INVALID', '凭据存储配置无效。', { exitCode: 2 });
  }

  const envValue = env.HUAQING_CREDENTIAL_MASTER_KEY;
  const filePath = env.HUAQING_CREDENTIAL_MASTER_KEY_FILE;
  const key = await loadCredentialMasterKey({
    ...(envValue === undefined ? {} : { envValue }),
    ...(filePath === undefined ? {} : { filePath }),
  });
  try {
    const directory = join(resolve(options.stateHome), 'credentials');
    const digest = createHash('sha256').update(key).digest('hex');
    const id = createHash('sha256').update(JSON.stringify(['huaqing:credential-store:v1', backend, directory, digest])).digest('hex');
    return { store: new EncryptedFileCredentialStore(directory, key), id };
  } finally {
    key.fill(0);
  }
}

function associatedData(scope: string, reference: string): Buffer {
  return Buffer.from(JSON.stringify(['huaqing:credential:v1', scope, reference]));
}

export class EncryptedFileCredentialStore implements CredentialStore {
  private readonly directory: string;
  private readonly masterKey: Buffer;

  constructor(directory: string, masterKey: Buffer) {
    if (masterKey.length !== 32) throw masterKeyInvalid();
    this.directory = resolve(directory);
    this.masterKey = Buffer.from(masterKey);
  }

  async create(scope: string, value: string): Promise<string> {
    checkValue(value);
    const reference = randomUUID();
    const slot = join(this.directory, `${slotName(scope, reference)}.gcm`);
    const pending = join(this.directory, `.${reference}.pending`);
    let pendingCreated = false;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await this.checkDirectory();
      const nonce = randomBytes(nonceBytes);
      const cipher = createCipheriv('aes-256-gcm', this.masterKey, nonce, { authTagLength: tagBytes });
      cipher.setAAD(associatedData(scope, reference));
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const data = Buffer.concat([header, nonce, cipher.getAuthTag(), ciphertext]);
      const file = await open(pending, 'wx', 0o600);
      pendingCreated = true;
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(pending, slot);
      if (process.platform !== 'win32') {
        const directory = await open(this.directory, 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      return reference;
    } catch {
      if (pendingCreated) await rm(pending, { force: true }).catch(() => {});
      throw credentialUnavailable();
    }
  }

  async read(scope: string, reference: string): Promise<string | undefined> {
    const slot = join(this.directory, `${slotName(scope, reference)}.gcm`);
    let data: Buffer;
    try {
      await this.checkDirectory();
      const stats = await lstat(slot);
      if (!stats.isFile() || !this.isPrivate(stats)) throw new Error('unsafe credential file');
      if (stats.size > header.length + nonceBytes + tagBytes + maxValueBytes) {
        throw new CliError('CREDENTIAL_DATA_INVALID', '加密凭据记录无效。', { exitCode: 3 });
      }
      data = await readFile(slot);
    } catch (error) {
      if (missing(error)) return undefined;
      if (error instanceof CliError) throw error;
      throw credentialUnavailable();
    }
    try {
      const tagOffset = header.length + nonceBytes;
      const dataOffset = tagOffset + tagBytes;
      if (data.length <= dataOffset || !data.subarray(0, header.length).equals(header)) {
        throw new Error('invalid credential record');
      }
      const nonce = data.subarray(header.length, tagOffset);
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey, nonce, { authTagLength: tagBytes });
      decipher.setAAD(associatedData(scope, reference));
      decipher.setAuthTag(data.subarray(tagOffset, dataOffset));
      return Buffer.concat([decipher.update(data.subarray(dataOffset)), decipher.final()]).toString('utf8');
    } catch {
      throw new CliError('CREDENTIAL_DATA_INVALID', '无法验证加密凭据，请核对主密钥与记录完整性。', { exitCode: 3 });
    }
  }

  async remove(scope: string, reference: string): Promise<void> {
    const slot = join(this.directory, `${slotName(scope, reference)}.gcm`);
    if (await this.read(scope, reference) === undefined) return;
    try {
      await unlink(slot);
    } catch (error) {
      if (!missing(error)) throw credentialUnavailable();
    }
  }

  private async checkDirectory(): Promise<void> {
    const stats = await lstat(this.directory);
    if (!stats.isDirectory() || !this.isPrivate(stats)) throw new Error('unsafe credential directory');
  }

  private isPrivate(stats: { uid: number; mode: number }): boolean {
    return process.platform === 'win32' || ((stats.mode & 0o077) === 0 && stats.uid === process.getuid?.());
  }
}
