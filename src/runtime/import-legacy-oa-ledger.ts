import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { trackedOaWriteIds } from '../catalog/operations.js';
import { loadOaProfile, OaBudget } from '../providers/oa/session.js';
import { loadLegacyOaConfig } from './config.js';
import { failureEnvelope, successEnvelope } from './envelope.js';
import { CliError } from './errors.js';
import { LocalState, readOaMigrationScope, scopeKey, validateHash, type LegacyOaImportResult, type LegacyOaScopeMapping } from './state.js';
import { deriveRecoveryBinding, deriveWriteScope, type RecoveryContext } from './write-execution.js';

type Identity = RecoveryContext & { applicationScope: string };

interface LegacyImportManifest {
  readonly snapshotSha256: string;
  readonly mappings: readonly LegacyOaScopeMapping[];
}

function invalidManifest(): CliError {
  return new CliError('OA_LEGACY_LEDGER_MANIFEST_INVALID', '历史账本导入清单缺少有效的版本、快照摘要或 OA 作用域映射。');
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw invalidManifest();
  return value as Record<string, unknown>;
}

function identity(value: unknown): Identity {
  const record = exactRecord(value, ['profile', 'binding', 'contextHash', 'operatorId', 'applicationScope']);
  const { profile, binding, contextHash, operatorId, applicationScope } = record;
  if (typeof profile !== 'string' || typeof binding !== 'string' || typeof contextHash !== 'string' ||
      typeof operatorId !== 'string' || typeof applicationScope !== 'string') throw invalidManifest();
  const result = { profile, binding, contextHash, operatorId, applicationScope };
  try { deriveWriteScope(result); } catch { throw invalidManifest(); }
  return result;
}

function parseManifest(value: unknown): LegacyImportManifest {
  const { schemaVersion, snapshotSha256, mappings } = exactRecord(value, ['schemaVersion', 'snapshotSha256', 'mappings']);
  if (schemaVersion !== 1 || typeof snapshotSha256 !== 'string' || !Array.isArray(mappings) || !mappings.length) throw invalidManifest();
  try { validateHash(snapshotSha256); } catch { throw invalidManifest(); }
  return { snapshotSha256, mappings: mappings.map(mapping => {
    const { source, target } = exactRecord(mapping, ['source', 'target']);
    const oldIdentity = identity(source), newIdentity = identity(target);
    // The connection may be renamed, but migration never reassigns who performed a write.
    if (oldIdentity.operatorId !== newIdentity.operatorId) throw invalidManifest();
    return {
      sourceScope: scopeKey(deriveWriteScope(oldIdentity)),
      sourceApplicationScope: oldIdentity.applicationScope,
      sourceRecoveryBinding: deriveRecoveryBinding(oldIdentity),
      targetScope: deriveWriteScope(newIdentity),
      targetApplicationScope: newIdentity.applicationScope,
      targetRecoveryBinding: deriveRecoveryBinding(newIdentity),
    };
  }) };
}

/** Derive the same identity used for a write at the original trusted config path. */
export async function describeLegacyOaBinding(configPath: string, selectedProfile: string, databasePath: string): Promise<Identity> {
  if (!isAbsolute(configPath) || !isAbsolute(databasePath) || !selectedProfile) throw invalidManifest();
  const budget = new OaBudget(5000);
  try {
    const options = { configPath, signal: budget.signal };
    const snapshot = await loadLegacyOaConfig(options);
    const profile = await loadOaProfile({ config: { ...options, snapshot }, profile: selectedProfile, signal: budget.signal }, budget);
    const { binding, contextHash, connection } = profile;
    return identity({ profile: profile.profile, binding, contextHash, operatorId: connection.operatorId,
      applicationScope: readOaMigrationScope(databasePath, binding) });
  } finally { budget.dispose(); }
}

/** The source file is copied and verified before SQLite opens it, preventing path or journal substitution. */
export async function importLegacyOaLedger(snapshotPath: string, stateDirectory: string, manifest: unknown): Promise<LegacyOaImportResult> {
  const { snapshotSha256, mappings } = parseManifest(manifest);
  if (!isAbsolute(snapshotPath) || !isAbsolute(stateDirectory)) throw invalidManifest();
  const stage = await mkdtemp(join(tmpdir(), 'oa-legacy-ledger-'));
  try {
    const verifiedPath = join(stage, 'verified.sqlite3');
    const source = await open(snapshotPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    try {
      const stat = await source.stat();
      if (!stat.isFile() || stat.size === 0 || (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
        throw new CliError('OA_LEGACY_LEDGER_FILE_INVALID', '请提供由当前维护账户持有的私有状态快照。');
      }
      const hash = createHash('sha256');
      const digest = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(source.createReadStream({ autoClose: false }), digest, createWriteStream(verifiedPath, { flags: 'wx', mode: 0o600 }));
      if (!timingSafeEqual(hash.digest(), Buffer.from(snapshotSha256, 'hex'))) {
        throw new CliError('OA_LEGACY_LEDGER_DIGEST_MISMATCH', '历史状态快照与清单摘要不一致。', { exitCode: 6 });
      }
    } finally { await source.close(); }

    const state = new LocalState(stateDirectory);
    try { return state.importLegacyOaLedger(verifiedPath, snapshotSha256, mappings, new Set(trackedOaWriteIds)); }
    finally { state.close(); }
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** Deployment maintenance entry point. It is never registered as a remote MCP tool. */
async function main(): Promise<void> {
  const describe = process.argv[2] === '--describe-binding';
  const operation = describe ? 'state.describe-oa-migration-binding' : 'state.import-legacy-oa-ledger';
  const requestId = randomUUID();
  try {
    const [first, second, third, ...extra] = process.argv.slice(describe ? 3 : 2);
    if (!first || !second || !third || extra.length) {
      throw new CliError('INVALID_INPUT', describe
        ? 'Usage: node dist/runtime/import-legacy-oa-ledger.js --describe-binding <config> <profile> <database>'
        : 'Usage: node dist/runtime/import-legacy-oa-ledger.js <snapshot> <manifest> <state-directory>');
    }
    let result: Identity | LegacyOaImportResult;
    if (describe) result = await describeLegacyOaBinding(resolve(first), second, resolve(third));
    else {
      let manifest: unknown;
      try { manifest = JSON.parse(await readFile(second, 'utf8')); } catch { throw invalidManifest(); }
      result = await importLegacyOaLedger(resolve(first), resolve(third), manifest);
    }
    process.stdout.write(JSON.stringify(successEnvelope(operation, result, requestId)) + '\n');
  } catch (error) {
    const result = failureEnvelope(operation, error, requestId);
    process.stdout.write(JSON.stringify(result.envelope) + '\n');
    process.exitCode = result.exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
