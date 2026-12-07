import { Ajv } from 'ajv';
import { findOperation, operations, mcpToolName, trackedOaWriteIds } from '../catalog/operations.js';
import { legacyExpenseReadHandlers, legacyExpenseWriteHandlers } from '../compat/oa-expense/registry.js';
import type { ExecutionLocator } from './write-execution.js';
import { CliError } from './errors.js';
import { version } from './version.js';
import { loadConfig, listProfiles, getProfile, selectProfile, saveDefaultProfile, resolveConfigPaths } from './config.js';
import type { ConfigOptions } from './config.js';
import type { FileReadPolicy, FileWritePolicy } from './file-read-policy.js';
import { resolveRawRoute } from '../catalog/raw.js';
import { inputIssueHint, schemaInputIssues } from './input-issues.js';

export interface ExecutionContext {
  config: ConfigOptions;
  profile?: string;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Internal business-file authority fixed by the MCP launcher, never supplied by tool arguments. */
  fileReadPolicy?: FileReadPolicy;
  fileWritePolicy?: FileWritePolicy;
  /** Tracked OA business operations granted by the current MCP launcher. */
  allowedOaWrites?: ReadonlySet<string>;
  execution?: { confirm?: boolean; idempotencyKey?: string; dryRun?: boolean };
}

const ajv = new Ajv({ allErrors: true, strict: true });

type Handler = (input: Record<string, unknown>, context: ExecutionContext) => Promise<unknown>;
type OaWriteHandler = (action: 'direct' | 'prepare' | 'apply' | 'reconcile', input: unknown,
  context: ExecutionContext, executionId?: string) => Promise<unknown>;
const oaWriteHandlers = new Map<string, OaWriteHandler>(Object.entries({
  ...legacyExpenseWriteHandlers,
  ...Object.fromEntries((['approve','reject'] as const).map(decision => ['oa.workflow.request.' + decision,
    async (...args: Parameters<OaWriteHandler>) => {
      const { runWorkflowDecision } = await import('../providers/oa/workflow-decision.js');
      return runWorkflowDecision(decision, ...args);
    }])),
  'oa.workflow.draft.submit': async (...args: Parameters<OaWriteHandler>) => {
    const { runWorkflowDraftSubmit } = await import('../providers/oa/workflow-draft-submit.js');
    return runWorkflowDraftSubmit(...args);
  },
  'oa.workflow.draft.create': async (...args: Parameters<OaWriteHandler>) => {
    const { runWorkflowDraftCreate } = await import('../providers/oa/workflow-draft.js');
    return runWorkflowDraftCreate(...args);
  },
  'oa.workflow.travel.application.draft': async (...args: Parameters<OaWriteHandler>) => {
    const { runTravelApplicationDraft } = await import('../providers/oa/travel-application.js');
    return runTravelApplicationDraft(...args);
  },
  'oa.workflow.form.fill': async (...args: Parameters<OaWriteHandler>) => {
    const { runWorkflowFormFill } = await import('../providers/oa/workflow-form-fill.js');
    return runWorkflowFormFill(...args);
  },
  'oa.file.upload': async (...args: Parameters<OaWriteHandler>) => {
    const { runOaFileUpload } = await import('../providers/oa/file-upload.js');
    return runOaFileUpload(...args);
  },
  'oa.invoice.upload': async (...args: Parameters<OaWriteHandler>) => {
    const { runInvoiceUpload } = await import('../providers/oa/invoice-atoms.js');
    return runInvoiceUpload(...args);
  },
  'oa.invoice.recognize': async (...args: Parameters<OaWriteHandler>) => {
    const { runInvoiceRecognize } = await import('../providers/oa/invoice-atoms.js');
    return runInvoiceRecognize(...args);
  },
}));

async function oaAuthAtom(action: 'get-code' | 'token' | 'refresh', context: ExecutionContext) {
  const { runOaAuthAtom } = await import('../providers/oa/session.js');
  return runOaAuthAtom(action, context);
}

async function providerAuth(action: 'login' | 'status' | 'logout', context: ExecutionContext): Promise<unknown> {
  const { runOaAuth } = await import('../providers/oa/session.js');
  return runOaAuth(action, context);
}

function permittedOaWrite(operation: string, context: ExecutionContext) {
  if (context.allowedOaWrites && !context.allowedOaWrites.has(operation)) return undefined;
  return oaWriteHandlers.get(operation);
}

async function routeRecordedWrite(action: 'apply' | 'reconcile', input: Record<string, unknown>, context: ExecutionContext) {
  if (context.execution?.dryRun) throw new CliError('INVALID_INPUT', 'Use dry-run on the original write command.', { exitCode: 2 });
  if (action === 'apply' && context.execution?.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Confirm the prepared write explicitly.', { exitCode: 10 });
  }
  const { executionId, ...business } = input;
  const { resolveOaWriteRecord } = await import('../providers/oa/session.js');
  const route = await resolveOaWriteRecord(executionId as string, context);
  const handler = permittedOaWrite(route.operation, context);
  if (!handler) throw new CliError('EXECUTION_NOT_FOUND', 'No execution exists in the current OA application and operator scope.', { exitCode: 6 });
  const definition = findOperation(route.operation);
  if (!definition || !ajv.compile(definition.inputSchema)(business)) {
    throw new CliError('EXECUTION_NOT_FOUND', 'The execution does not match the supplied operation input.', { exitCode: 6 });
  }
  return handler(action, business, {
    ...context, config: route.config, timeoutMs: route.timeoutMs,
  }, executionId as string);
}

async function oaIdentity(action: 'show' | 'verify', context: ExecutionContext): Promise<unknown> {
  const { runOaIdentity } = await import('../providers/oa/identity.js');
  return runOaIdentity(action, context);
}

const handlers: Record<string, Handler> = {
  'oa.workflow.form.candidates': async (input, context) => {
    const { runDirectoryCandidates } = await import('../providers/oa/workflow-directory.js');
    return runDirectoryCandidates(input as unknown as Parameters<typeof runDirectoryCandidates>[0], context);
  },
  'oa.workflow.request.decision.options': async (input, context) => {
    const { runDecisionOptions } = await import('../providers/oa/workflow-decision.js');
    return runDecisionOptions(input as unknown as Parameters<typeof runDecisionOptions>[0], context);
  },
  'oa.workflow.draft.routes': async (input, context) => {
    const { runWorkflowDraftRoutes } = await import('../providers/oa/workflow-draft-submit.js');
    return runWorkflowDraftRoutes(input as unknown as Parameters<typeof runWorkflowDraftRoutes>[0], context);
  },
  'api.raw': async (input, context) => { const { runRawRequest } = await import('./raw.js'); return runRawRequest(input, context, execute); },
  'state.inspect': async (_input, context) => { const { runStateInspect } = await import('./state-maintenance.js'); return runStateInspect(context); },
  'state.backup': async (input, context) => { const { runStateBackup } = await import('./state-maintenance.js'); return runStateBackup(input, context); },
  'state.migrate': async (input, context) => { const { runStateMigrate } = await import('./state-maintenance.js'); return runStateMigrate(input, context); },
  'oa.invoice.query': async (input, context) => {
    const { runOaInvoiceQuery } = await import('../providers/oa/invoice.js');
    return runOaInvoiceQuery(input as unknown as Parameters<typeof runOaInvoiceQuery>[0], context);
  },
  'oa.invoice.inspect': async (input, context) => {
    const { runOaInvoiceInspect } = await import('../providers/oa/invoice.js');
    return runOaInvoiceInspect(input as unknown as Parameters<typeof runOaInvoiceInspect>[0], context);
  },
  'oa.invoice.match': async (input, context) => {
    const { runOaInvoiceMatch } = await import('../providers/oa/invoice-eligibility.js');
    return runOaInvoiceMatch(input as unknown as Parameters<typeof runOaInvoiceMatch>[0], context);
  },
  'oa.invoice.materials.check': async (input, context) => {
    const { checkInvoiceMaterials } = await import('../providers/oa/invoice-materials.js');
    return checkInvoiceMaterials(input, { signal: context.signal, fileReadPolicy: context.fileReadPolicy });
  },
  'oa.file.inspect': async (input, context) => {
    const { inspectOaFiles } = await import('../providers/oa/file-inspect.js');
    return inspectOaFiles(input.paths as string[], { signal: context.signal, fileReadPolicy: context.fileReadPolicy });
  },
  'oa.file.info': async (input, context) => {
    const { runOaFileInfo } = await import('../providers/oa/file-read.js');
    return runOaFileInfo(input as Parameters<typeof runOaFileInfo>[0], context);
  },
  'oa.file.preview': async (input, context) => {
    const { runOaFilePreview } = await import('../providers/oa/file-preview.js');
    return runOaFilePreview(input, context);
  },
  'oa.file.download': async (input, context) => {
    const { runOaFileDownload } = await import('../providers/oa/file-read.js');
    return runOaFileDownload(input as Parameters<typeof runOaFileDownload>[0], context);
  },
  'oa.city.search': async input => {
    const { searchHomeCities } = await import('../providers/oa/home-city.js');
    return searchHomeCities(input as unknown as Parameters<typeof searchHomeCities>[0]);
  },
  ...legacyExpenseReadHandlers,
  ...Object.fromEntries([...oaWriteHandlers].map(([operation, handler]) => [operation,
    (input: Record<string, unknown>, context: ExecutionContext) => handler('direct', input, context)])),
  'operations.prepare': async (input, context) => {
    const { operation, ...business } = input;
    const handler = typeof operation === 'string' ? permittedOaWrite(operation, context) : undefined;
    if (!handler) {
      throw new CliError('CAPABILITY_UNAVAILABLE', 'This operation does not support preparation.', { exitCode: 6 });
    }
    return handler('prepare', business, context);
  },
  'operations.apply': (input, context) => routeRecordedWrite('apply', input, context),
  'operations.status': async (input, context) => {
    const { readOaExecutionStatus } = await import('../providers/oa/execution-status.js');
    const record = await readOaExecutionStatus(input as ExecutionLocator, context);
    if (!permittedOaWrite(record.operation, context)) {
      throw new CliError('EXECUTION_NOT_FOUND', 'No execution exists in the current OA configuration and operator scope.', { exitCode: 6 });
    }
    return record;
  },
  'operations.reconcile': (input, context) => routeRecordedWrite('reconcile', input, context),
  'skills.list': async () => {
    const { listSkills } = await import('../skills/bundle.js');
    return listSkills();
  },
  'skills.export': async (input, context) => {
    const { exportSkills } = await import('../skills/bundle.js');
    return exportSkills({ skill: input.skill as import('../skills/bundle.js').SkillExportId, targetDir: input.targetDir as string, signal: context.signal });
  },
  'system.info': async () => ({ version, node: process.version, platform: process.platform, arch: process.arch }),
  'system.doctor': async (input, context) => {
    if (input.live === true) {
      const { runOaDoctor } = await import('../providers/oa/workflow.js');
      return { version, node: process.version, ...await runOaDoctor(context) };
    }
    const paths = resolveConfigPaths(context.config);
    try {
      const { config } = await loadConfig(context.config);
      return { version, node: process.version, paths, configuration: 'valid', profiles: listProfiles(config), remoteVerified: false };
    } catch (error) {
      if (error instanceof CliError && error.code === 'CONFIG_NOT_FOUND') {
        return { version, node: process.version, paths, configuration: 'missing', profiles: [], remoteVerified: false };
      }
      throw error;
    }
  },
  'profile.list': async (_input, context) => {
    const { config } = await loadConfig(context.config);
    return { profiles: listProfiles(config) };
  },
  'profile.show': async (input, context) => {
    if (input.name !== undefined && context.profile !== undefined && input.name !== context.profile) {
      throw new CliError('PROFILE_CONFLICT', 'The profile name conflicts with --profile or HUAQING_PROFILE.');
    }
    const { config } = await loadConfig(context.config);
    const name = selectProfile(config, (input.name as string | undefined) ?? context.profile);
    return getProfile(config, name);
  },
  'profile.use': async (input, context) => {
    await saveDefaultProfile(context.config, input.name as string);
    return { defaultProfile: input.name };
  },
  'auth.login': (_input, context) => providerAuth('login', context),
  'auth.status': (_input, context) => providerAuth('status', context),
  'auth.logout': (_input, context) => providerAuth('logout', context),
  'oa.auth.code.issue': (_input, context) => oaAuthAtom('get-code', context),
  'oa.auth.token': (_input, context) => oaAuthAtom('token', context),
  'oa.auth.refresh': (_input, context) => oaAuthAtom('refresh', context),
  'oa.person.resolve': async (input, context) => {
    const { runOaPersonResolve } = await import('../providers/oa/identity.js');
    return runOaPersonResolve(input, context);
  },
  'oa.identity.show': (_input, context) => oaIdentity('show', context),
  'oa.identity.verify': (_input, context) => oaIdentity('verify', context),
  'oa.workflow.todo': async (input, context) => {
    const { runOaWorkflowTodo } = await import('../providers/oa/workflow.js');
    return runOaWorkflowTodo(input, context);
  },
  'oa.workflow.todo.count': async (input, context) => {
    const { runOaWorkflowTodoCount } = await import('../providers/oa/workflow.js');
    return runOaWorkflowTodoCount(input, context);
  },
  'oa.workflow.detail': async (input, context) => {
    const { runOaWorkflowDetail } = await import('../providers/oa/workflow.js');
    return runOaWorkflowDetail(input as Parameters<typeof runOaWorkflowDetail>[0], context);
  },
  'oa.workflow.form.options': async (input, context) => {
    const { runWorkflowFieldOptions } = await import('../providers/oa/workflow-field-options.js');
    return runWorkflowFieldOptions(input as Parameters<typeof runWorkflowFieldOptions>[0], context);
  },
  'oa.workflow.request.get': async (input, context) => {
    const { runOaWorkflowCoreDetail } = await import('../providers/oa/workflow.js');
    return runOaWorkflowCoreDetail(input as unknown as Parameters<typeof runOaWorkflowCoreDetail>[0], context);
  },
  'oa.workflow.request.actions': async (input, context) => {
    const { runWorkflowActions } = await import('../providers/oa/workflow-actions.js');
    return runWorkflowActions(input as Parameters<typeof runWorkflowActions>[0], context);
  },
  ...Object.fromEntries((['mine', 'handled', 'all'] as const).map(kind => [`oa.workflow.request.list.${kind}`,
    async (input: Record<string, unknown>, context: ExecutionContext) => {
      const { runOaWorkflowRequestList } = await import('../providers/oa/workflow.js');
      return runOaWorkflowRequestList(kind, input, context);
    }])),
  'oa.workflow.request.logs': async (input, context) => {
    const { runOaWorkflowRequestLogs } = await import('../providers/oa/workflow.js');
    return runOaWorkflowRequestLogs(input as unknown as Parameters<typeof runOaWorkflowRequestLogs>[0], context);
  },
  'oa.workflow.draft.inspect': async (input, context) => {
    const { runOaWorkflowDraftInspect } = await import('../providers/oa/workflow.js');
    return runOaWorkflowDraftInspect(input as unknown as Parameters<typeof runOaWorkflowDraftInspect>[0], context);
  },
  'oa.workflow.draft.list': async (_input, context) => {
    const { readOaLocalDraftCandidates } = await import('../providers/oa/execution-status.js');
    return readOaLocalDraftCandidates(context);
  },
  'oa.workflow.approval.data.list': async (input, context) => {
    const { runOaApprovalDataList } = await import('../providers/oa/workflow-approval-data.js');
    return runOaApprovalDataList(input, context);
  },
  'oa.workflow.approval.data.get': async (input, context) => {
    const { runOaApprovalDataGet } = await import('../providers/oa/workflow-approval-data.js');
    return runOaApprovalDataGet(input, context);
  },
  'oa.workflow.approval.data.batch.get': async (input, context) => {
    const { runOaApprovalDataBatch } = await import('../providers/oa/workflow-approval-data.js');
    return runOaApprovalDataBatch(input, context);
  },
  'oa.workflow.form.context': async (input, context) => {
    const { readOaWorkflowFormContext } = await import('../providers/oa/workflow-form-context.js');
    return readOaWorkflowFormContext(input as Parameters<typeof readOaWorkflowFormContext>[0], context);
  },
  'oa.workflow.form.info': async (input, context) => {
    const { readOaWorkflowFormInfo } = await import('../providers/oa/workflow-form-info.js');
    return readOaWorkflowFormInfo(input, context);
  },
  'oa.workflow.fields': async (input, context) => {
    const { readOaFormFields } = await import('../providers/oa/form.js');
    return readOaFormFields({ formId: input.formId as string }, context);
  },
  'oa.workflow.search': async (input, context) => {
    const { searchOaWorkflows } = await import('../providers/oa/workflow-resolve-form.js');
    return searchOaWorkflows(input as Parameters<typeof searchOaWorkflows>[0], context);
  },
  'oa.workflow.form.resolve': async (input, context) => {
    const { resolveOaWorkflowForm } = await import('../providers/oa/workflow-resolve-form.js');
    return resolveOaWorkflowForm(input as Parameters<typeof resolveOaWorkflowForm>[0], context);
  },
};

export function assertRegistry(compileSchemas = true): void {
  const ids = operations.map(op => op.id);
  const commands = operations.map(op => op.command.join(' '));
  if (new Set(ids).size !== ids.length || new Set(commands).size !== commands.length) throw new Error('Duplicate operation identity');
  if (ids.some(id => !handlers[id]) || Object.keys(handlers).some(id => !ids.includes(id))) throw new Error('Operation handler/catalog drift');
  if (trackedOaWriteIds.length !== oaWriteHandlers.size || trackedOaWriteIds.some(id => !oaWriteHandlers.has(id))) {
    throw new Error('Tracked OA write handler/catalog drift');
  }
  const mcp = operations.filter(operation => operation.mcp !== undefined);
  if (mcp.some(operation => operation.mcp?.files === 'write' && (operation.id !== 'oa.file.download' ||
      operation.mcp.write === true || operation.effects.length !== 2 ||
      !operation.effects.includes('read') || !operation.effects.includes('local-file-write')))) {
    throw new Error('MCP download roots may only authorize the registered local OA download');
  }
  if (mcp.some(operation => operation.mcp?.write !== true && operation.mcp?.files !== 'write' &&
      (operation.effects.length !== 1 || operation.effects[0] !== 'read'))) {
    throw new Error('MCP side effects require an explicit catalog write opt-in');
  }
  if (mcp.some(operation => operation.mcp?.write === true &&
      operation.effects.some(effect => !['read', 'local-state-write', 'remote-write'].includes(effect)))) {
    throw new Error('Only registered business writes and recovery may be exposed through MCP write opt-in');
  }
  if (new Set(mcp.map(operation => mcpToolName(operation.id))).size !== mcp.length) {
    throw new Error('Duplicate MCP tool identity');
  }
  if (compileSchemas) {
    for (const operation of operations) {
      ajv.compile(operation.inputSchema);
      ajv.compile(operation.outputSchema);
    }
  }
}
assertRegistry(false);

export async function execute(id: string, input: Record<string, unknown>, context: ExecutionContext): Promise<unknown> {
  const definition = findOperation(id);
  const handler = handlers[id];
  if (!definition || !handler) {
    throw new CliError('CAPABILITY_UNAVAILABLE', 'This operation is not implemented in this release.', { exitCode: 6, hint: 'Use huaqing commands list to discover available operations.' });
  }
  if (id === 'api.raw') resolveRawRoute(input);
  if (id === 'operations.status' && context.execution?.idempotencyKey !== undefined) {
    if (Object.hasOwn(input, 'idempotencyKey')) throw new CliError('INPUT_CONFLICT', 'The status key was supplied through both input and execution options.', { exitCode: 2 });
    input = { ...input, idempotencyKey: context.execution.idempotencyKey };
  }
  // Ajv caches by schema object. Compile both sides before a handler can perform a write.
  const validateInput = ajv.compile(definition.inputSchema);
  const validateOutput = ajv.compile(definition.outputSchema);
  if (!validateInput(input)) {
    const details = schemaInputIssues(validateInput.errors, definition.inputSchema);
    throw new CliError('INVALID_INPUT', 'Input does not match the operation schema.', {
      hint: inputIssueHint(details) ?? `Run huaqing schema ${id}.`, details,
    });
  }
  if (context.execution) {
    const options = context.execution;
    if (typeof options !== 'object' || Object.keys(options).some(key => !['confirm', 'idempotencyKey', 'dryRun'].includes(key))
      || (options.confirm !== undefined && typeof options.confirm !== 'boolean')
      || (options.dryRun !== undefined && typeof options.dryRun !== 'boolean')
      || (options.idempotencyKey !== undefined && (typeof options.idempotencyKey !== 'string' || !options.idempotencyKey
        || Buffer.byteLength(options.idempotencyKey) > 256 || /[\u0000-\u001f\u007f]/u.test(options.idempotencyKey)))) {
      throw new CliError('INVALID_EXECUTION_OPTIONS', 'Execution options are invalid.', { exitCode: 2 });
    }
    const statusKey = id === 'operations.status' && Object.keys(options).every(key => key === 'idempotencyKey');
    if (Object.keys(options).length && !statusKey && !oaWriteHandlers.has(id) && !['operations.prepare', 'operations.apply', 'operations.reconcile'].includes(id)) {
      throw new CliError('INVALID_EXECUTION_OPTIONS', 'This operation does not accept write execution options.', { exitCode: 2 });
    }
  }
  if (context.signal.aborted) throw new CliError('CANCELLED', 'The command was cancelled.', { exitCode: 130 });
  const result = await handler(input, context);
  if (!validateOutput(result)) throw new CliError('OUTPUT_SCHEMA_MISMATCH', 'The operation returned an invalid result.', { exitCode: 70 });
  return result;
}
