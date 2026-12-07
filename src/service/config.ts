import { Ajv } from 'ajv';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { findOperation, trackedOaWriteIds } from '../catalog/operations.js';
import { getProfile, loadConfig, type ConfigOptions, type OaConnectionConfig } from '../runtime/config.js';
import { CliError } from '../runtime/errors.js';

export interface Principal {
  tokenSha256: string;
  profile: string;
  manageAuth: boolean;
  tools: string[];
  allowWrite: boolean;
  recoveryOperations?: string[];
}

interface Deployment {
  coreConfig: string;
  stateHome: string;
  masterKeyFile: string;
  allowedOrigins?: string[];
  listenHost: string;
  listenPort: number;
  tls?: { certificate: string; privateKey: string };
  timeoutMs: number;
  principals: Principal[];
}

export interface ServiceConfig extends Deployment {
  runtime: ConfigOptions;
  connections: ReadonlyMap<string, { id: string; operatorId: string }>;
}

const name = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' };
const path = { type: 'string', minLength: 1, maxLength: 4096 };
const schema = {
  type: 'object', additionalProperties: false,
  required: ['coreConfig', 'stateHome', 'masterKeyFile', 'listenHost', 'listenPort', 'timeoutMs', 'principals'],
  properties: {
    coreConfig: path, stateHome: path, masterKeyFile: path,
    allowedOrigins: { type: 'array', uniqueItems: true, maxItems: 32, items: { type: 'string', maxLength: 512 } },
    listenHost: { type: 'string', minLength: 1, maxLength: 253 },
    listenPort: { type: 'integer', minimum: 0, maximum: 65535 },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 300000 },
    tls: { type: 'object', additionalProperties: false, required: ['certificate', 'privateKey'],
      properties: { certificate: path, privateKey: path } },
    principals: { type: 'array', minItems: 1, maxItems: 1024,
      items: { type: 'object', additionalProperties: false,
        required: ['tokenSha256', 'profile', 'manageAuth', 'tools', 'allowWrite'],
        properties: { tokenSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, profile: name,
          manageAuth: { type: 'boolean' }, allowWrite: { type: 'boolean' },
          recoveryOperations: { type: 'array', maxItems: 128, uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 128 } },
          tools: { type: 'array', maxItems: 128, uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 128 } } } } },
  },
};

function invalid(): never {
  throw new CliError('OA_SERVICE_CONFIG_INVALID', 'Invalid OA service deployment configuration.');
}

export async function readServiceConfig(file: string): Promise<ServiceConfig> {
  if (!isAbsolute(file) || (await stat(file)).size > 1024 * 1024) invalid();
  let value: unknown;
  try { value = JSON.parse(await readFile(file, 'utf8')); } catch { invalid(); }
  if (!new Ajv({ strict: true }).compile<Deployment>(schema)(value)) invalid();
  const deployment = value;
  const paths = [deployment.coreConfig, deployment.stateHome, deployment.masterKeyFile,
    ...(deployment.tls ? [deployment.tls.certificate, deployment.tls.privateKey] : [])];
  if (paths.some(item => !isAbsolute(item))) invalid();
  if (!deployment.tls && !['127.0.0.1', '::1'].includes(deployment.listenHost)) invalid();
  if (new Set(deployment.principals.map(principal => principal.tokenSha256)).size !== deployment.principals.length) invalid();
  const runtime = { configPath: deployment.coreConfig, env: {
    HUAQING_STATE_HOME: deployment.stateHome,
    HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY_FILE: deployment.masterKeyFile,
  } };
  const snapshot = await loadConfig(runtime);
  const connections = new Map<string, { id: string; operatorId: string }>();
  for (const principal of deployment.principals) {
    const selected = getProfile(snapshot.config, principal.profile).connections.oa;
    if (!selected || selected.config.provider !== 'oa') invalid();
    const { operatorId, appKeyRef, appSecretRef } = selected.config as OaConnectionConfig;
    if (!operatorId || !/^[1-9][0-9]{0,127}$/.test(operatorId) ||
        appKeyRef !== 'env:M8_OA_APP_KEY' || appSecretRef !== 'env:M8_OA_APP_SECRET') invalid();
    const recovery = principal.recoveryOperations ?? [];
    if (recovery.some(id => !trackedOaWriteIds.includes(id))) invalid();
    for (const id of principal.tools) {
      const operation = findOperation(id);
      if (!operation?.mcp || !operation.providers?.includes('oa') ||
          (operation.mcp.write && !principal.allowWrite &&
            !((id === 'operations.status' || id === 'operations.reconcile') && recovery.length > 0))) invalid();
    }
    connections.set(principal.profile, { id: selected.id, operatorId });
  }
  return { ...deployment, runtime: { ...runtime, snapshot }, connections };
}

export function authenticate(config: ServiceConfig, header: string | undefined): Principal | undefined {
  const token = /^Bearer ([A-Za-z0-9._~+/-]{32,512}=*)$/i.exec(header ?? '')?.[1];
  if (!token) return undefined;
  const digest = createHash('sha256').update(token).digest();
  let match: Principal | undefined;
  for (const principal of config.principals) {
    if (timingSafeEqual(digest, Buffer.from(principal.tokenSha256, 'hex'))) match = principal;
  }
  return match;
}

export function materialDirectory(config: ServiceConfig, principal: Principal) {
  const identity = createHash('sha256').update(JSON.stringify(['oa-material:v1', principal.profile, principal.tokenSha256])).digest('hex');
  return join(config.stateHome, 'materials', identity);
}
