import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { Ajv } from 'ajv';
import { ProtocolError, ProtocolErrorCode, type Tool, type CallToolResult, type JSONObject } from '@modelcontextprotocol/server';
import { operations, mcpToolName, oaExecutionOperationsFor, oaTaskTitles, trackedOaWriteIds, type OperationDefinition } from '../catalog/operations.js';
import { getProfile, loadConfig, resolveConfigPaths, selectProfile, type ConfigOptions, type LoadedConfig } from '../runtime/config.js';
import { execute } from '../runtime/execute.js';
import { CliError } from '../runtime/errors.js';
import { envelopeSchema, failureEnvelope, successEnvelope, type Envelope } from '../runtime/envelope.js';
import { createFileReadPolicy, createFileWritePolicy } from '../runtime/file-read-policy.js';

export type { Tool, CallToolResult } from '@modelcontextprotocol/server';
export interface ToolExecutorOptions {
  config: ConfigOptions; profile?: string; timeoutMs?: number; tools?: readonly string[];
  allowWrite?: boolean; recoveryOperations?: readonly string[]; fileRoots?: readonly string[]; downloadRoots?: readonly string[];
}
export interface ToolExecutor {
  list(): Promise<Tool[]>;
  call(name: string, args: unknown, signal?: AbortSignal): Promise<CallToolResult>;
}

const directWriteHint = '本次写入已获授权时，同时传 execution.confirm=true 和稳定的 execution.idempotencyKey。仅预演用 execution.dryRun=true。';

function tool(definition: OperationDefinition, timeoutMs: number, downloadRoots: readonly string[], allowedOaWrites: readonly string[]): Tool {
  const remoteWrite = definition.effects.includes('remote-write');
  const execution: JSONObject = { timeoutMs: { type: 'integer', minimum: 1, maximum: timeoutMs } };
  const key = { type: 'string', minLength: 1, maxLength: 256, not: { pattern: '[\\u0000-\\u001F\\u007F]' } };
  if (definition.id === 'operations.prepare') execution.idempotencyKey = key;
  else if (definition.id === 'operations.apply') execution.confirm = { type: 'boolean' };
  else if (remoteWrite) Object.assign(execution, { confirm: { type: 'boolean' }, idempotencyKey: key, dryRun: { type: 'boolean' } });
  let description = definition.mcp?.files === 'write'
    ? `${definition.description} Choose a new file in one of these approved directories: ${JSON.stringify(downloadRoots)}.`
    : definition.description;
  if (allowedOaWrites.includes(definition.id)) description += ' ' + directWriteHint;
  const title = oaTaskTitles.get(definition.id);
  return {
    name: mcpToolName(definition.id), ...(title && { title }), description: title ? `${title}。 ${description}` : description,
    inputSchema: { type: 'object', additionalProperties: false, required: ['input'], properties: {
      input: definition.inputSchema,
      execution: { type: 'object', additionalProperties: false, properties: execution },
    } },
    outputSchema: envelopeSchema(definition.id, definition.outputSchema, allowedOaWrites),
    annotations: { readOnlyHint: definition.effects.every(effect => effect === 'read'),
      destructiveHint: remoteWrite, openWorldHint: definition.mcp?.requires !== 'none' },
  };
}

function result(envelope: Envelope, exitCode: number): CallToolResult {
  const text = JSON.stringify(envelope);
  return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text), isError: !envelope.ok,
    _meta: { 'huaqing/exitCode': exitCode } };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Both discovery and dispatch use the same explicit catalog opt-ins. */
export async function createToolExecutor(options: ToolExecutorOptions): Promise<ToolExecutor> {
  const timeoutMs = options.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) {
    throw new CliError('INVALID_TIMEOUT', 'Timeout must be an integer from 1 to 300000 milliseconds.');
  }
  if (options.allowWrite !== undefined && typeof options.allowWrite !== 'boolean') throw new CliError('MCP_OPTIONS_INVALID', 'MCP write access must be explicitly configured.');
  const allowWrite = options.allowWrite === true;
  const requestedTools = options.tools === undefined ? undefined : Array.isArray(options.tools) ? [...options.tools] : options.tools;
  const configOptions = options.config;
  const env = Object.freeze({ ...(configOptions.env ?? process.env) });
  const config: ConfigOptions = { ...configOptions, env, homeDir: configOptions.homeDir ?? homedir(), cwd: configOptions.cwd ?? process.cwd() };
  config.configPath = resolveConfigPaths(config).configPath;
  const explicitProfile = options.profile ?? env.HUAQING_PROFILE;
  const [fileReadPolicy, fileWritePolicy] = await Promise.all([
    createFileReadPolicy(options.fileRoots ?? []), createFileWritePolicy(options.downloadRoots ?? []),
  ]);
  const configuredRecovery = options.recoveryOperations ?? [];
  if (configuredRecovery.some(id => !trackedOaWriteIds.includes(id))) {
    throw new CliError('MCP_TOOL_SELECTION_INVALID', 'The OA recovery operation selection is invalid.');
  }
  const recoveryTool = (id: string) => id === 'operations.status' || id === 'operations.reconcile';
  const definitions = operations.filter(definition => definition.mcp !== undefined);
  const enabled = definitions.filter(definition => (!definition.mcp?.write || allowWrite || (configuredRecovery.length > 0 && recoveryTool(definition.id))) &&
    (definition.mcp?.files !== 'read' || fileReadPolicy.hasRoots) &&
    (definition.mcp?.files !== 'write' || fileWritePolicy.roots.length > 0));
  if (requestedTools !== undefined && (!Array.isArray(requestedTools) || requestedTools.length === 0 ||
      new Set(requestedTools).size !== requestedTools.length ||
      requestedTools.some(id => !enabled.some(definition => definition.id === id)))) {
    throw new CliError('MCP_TOOL_SELECTION_INVALID', 'The MCP tool selection is invalid.');
  }
  const selected = new Set(requestedTools ?? enabled.map(definition => definition.id));
  const trackedIds = trackedOaWriteIds.filter(id => selected.has(id));
  const allowedOaWrites = new Set(trackedIds);
  const recovery = new Set([...trackedIds, ...configuredRecovery]);
  const scopedExecutions = new Map(oaExecutionOperationsFor(allowedOaWrites)
    .filter(definition => !recoveryTool(definition.id)).map(definition => [definition.id, definition]));
  for (const definition of oaExecutionOperationsFor(recovery)) {
    if (recoveryTool(definition.id)) scopedExecutions.set(definition.id, definition);
  }
  const entries = enabled.flatMap(definition => {
    if (!selected.has(definition.id)) return [];
    const projected = definition.id.startsWith('operations.') ? scopedExecutions.get(definition.id) : definition;
    return projected ? [{ definition: projected, tool: tool(projected, timeoutMs, fileWritePolicy.roots, recoveryTool(projected.id) ? [...recovery] : trackedIds) }] : [];
  });
  let initial: LoadedConfig | undefined;
  try { initial = await loadConfig(config); }
  catch (error) { if (!(error instanceof CliError) || error.code !== 'CONFIG_NOT_FOUND' || explicitProfile !== undefined) throw error; }
  const profile = initial ? selectProfile(initial.config, explicitProfile) : undefined;
  const ajv = new Ajv({ allErrors: true, strict: true });
  async function available(signal?: AbortSignal) {
    let snapshot: LoadedConfig | undefined;
    try { snapshot = await loadConfig({ ...config, ...(signal === undefined ? {} : { signal }) }); }
    catch (error) { if (!(error instanceof CliError) || error.code !== 'CONFIG_NOT_FOUND') throw error; }
    const connections = snapshot && profile ? getProfile(snapshot.config, profile).connections : {};
    return { snapshot, entries: entries.filter(entry => {
      const provider = entry.definition.mcp!.requires;
      return provider === 'none' || connections[provider]?.config.provider === provider;
    }) };
  }
  return {
    async list() { return (await available()).entries.map(entry => structuredClone(entry.tool)); },
    async call(name, args, signal) {
      const entry = entries.find(candidate => candidate.tool.name === name);
      if (!entry) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The requested tool is unavailable.');
      const effectiveWrites = recoveryTool(entry.definition.id) ? recovery : allowedOaWrites;
      const requestId = randomUUID();
      const requested = record(args) && record(args.execution) ? args.execution.timeoutMs : undefined;
      const budgetMs = typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= 1
        ? Math.min(requested, timeoutMs) : timeoutMs;
      const controller = new AbortController();
      const deadline = performance.now() + budgetMs;
      let reason: CliError | undefined;
      function abort(failure: CliError): void {
        if (controller.signal.aborted) return;
        reason = failure;
        controller.abort();
      }
      const remoteWrite = entry.definition.effects.includes('remote-write') || entry.definition.effects.includes('auth-session-write') || entry.definition.metered === true;
      const preserveKnownResult = entry.definition.effects.some(effect => effect !== 'read') || entry.definition.metered === true;
      const expire = () => abort(new CliError('TIMEOUT', 'The command deadline was exceeded.', { exitCode: 5, retryable: !remoteWrite }));
      const cancel = () => abort(new CliError('CANCELLED', 'The command was cancelled.', { exitCode: 130 }));
      function check(): void {
        if (performance.now() >= deadline) expire();
        if (controller.signal.aborted) throw reason;
      }
      const timer = setTimeout(expire, budgetMs);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        check();
        const current = await available(controller.signal);
        check();
        if (!current.entries.includes(entry)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The requested tool is unavailable.');
        if (!ajv.compile(entry.tool.inputSchema)(args)) throw new CliError('INVALID_INPUT', 'Input does not match the tool schema.');
        const input = (args as { input: Record<string, unknown> }).input;
        const { timeoutMs: _timeoutMs, ...execution } = (args as { execution?: Record<string, unknown> }).execution ?? {};
        const data = await execute(entry.definition.id, input, { config: { ...config,
          ...(current.snapshot === undefined ? {} : { snapshot: current.snapshot }) },
          ...(profile === undefined ? {} : { profile }),
          signal: controller.signal, timeoutMs: budgetMs, fileReadPolicy, fileWritePolicy, allowedOaWrites: effectiveWrites,
          ...(Object.keys(execution).length ? { execution } : {}) });
        // Committed writes and already received metered results must survive a late outer deadline.
        if (!preserveKnownResult) check();
        return result(successEnvelope(entry.definition.id, data, requestId), 0);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        const observed = error instanceof CliError && error.code === 'CANCELLED' && reason ? reason : error;
        const failure = failureEnvelope(entry.definition.id, observed, requestId, [...effectiveWrites]);
        if (allowedOaWrites.has(entry.definition.id) &&
            ['CONFIRMATION_REQUIRED', 'IDEMPOTENCY_KEY_REQUIRED'].includes(failure.envelope.error.code)) {
          failure.envelope.error.hint = directWriteHint;
        }
        return result(failure.envelope, failure.exitCode);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    },
  };
}
