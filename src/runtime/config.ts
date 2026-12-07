import { randomUUID, createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { CliError } from './errors.js';
import { isPrivateHttpUrl } from './http-policy.js';

export interface ConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  cwd?: string;
  signal?: AbortSignal;
  /** Trusted, validated read snapshot for one invocation; never accepted from business input. */
  snapshot?: LoadedConfig;
}

type OaWorkflowTemplate = Readonly<{ workflowId: string; formId: string }>;
type OaWorkflowTemplateBinding = OaWorkflowTemplate & Readonly<{ bindingRequestId: string }>;
export type OaExpenseBinding =
  | (OaWorkflowTemplateBinding & Readonly<{ bindingVerification?: never }>)
  | (OaWorkflowTemplate & Readonly<{ bindingVerification: 'creatable-workflow'; bindingRequestId?: string }>);
export type OaTravelExpenseBinding = OaExpenseBinding;

export interface OaConnectionConfig {
  readonly provider: 'oa';
  readonly environment: 'test' | 'production';
  readonly baseUrl: string;
  readonly webBaseUrl?: string;
  readonly allowPrivateHttp?: boolean;
  readonly tenantKey: string;
  readonly corpId: string;
  readonly appKeyRef: string;
  readonly appSecretRef: string;
  readonly operatorId?: string;
  readonly workflowApprovals?: readonly OaWorkflowApprovalPolicy[];
  readonly workflowDrafts?: readonly OaWorkflowDraftPolicy[];
  readonly travelExpense?: OaTravelExpenseBinding;
  readonly homeTravelExpense?: OaExpenseBinding;
  readonly travelApplication?: OaWorkflowTemplateBinding;
}

export interface OaWorkflowDraftPolicy {
  readonly workflowId: string;
  readonly formId: string;
  readonly bindingRequestId?: string;
  readonly bindingVerification?: 'creatable-workflow';
  readonly firstSubmitNodeId?: string;
  readonly fields: readonly Readonly<{ fieldId: string; componentKey: (typeof draftFieldTypes)[number] }>[];
  readonly detailFields?: readonly Readonly<{ subFormId: string; fieldId: string; componentKey: 'Text' | 'NumberComponent' }>[];
}

export interface OaWorkflowApprovalPolicy extends OaWorkflowTemplateBinding {
  readonly nodes: readonly Readonly<{ nodeId: string; approveMenuId?: string; rejectMenuId?: string }>[];
}

const draftIdSchema = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
export const oaWorkflowApprovalPoliciesSchema = { type: 'array', minItems: 1, maxItems: 32, items: {
  type: 'object', additionalProperties: false, required: ['workflowId','formId','bindingRequestId','nodes'],
  properties: { workflowId: draftIdSchema, formId: draftIdSchema, bindingRequestId: draftIdSchema,
    nodes: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'object', additionalProperties: false, required: ['nodeId'],
      anyOf: [{ required: ['approveMenuId'], properties: { approveMenuId: draftIdSchema } }, { required: ['rejectMenuId'], properties: { rejectMenuId: draftIdSchema } }],
      properties: { nodeId: draftIdSchema, approveMenuId: draftIdSchema, rejectMenuId: draftIdSchema } } } },
} };
const draftIdPattern = new RegExp(draftIdSchema.pattern, 'u');
const draftFieldTypes = ['Text', 'TextArea', 'Textarea', 'DateComponent', 'NumberComponent', 'Money', 'RadioBox', 'CheckBox', 'Select', 'Employee', 'Department', 'Subcompany', 'FileComponent'] as const;
export function isDraftFieldType(value: unknown): value is (typeof draftFieldTypes)[number] {
  return draftFieldTypes.some(component => component === value);
}
export const oaWorkflowDraftPoliciesSchema = { type: 'array', minItems: 1, maxItems: 32, items: {
  type: 'object', additionalProperties: false, required: ['workflowId', 'formId', 'fields'],
  anyOf: [{ properties: { bindingRequestId: draftIdSchema }, required: ['bindingRequestId'] },
    { properties: { bindingVerification: { const: 'creatable-workflow' } }, required: ['bindingVerification'] }],
  properties: {
    workflowId: draftIdSchema, formId: draftIdSchema, bindingRequestId: draftIdSchema,
    bindingVerification: { const: 'creatable-workflow' }, firstSubmitNodeId: draftIdSchema,
    detailFields: { type: 'array', minItems: 1, maxItems: 32, items: {
      type: 'object', additionalProperties: false, required: ['subFormId', 'fieldId', 'componentKey'],
      properties: { subFormId: draftIdSchema, fieldId: draftIdSchema, componentKey: { enum: ['Text', 'NumberComponent'] } } } },
    fields: { type: 'array', minItems: 1, maxItems: 32, items: {
      type: 'object', additionalProperties: false, required: ['fieldId', 'componentKey'],
      properties: { fieldId: draftIdSchema, componentKey: { enum: draftFieldTypes } },
    } },
  },
} };

export type ConnectionConfig = OaConnectionConfig;

export interface ProfileConfig {
  readonly connections: Readonly<Record<string, string>>;
}

export interface HuaqingConfig {
  readonly schemaVersion: 1;
  readonly defaultProfile?: string;
  readonly profiles: Readonly<Record<string, ProfileConfig>>;
  readonly connections: Readonly<Record<string, ConnectionConfig>>;
}

export interface LoadedConfig {
  readonly path: string;
  readonly config: HuaqingConfig;
}

export interface ProfileContext {
  readonly name: string;
  readonly connections: Readonly<Record<string, {
    readonly id: string;
    readonly config: ConnectionConfig;
    readonly supported: boolean;
  }>>;
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
const reservedNames = new Set(['__proto__', 'prototype', 'constructor']);
const snapshots = new WeakSet<LoadedConfig>();

function invalid(message: string): never {
  throw new CliError('CONFIG_INVALID', message, {
    hint: '检查配置 schemaVersion、字段和凭据引用；配置中只能保存秘密引用。',
  });
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError('CANCELLED', '配置操作已取消。', { exitCode: 130 });
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid('配置字段必须为 JSON 对象。');
  }
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => reservedNames.has(key))) {
    invalid('配置包含保留字段名。');
  }
  return result;
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    invalid('配置包含不支持的字段或明文凭据。');
  }
}

function nonempty(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    invalid('配置字符串必须非空、无首尾空白和控制字符。');
  }
  return value;
}

function identifier(value: unknown, provider = false): string {
  const result = nonempty(value);
  if (!(provider ? providerPattern : identifierPattern).test(result) || reservedNames.has(result)) {
    invalid(provider ? 'Provider 名称须以小写字母开头，仅含小写字母、数字或连字符，最多 32 字符。' :
      'Profile、连接及引用名称须以字母或数字开头，仅含字母、数字、点、下划线或连字符，最多 64 字符。');
  }
  return result;
}

function credentialRef(value: unknown, platform: NodeJS.Platform): string {
  const result = nonempty(value);
  if (/^env:[a-zA-Z_][a-zA-Z0-9_]*$/.test(result)) return result;
  if (/^keyring:[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(result)) return result;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (result.startsWith('file:') && pathApi.isAbsolute(result.slice(5)) && !result.startsWith('file://')) return result;
  invalid('凭据引用必须为 env:变量名、file:绝对路径或 keyring:服务/条目。');
}

function baseUrl(value: unknown, environment: string | undefined, allowPrivateHttp = false): string {
  const input = nonempty(value);
  let url: URL;
  try { url = new URL(input); } catch { invalid('连接地址不是有效的绝对 URL。'); }
  const localTest = environment === 'test' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const privateHttp = allowPrivateHttp && isPrivateHttpUrl(input, url);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && (localTest || privateHttp)))) {
    invalid('连接地址须使用 HTTPS，且不含账号、查询参数或片段；仅本机测试或显式允许的规范点分 RFC1918 IPv4 可使用 HTTP。');
  }
  return url.href;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function parseConnection(value: unknown, platform: NodeJS.Platform): ConnectionConfig {
  const source = object(value);
  const provider = identifier(source.provider, true);
  if (provider === 'oa') {
    keys(source, ['provider', 'environment', 'baseUrl', 'webBaseUrl', 'allowPrivateHttp', 'tenantKey', 'corpId', 'appKeyRef', 'appSecretRef', 'operatorId', 'workflowApprovals', 'workflowDrafts', 'travelExpense', 'homeTravelExpense', 'travelApplication']);
    if (source.environment !== 'test' && source.environment !== 'production') invalid('OA 环境必须明确为 test 或 production。');
    if (source.allowPrivateHttp !== undefined && typeof source.allowPrivateHttp !== 'boolean') invalid('allowPrivateHttp 必须为布尔值。');
    return {
      provider,
      environment: source.environment,
      baseUrl: baseUrl(source.baseUrl, source.environment, source.allowPrivateHttp),
      ...(source.webBaseUrl === undefined ? {} : { webBaseUrl: baseUrl(source.webBaseUrl, source.environment, source.allowPrivateHttp) }),
      ...(source.allowPrivateHttp === undefined ? {} : { allowPrivateHttp: source.allowPrivateHttp }),
      tenantKey: nonempty(source.tenantKey),
      corpId: nonempty(source.corpId),
      appKeyRef: credentialRef(source.appKeyRef, platform),
      appSecretRef: credentialRef(source.appSecretRef, platform),
      ...(source.operatorId === undefined ? {} : { operatorId: nonempty(source.operatorId) }),
      ...(source.workflowApprovals === undefined ? {} : { workflowApprovals: parseWorkflowApprovals(source.workflowApprovals) }),
      ...(source.workflowDrafts === undefined ? {} : { workflowDrafts: parseWorkflowDraftPolicies(source.workflowDrafts, source.environment) }),
      ...(source.travelExpense === undefined ? {} : { travelExpense: expenseTemplateBinding(source.travelExpense, source.environment === 'test') }),
      ...(source.homeTravelExpense === undefined ? {} : { homeTravelExpense: expenseTemplateBinding(source.homeTravelExpense, source.environment === 'test') }),
      ...(source.travelApplication === undefined ? {} : { travelApplication: referenceTemplateBinding(source.travelApplication) }),
    };
  }
  invalid('OA 服务仅接受 OA 连接。');
}

function parseWorkflowDraftPolicies(value: unknown, environment: OaConnectionConfig['environment']): OaWorkflowDraftPolicy[] {
  const { minItems, maxItems } = oaWorkflowDraftPoliciesSchema;
  const fail = () => invalid('OA workflowDrafts 需要唯一流程、表单、核验单据或可发起模板核验方式，以及允许写入的字段。');
  const id = (raw: unknown): string => typeof raw === 'string' && draftIdPattern.test(raw) ? raw : fail();
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) return fail();
  const workflowIds = new Set<string>();
  return value.map(raw => {
    const entry = object(raw);
    keys(entry, Object.keys(oaWorkflowDraftPoliciesSchema.items.properties));
    const workflowId = id(entry.workflowId);
    if (workflowIds.has(workflowId)) return fail();
    workflowIds.add(workflowId);
    const fieldSchema = oaWorkflowDraftPoliciesSchema.items.properties.fields;
    if (!Array.isArray(entry.fields) || entry.fields.length < fieldSchema.minItems || entry.fields.length > fieldSchema.maxItems) return fail();
    const fieldIds = new Set<string>();
    const fields = entry.fields.map((rawField): OaWorkflowDraftPolicy['fields'][number] => {
      const field = object(rawField);
      keys(field, fieldSchema.items.required);
      const fieldId = id(field.fieldId);
      const componentKey = field.componentKey;
      if (fieldIds.has(fieldId) || !isDraftFieldType(componentKey)) return fail();
      fieldIds.add(fieldId);
      return { fieldId, componentKey };
    });
    const { bindingRequestId, bindingVerification } = entry;
    let detailFields: OaWorkflowDraftPolicy['detailFields'];
    if (entry.detailFields !== undefined) {
      const schema = oaWorkflowDraftPoliciesSchema.items.properties.detailFields;
      if (!Array.isArray(entry.detailFields) || !entry.detailFields.length || entry.detailFields.length > schema.maxItems) return fail();
      detailFields = entry.detailFields.map(raw => {
        const field = object(raw);
        keys(field, schema.items.required);
        const fieldId = id(field.fieldId), componentKey = field.componentKey;
        if (fieldIds.has(fieldId) || (componentKey !== 'Text' && componentKey !== 'NumberComponent')) return fail();
        fieldIds.add(fieldId);
        return { subFormId: id(field.subFormId), fieldId, componentKey };
      });
    }
    if (bindingVerification !== undefined && bindingVerification !== 'creatable-workflow') return fail();
    if (bindingRequestId === undefined) {
      if (environment === 'production') invalid('生产 OA 通用草稿必须配置可读参考单 bindingRequestId。');
      if (bindingVerification === undefined) return fail();
    }
    return { workflowId, formId: id(entry.formId), fields, ...(detailFields && { detailFields }),
      ...(bindingRequestId === undefined ? {} : { bindingRequestId: id(bindingRequestId) }),
      ...(bindingVerification === 'creatable-workflow' ? { bindingVerification } : {}),
      ...(entry.firstSubmitNodeId === undefined ? {} : { firstSubmitNodeId: id(entry.firstSubmitNodeId) }) };
  });
}

function parseWorkflowApprovals(raw: unknown): OaWorkflowApprovalPolicy[] {
  const fail = (): never => invalid('审批授权需要唯一流程、节点及动作对应的标准按钮 ID。');
  const id = (v: unknown): string => typeof v === 'string' && draftIdPattern.test(v) ? v : fail();
  const workflows = new Set<string>();
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) return fail();
  return raw.map(value => {
    const entry = object(value);
    keys(entry, Object.keys(oaWorkflowApprovalPoliciesSchema.items.properties));
    const { nodes, ...template } = entry;
    const binding = referenceTemplateBinding(template);
    if (workflows.has(binding.workflowId) || !Array.isArray(nodes) || !nodes.length || nodes.length > 32) return fail();
    workflows.add(binding.workflowId);
    const nodeIds = new Set<string>();
    return { ...binding, nodes: nodes.map(value => {
      const node = object(value); keys(node, ['nodeId','approveMenuId','rejectMenuId']);
      const nodeId = id(node.nodeId);
      if (nodeIds.has(nodeId) || node.approveMenuId === node.rejectMenuId) return fail();
      nodeIds.add(nodeId);
      return { nodeId, ...(node.approveMenuId === undefined ? {} : { approveMenuId: id(node.approveMenuId) }),
        ...(node.rejectMenuId === undefined ? {} : { rejectMenuId: id(node.rejectMenuId) }) };
    }) };
  });
}

function referenceTemplateBinding(value: unknown): OaWorkflowTemplateBinding {
  const source = object(value);
  keys(source, ['workflowId', 'formId', 'bindingRequestId']);
  const { workflowId, formId, bindingRequestId } = source;
  if (typeof workflowId !== 'string' || !draftIdPattern.test(workflowId) || typeof formId !== 'string' || !draftIdPattern.test(formId) ||
      typeof bindingRequestId !== 'string' || !draftIdPattern.test(bindingRequestId)) {
    invalid('出差申请模板绑定必须包含明确的十进制流程、表单及核验单据 ID。');
  }
  return { workflowId, formId, bindingRequestId };
}

function expenseTemplateBinding(value: unknown): OaWorkflowTemplateBinding;
function expenseTemplateBinding(value: unknown, allowCreatableWorkflow: boolean): OaExpenseBinding;
function expenseTemplateBinding(value: unknown, allowCreatableWorkflow = false): OaExpenseBinding {
  const source = object(value);
  keys(source, ['workflowId', 'formId', 'bindingRequestId', ...(allowCreatableWorkflow ? ['bindingVerification'] : [])]);
  const { workflowId, formId, bindingVerification, bindingRequestId } = source;
  if (typeof workflowId !== 'string' || !draftIdPattern.test(workflowId) ||
    typeof formId !== 'string' || !draftIdPattern.test(formId)) invalid('报销模板绑定必须包含明确的十进制流程及表单 ID。');
  if (bindingVerification !== undefined && bindingVerification !== 'creatable-workflow') invalid('报销模板核验方式无效。');
  if (bindingRequestId === undefined && bindingVerification === 'creatable-workflow') {
    return Object.freeze({ workflowId, formId, bindingVerification });
  }
  if (typeof bindingRequestId !== 'string' || !draftIdPattern.test(bindingRequestId)) invalid('报销模板核验单据 ID 必须为明确的十进制字符串。');
  return Object.freeze({ workflowId, formId, bindingRequestId, ...(bindingVerification === undefined ? {} : { bindingVerification }) });
}

function parseConfig(text: string, platform: NodeJS.Platform, legacyOaOnly: boolean): HuaqingConfig {
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/u, '')); } catch { invalid('配置文件不是有效 JSON。'); }
  const source = object(parsed);
  keys(source, ['schemaVersion', 'defaultProfile', 'profiles', 'connections']);
  if (source.schemaVersion !== 1) invalid('配置 schemaVersion 必须为 1。');
  const connections: Record<string, ConnectionConfig> = {};
  for (const [name, connection] of Object.entries(object(source.connections))) {
    if (legacyOaOnly && object(connection).provider !== 'oa') continue;
    connections[identifier(name)] = parseConnection(connection, platform);
  }
  const profiles: Record<string, ProfileConfig> = {};
  for (const [name, profile] of Object.entries(object(source.profiles))) {
    const profileValue = object(profile);
    keys(profileValue, ['connections']);
    const refs: Record<string, string> = {};
    for (const [provider, reference] of Object.entries(object(profileValue.connections))) {
      if (legacyOaOnly && provider !== 'oa') continue;
      const id = identifier(reference);
      if (!Object.hasOwn(connections, id)) invalid('Profile 引用了不存在的连接。');
      if (connections[id]?.provider !== provider) invalid('Profile 的 provider 与所选连接不一致。');
      refs[identifier(provider, true)] = id;
    }
    profiles[identifier(name)] = { connections: refs };
  }
  const defaultProfile = source.defaultProfile === undefined ? undefined : identifier(source.defaultProfile);
  if (defaultProfile !== undefined && !Object.hasOwn(profiles, defaultProfile)) invalid('默认 profile 不存在。');
  return deepFreeze({ schemaVersion: 1, profiles, connections, ...(defaultProfile === undefined ? {} : { defaultProfile }) });
}

export function resolveConfigPaths(options: ConfigOptions = {}): { configPath: string; configHome: string; stateHome: string } {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const home = options.homeDir ?? homedir();
  function absolute(value: string): string {
    if (!pathApi.isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value)) invalid('配置与状态目录必须为不含控制字符的绝对路径。');
    return pathApi.normalize(value);
  }
  let configHome: string;
  let stateHome: string;
  if (platform === 'darwin') {
    configHome = pathApi.join(home, 'Library', 'Application Support', 'huaqing', 'config');
    stateHome = pathApi.join(home, 'Library', 'Application Support', 'huaqing', 'state');
  } else if (platform === 'win32') {
    configHome = pathApi.join(env.APPDATA ?? pathApi.join(home, 'AppData', 'Roaming'), 'huaqing');
    stateHome = pathApi.join(env.LOCALAPPDATA ?? pathApi.join(home, 'AppData', 'Local'), 'huaqing', 'state');
  } else {
    configHome = pathApi.join(env.XDG_CONFIG_HOME ?? pathApi.join(home, '.config'), 'huaqing');
    stateHome = pathApi.join(env.XDG_STATE_HOME ?? pathApi.join(home, '.local', 'state'), 'huaqing');
  }
  configHome = absolute(env.HUAQING_CONFIG_HOME ?? configHome);
  stateHome = absolute(env.HUAQING_STATE_HOME ?? stateHome);
  const configPath = options.configPath === undefined
    ? pathApi.join(configHome, 'config.json')
    : absolute(pathApi.resolve(options.cwd ?? process.cwd(), nonempty(options.configPath)));
  return { configPath, configHome, stateHome };
}

async function readConfig(file: string, platform: NodeJS.Platform, signal?: AbortSignal, legacyOaOnly = false) {
  let handle;
  try {
    checkCancelled(signal);
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    checkCancelled(signal);
    const stat = await handle.stat();
    checkCancelled(signal);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) invalid('配置必须为不超过 1 MiB 的普通文件。');
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      checkCancelled(signal);
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_CONFIG_BYTES) invalid('配置文件超过 1 MiB。');
    checkCancelled(signal);
    const after = await handle.stat();
    checkCancelled(signal);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new CliError('CONFIG_CHANGED', '读取期间配置已被其他进程修改。', { retryable: true, hint: '等待配置修改结束后重试。' });
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { invalid('配置必须使用有效 UTF-8 编码。'); }
    return { config: parseConfig(text, platform, legacyOaOnly), text, stat };
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CliError('CONFIG_NOT_FOUND', '未找到配置文件。', { hint: '使用 --config 指定已创建的配置文件，或在配置目录中创建 config.json。' });
    }
    throw new CliError('CONFIG_READ_FAILED', '无法读取配置文件。', { hint: '检查配置文件路径、类型和当前用户的读取权限。' });
  } finally {
    await handle?.close();
  }
}

export function loadConfig(options: ConfigOptions = {}): Promise<LoadedConfig> {
  return loadConfigSnapshot(options, false);
}

/** Project only the OA connection of an old mixed CLI configuration without resolving credentials. */
export function loadLegacyOaConfig(options: ConfigOptions): Promise<LoadedConfig> {
  return loadConfigSnapshot(options, true);
}

async function loadConfigSnapshot(options: ConfigOptions, legacyOaOnly: boolean): Promise<LoadedConfig> {
  checkCancelled(options.signal);
  if (options.snapshot !== undefined) {
    if (!snapshots.has(options.snapshot)) invalid('配置快照必须来自已校验的本地配置。');
    return options.snapshot;
  }
  const { configPath } = resolveConfigPaths(options);
  const { config } = await readConfig(configPath, options.platform ?? process.platform, options.signal, legacyOaOnly);
  checkCancelled(options.signal);
  const loaded = Object.freeze({ path: configPath, config });
  snapshots.add(loaded);
  return loaded;
}

export function listProfiles(config: HuaqingConfig) {
  return deepFreeze(Object.keys(config.profiles).sort().map((name) => ({
    name,
    isDefault: name === config.defaultProfile,
    connections: { ...config.profiles[name]?.connections },
  })));
}

export function selectProfile(config: HuaqingConfig, explicit?: string): string {
  const name = explicit === undefined ? config.defaultProfile : explicit;
  if (name === undefined) {
    throw new CliError('PROFILE_REQUIRED', '需要明确选择 profile。', { hint: '使用 --profile 指定配置，或先执行 profile use。' });
  }
  if (!Object.hasOwn(config.profiles, name)) {
    throw new CliError('PROFILE_NOT_FOUND', '指定的 profile 不存在。', { hint: '运行 profile list 查看已配置的名称。' });
  }
  return name;
}

export function getProfile(config: HuaqingConfig, name: string): ProfileContext {
  const selected = selectProfile(config, name);
  const connections: Record<string, { id: string; config: ConnectionConfig; supported: boolean }> = {};
  for (const [provider, id] of Object.entries(config.profiles[selected]?.connections ?? {})) {
    const connection = config.connections[id];
    if (!connection) invalid('Profile 引用了不存在的连接。');
    connections[provider] = { id, config: connection, supported: true };
  }
  return deepFreeze({ name: selected, connections });
}

export async function saveDefaultProfile(options: ConfigOptions, name: string): Promise<LoadedConfig> {
  checkCancelled(options.signal);
  if (options.snapshot !== undefined) invalid('配置快照只支持读取操作。');
  const { configPath } = resolveConfigPaths(options);
  const lockPath = `${configPath}.lock`;
  const temporary = path.join(path.dirname(configPath), `.${path.basename(configPath)}.${randomUUID()}.tmp`);
  let lock;
  let temporaryCreated = false;
  let committed = false;
  try {
    // Only cooperating writers share this lock; compare again before replacing externally edited content.
    await loadConfig(options);
    checkCancelled(options.signal);
    lock = await open(lockPath, 'wx', 0o600);
    checkCancelled(options.signal);
    await lock.writeFile(String(process.pid));
    const original = await readConfig(configPath, options.platform ?? process.platform, options.signal);
    checkCancelled(options.signal);
    selectProfile(original.config, name);
    if ((await lstat(configPath)).isSymbolicLink()) {
      throw new CliError('CONFIG_UNSAFE_PATH', '不支持通过符号链接修改配置。', { hint: '使用 --config 明确指定真实配置文件。' });
    }
    const changed = { ...original.config, defaultProfile: name };
    checkCancelled(options.signal);
    const output = await open(temporary, 'wx', 0o600);
    temporaryCreated = true;
    try {
      checkCancelled(options.signal);
      await output.writeFile(`${JSON.stringify(changed, null, 2)}\n`, 'utf8');
      checkCancelled(options.signal);
      await output.sync();
    } finally { await output.close(); }
    const current = await readConfig(configPath, options.platform ?? process.platform, options.signal);
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    if (current.stat.ino !== original.stat.ino || current.stat.dev !== original.stat.dev || digest(current.text) !== digest(original.text)) {
      throw new CliError('CONFIG_CHANGED', '保存期间配置已被其他进程修改。', { retryable: true, hint: '重新读取配置后再执行 profile use。' });
    }
    checkCancelled(options.signal);
    await rename(temporary, configPath);
    // The replacement is committed. A signal arriving during rename or durability work cannot undo it.
    committed = true;
    temporaryCreated = false;
    if ((options.platform ?? process.platform) !== 'win32') {
      const directory = await open(path.dirname(configPath), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
    return Object.freeze({ path: configPath, config: deepFreeze(changed) });
  } catch (error) {
    if (!committed) checkCancelled(options.signal);
    if (committed) {
      throw new CliError('CONFIG_COMMIT_UNCERTAIN', '配置已替换，但持久化确认未完成。', {
        exitCode: 11, hint: '先运行 profile list 核对当前默认值，再检查目录权限与磁盘状态；不要假定修改未发生。',
      });
    }
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CliError('CONFIG_BUSY', '另一个进程正在修改配置。', { retryable: true, hint: '等待正在运行的 profile use 完成；崩溃遗留锁需要核实后再清理。' });
    }
    throw new CliError('CONFIG_WRITE_FAILED', '无法保存默认 profile。', { hint: '检查配置目录的写入权限和可用空间。' });
  } finally {
    if (temporaryCreated) await unlink(temporary).catch(() => {});
    if (lock) {
      await lock.close();
      await unlink(lockPath).catch(() => {});
    }
  }
}
