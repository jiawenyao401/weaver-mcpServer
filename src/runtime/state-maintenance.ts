import { resolveConfigPaths, type ConfigOptions } from './config.js';
import { CliError } from './errors.js';
import { backupLocalState, currentStateSchemaVersion, inspectLocalState, migrateLocalState } from './state.js';

const pathSchema = { type: 'string', minLength: 1, maxLength: 4096 };
export const stateBackupInputSchema = { type: 'object', additionalProperties: false, required: ['targetPath'], properties: { targetPath: pathSchema } };
export const stateMigrateInputSchema = { type: 'object', additionalProperties: false, required: ['backupPath'], properties: { backupPath: pathSchema } };
export const stateInspectOutputSchema = { type: 'object', additionalProperties: false,
  required: ['schemaVersion', 'currentSchemaVersion', 'path', 'supported', 'upgradeRequired'],
  properties: { schemaVersion: { type: 'integer', minimum: 0 }, currentSchemaVersion: { const: currentStateSchemaVersion }, path: pathSchema,
    supported: { type: 'boolean' }, upgradeRequired: { type: 'boolean' } } };
export const stateBackupOutputSchema = { type: 'object', additionalProperties: false, required: ['schemaVersion', 'path', 'bytes', 'sha256'],
  properties: { schemaVersion: { type: 'integer', minimum: 0 }, path: pathSchema, bytes: { type: 'integer', minimum: 1 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } } };
export const stateMigrateOutputSchema = { type: 'object', additionalProperties: false,
  required: ['schemaVersion', 'previousSchemaVersion', 'path', 'changed', 'backup'],
  properties: { schemaVersion: { const: currentStateSchemaVersion }, previousSchemaVersion: { type: 'integer', minimum: 0, maximum: currentStateSchemaVersion },
    path: pathSchema, changed: { type: 'boolean' }, backup: stateBackupOutputSchema } };
interface Context { config: ConfigOptions; signal: AbortSignal; timeoutMs?: number }
function options(context: Context) {
  const milliseconds = context.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 300000) throw new CliError('INVALID_TIMEOUT', 'Timeout must be between 1 and 300000 milliseconds.');
  return { directory: resolveConfigPaths(context.config).stateHome,
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(milliseconds)]) };
}
function input(value: unknown, key: string): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
      !(key in value) || typeof (value as Record<string, unknown>)[key] !== 'string') throw new CliError('STATE_INPUT_INVALID', 'State maintenance requires one explicit destination path.');
  return (value as Record<string, string>)[key]!;
}
export async function runStateInspect(context: Context) { const value = options(context); return inspectLocalState(value.directory, { signal: value.signal }); }
export async function runStateBackup(value: unknown, context: Context) { const target = input(value, 'targetPath'), current = options(context); return backupLocalState(current.directory, target, { signal: current.signal }); }
export async function runStateMigrate(value: unknown, context: Context) { const target = input(value, 'backupPath'), current = options(context); return migrateLocalState(current.directory, target, { signal: current.signal }); }
