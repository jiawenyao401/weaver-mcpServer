import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { requireOaOperatorId } from './person.js';
import type { VerifiedOaOperator } from './identity.js';
import { snapshotOaDocuments, validateOaAttachmentPaths, validateOaDocumentPaths, OaAttachmentUploader, type OaAttachmentSnapshot } from './attachments.js';
import { createOaWorkflowDraft } from './workflow.js';
import { assertExpenseWorkflowInScope } from './specialized-templates.js';
import { oaFormUrl, oaWorkflowWriteReceipt, type OaWorkflowWriteReceipt } from './form-url.js';

const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
export type OaDraftAction = 'prepare' | 'apply' | 'direct' | 'reconcile';
export interface OaDraftBinding { workflowId: string; formId: string; bindingRequestId?: string }
export interface OaDraftInput { materials: readonly { path: string; sha256?: string; kind?: 'invoice' | 'support' }[] }
export interface OaDraftContext { environment: 'test' | 'production'; origin: string; operatorId: string; uiVisibilityVerified: false }
export const oaDraftContextSchema = { type: 'object', additionalProperties: false,
  required: ['environment', 'origin', 'operatorId', 'uiVisibilityVerified'], properties: {
    environment: { enum: ['test', 'production'] }, origin: { type: 'string', maxLength: 2048 },
    operatorId: { type: 'string', pattern: '^[1-9][0-9]{0,127}$' }, uiVisibilityVerified: { const: false },
  } };
/** An API readback does not establish that the same object is visible in a browser's draft list. */
export function oaDraftContext(profile: Omit<OaProfile, 'env'>): OaDraftContext {
  return { environment: profile.connection.environment, origin: new URL(profile.connection.baseUrl).origin,
    operatorId: requireOaOperatorId(profile.connection.operatorId), uiVisibilityVerified: false };
}
export interface OaDraftMaterialization<Observation> {
  form: object;
  verifyCreatePermission?: true;
  verifySaved(raw: unknown, requestId: string): Observation | Promise<Observation>;
}
export interface OaDraftPlan<Observation> {
  target: OaDraftBinding;
  operator: VerifiedOaOperator;
  fingerprint: string;
  materialize(fileIds: readonly string[], preparedAt?: number): OaDraftMaterialization<Observation>;
}
/** Fixed adapters own business fields, live metadata and exact readback; this module owns dispatch and recovery. */
export interface OaDraftDefinition<Input extends OaDraftInput, Observation> {
  operation: string;
  contract: string;
  /** Preserve established error codes for existing adapters. */
  errorPrefix?: 'OA_EXPENSE';
  /** Prior contracts are reconstructable for cached results and read-only recovery. */
  legacyContract?: string | readonly string[];
  validateCurrentInput?(input: Input): void;
  /** New writes may enforce stricter routing without preventing historical cached results or read-only recovery. */
  validateWriteInput?(input: Input): void;
  binding(profile: Omit<OaProfile, 'env'>): Pick<OaDraftBinding, 'workflowId'>;
  /** Old executions can identify a workflow by its deployment configuration instead of its ID alone. */
  legacyBinding?(profile: Omit<OaProfile, 'env'>, contractVersion: string): Pick<OaDraftBinding, 'workflowId'> | undefined;
  /** A prior contract whose prepared writes still use the original, fully supported write path. */
  previousWriteContract?: string;
  prepare(client: OaClient, input: Input, contractVersion: string): Promise<OaDraftPlan<Observation>>;
}
export interface OaDraftResult<Observation> {
  draftSaved: boolean;
  execution: PublicExecutionSummary | null; requestId: string | null; formUrl: string | null;
  receipt: OaWorkflowWriteReceipt | null;
  readback: 'not-run' | 'live' | 'cached'; observation: Observation | null;
  dryRun: boolean; oaContext: OaDraftContext | null;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** A reference proves the exact workflow/form pair, never ownership or authority to modify that reference. */
export function assertDraftReference(response: unknown, target: OaDraftBinding & { bindingRequestId: string }, errorCode = 'OA_WORKFLOW_DRAFT_BINDING_MISMATCH') {
  const data = object(response) && object(response.data) ? response.data : {};
  const base = object(data.workflowBaseInfo) ? data.workflowBaseInfo : {};
  const form = object(data.formData) ? data.formData : {};
  const nested = object(form.form) ? form.form : {};
  const forms = [form.formId, nested.id].filter(value => value !== null && value !== undefined);
  const requests = [base.requestId, data.requestId].filter(value => value !== null && value !== undefined);
  if (!requests.length || requests.some(value => value !== target.bindingRequestId) || base.workflowId !== target.workflowId
    || !forms.length || forms.some(value => value !== target.formId)) {
    throw new CliError(errorCode, 'The reference request does not prove the configured workflow and form pair.', { exitCode: 6 });
  }
  return form;
}
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function missing(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No draft execution exists in this configuration and operator scope.', { exitCode: 6 }); }
function digest(input: OaDraftInput, files: readonly OaAttachmentSnapshot[], target: Pick<OaDraftBinding, 'workflowId'>, planFingerprint: string, contract: string): string {
  // Retain the exact travel v1/v2 persisted hash layout; other contracts are isolated by their fixed marker and operation.
  return hashWriteInput({ contract, input, files: files.map(({ path, name, byteLength, sha256 }) => ({ path, name, byteLength, sha256 })), target, planFingerprint });
}
function attachmentStep(index: number, file: OaAttachmentSnapshot): string { return `attachment.${index}.${file.sha256}`; }
function requestIdOf(summary: PublicExecutionSummary): string | null {
  const values = [summary.objectId, summary.steps.find(step => step.stepId === 'create-draft')?.objectId].filter(value => value != null);
  if (!values.length) return null;
  if (!values.every(id) || new Set(values).size !== 1) throw new RecoveryError(summary);
  return values[0]!;
}
function result<Observation>(execution: PublicExecutionSummary | null, readback: OaDraftResult<Observation>['readback'],
  observation: Observation | null, profile?: Omit<OaProfile, 'env'>, dryRun = false, showLink = readback !== 'not-run'): OaDraftResult<Observation> {
  const requestId = execution ? requestIdOf(execution) : null;
  const formUrl = oaFormUrl(profile?.connection, showLink ? requestId : null);
  const draftSaved = readback !== 'not-run';
  return { draftSaved, execution, requestId, formUrl,
    receipt: oaWorkflowWriteReceipt(requestId, draftSaved ? 'draft-saved' : null, formUrl, execution),
    readback, observation, dryRun, oaContext: profile ? oaDraftContext(profile) : null };
}

/** Shared incomplete-draft lifecycle. A contract can never resume, submit, or reinterpret a different operation. */
export async function runOaDraft<Input extends OaDraftInput, Observation>(definition: OaDraftDefinition<Input, Observation>, action: OaDraftAction,
  input: Input, context: ExecutionContext, executionId?: string): Promise<OaDraftResult<Observation>> {
  const { operation, contract, legacyContract, errorPrefix = 'OA_WORKFLOW_DRAFT' } = definition;
  const execution = context.execution ?? {};
  const invoicePaths = input.materials.filter(material => material.kind === 'invoice').map(material => material.path);
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', `Use dry-run only with ${operation}.`, { exitCode: 2 });
    definition.validateWriteInput?.(input);
    definition.validateCurrentInput?.(input);
    validateOaAttachmentPaths(invoicePaths);
    validateOaDocumentPaths(input.materials.map(item => item.path));
    return result<Observation>(null, 'not-run', null, undefined, true);
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Explicit confirmation is required to upload materials and save an incomplete draft.', { exitCode: 10, hint: 'Use operations prepare to review, then apply --yes with the same input, or --yes with a stable --idempotency-key.' });
  }
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'A stable idempotency key is required.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    budget.check();
    validateOaAttachmentPaths(invoicePaths);
    const files = await snapshotOaDocuments(input.materials.map(item => item.path), { signal: budget.signal, fileReadPolicy: context.fileReadPolicy });
    if (input.materials.some((item, index) => item.sha256 !== undefined && item.sha256 !== files[index]!.sha256)) {
      throw new CliError('OA_MATERIAL_SOURCE_MISMATCH', 'Draft attachment bytes differ from the digest checked for this task.', { exitCode: 6 });
    }
    const fixedContext = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixedContext, budget);
    const target = definition.binding(profile);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile before preparing a draft.', { exitCode: 3 });
    const local = openOaState(profile, budget, true);
    let prior: ExecutionRecord | undefined;
    let priorSummary: PublicExecutionSummary | undefined;
    let priorContract = contract;
    let writeScope: ExecutionScope;
    try {
      const applicationScope = local.getAuthBinding(profile.binding);
      if (!applicationScope) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile before preparing a draft.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== operation) missing();
        if (prior.inputHash !== digest(input, files, target, prior.operationVersion, contract)) {
          const versions = typeof legacyContract === 'string' ? [legacyContract] : legacyContract;
          const matched = versions?.find(version => {
            const oldTarget = definition.legacyBinding ? definition.legacyBinding(profile, version) : target;
            return oldTarget && prior!.inputHash === digest(input, files, oldTarget, prior!.operationVersion, version);
          });
          if (matched === undefined) {
            throw new CliError('IDEMPOTENCY_CONFLICT', 'Input, attachments or template binding differ from the prepared execution.', { exitCode: 6 });
          }
          priorContract = matched;
        }
        const summary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!;
        priorSummary = summary;
        if (action !== 'reconcile') {
          if (prior.status === 'succeeded') return result<Observation>(summary, 'cached', null, profile, false, action !== 'prepare');
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The execution failed before dispatch. Inspect status before preparing a new execution.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(summary);
          if (action !== 'prepare' && priorContract !== contract && priorContract !== definition.previousWriteContract) {
            assertExpenseWorkflowInScope(target.workflowId);
            throw new CliError(`${errorPrefix}_PLAN_CHANGED`, 'This prepared execution uses the previous form contract. Inspect its status and prepare a new execution before writing.', { exitCode: 6 });
          }
        } else if (!requestIdOf(summary)) throw new RecoveryError(summary);
      }
    } finally { local.close(); }
    if (action !== 'reconcile') {
      assertExpenseWorkflowInScope(target.workflowId);
      if (action === 'prepare' && priorSummary) return result<Observation>(priorSummary, 'not-run', null, profile);
      definition.validateWriteInput?.(input);
    }
    if (priorContract === contract || priorContract === definition.previousWriteContract) definition.validateCurrentInput?.(input);
    budget.check();
    try { return await withOaClient({ ...fixedContext, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) throw new CliError(`${errorPrefix}_CONTEXT_CHANGED`, 'The fixed application context changed before execution.', { exitCode: 6 });
      if (action === 'reconcile') {
        const summary = TrackedExecution.status(client.state, writeScope, { executionId: prior!.executionId })!;
        const requestId = requestIdOf(summary);
        if (!requestId) throw new RecoveryError(summary);
        const checked = await definition.prepare(client, input, priorContract);
        if (checked.fingerprint !== prior!.operationVersion) throw new RecoveryError(summary);
        const fileIds = files.map((file, index) => {
          const step = summary.steps.find(item => item.stepId === attachmentStep(index, file));
          if (step?.status !== 'succeeded' || !step.objectId) throw new RecoveryError(summary);
          return step.objectId;
        });
        const built = checked.materialize(fileIds, prior!.createdAt);
        const read = await client.request({ method: 'GET', path: detailPath, query: checked.operator.query({ requestId }) }, { preserveNumbers: true, signal: client.budget.signal });
        const verified = await built.verifySaved(read, requestId);
        return result<Observation>(summary, 'live', verified, client.profile);
      }
      // Prepare does reads only. Apply claims before fresh remote checks so competing apply calls cannot both dispatch.
      let checked = prior ? undefined : await definition.prepare(client, input, contract);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation, recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding,
          contextHash: client.profile.contextHash, operatorId: requireOaOperatorId(client.profile.connection.operatorId) }),
        operationVersion: checked!.fingerprint, inputHash: digest(input, files, target, checked!.fingerprint, contract),
        ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result<Observation>(TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run', null, client.profile);
      let observation: Observation | null = null;
      let verifiedNow = false;
      const summary = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId,
        operation, inputHash: prepared.inputHash, operationVersion: prepared.operationVersion, signal: client.budget.signal }, async tracker => {
        checked ??= await definition.prepare(client, input, priorContract);
        if (checked.fingerprint !== prepared.operationVersion) throw new CliError(`${errorPrefix}_PLAN_CHANGED`, 'The configured form, live metadata or resolved identity changed after preparation.', { exitCode: 6 });
        const uploader = new OaAttachmentUploader({ request: client.request, operator: checked.operator,
          budget: client.budget, tenantKey: client.profile.connection.tenantKey });
        const fileIds: string[] = [];
        for (let index = 0; index < files.length; index++) {
          tracker.assertActive(); client.budget.check(); checked.operator.query();
          const file = files[index]!;
          fileIds.push(await tracker.step(attachmentStep(index, file), async () => (await uploader.upload(file)).fileId));
        }
        const built = checked.materialize(fileIds, prepared.createdAt);
        const requestId = await tracker.step('create-draft',
          () => createOaWorkflowDraft(client, checked!.operator, target.workflowId, built.form, built.verifyCreatePermission), { primary: true });
        const read = await client.request({ method: 'GET', path: detailPath, query: checked.operator.query({ requestId }) }, { signal: client.budget.signal, preserveNumbers: true });
        observation = await built.verifySaved(read, requestId);
        verifiedNow = true;
        return requestId;
      });
      client.markCommitted();
      return result<Observation>(summary, verifiedNow ? 'live' : 'cached', observation, client.profile);
    }, { requireOperator: true });
    } catch (failure) {
      if (action === 'reconcile' && priorSummary) throw new RecoveryError(priorSummary);
      throw failure;
    }
  } finally { budget.dispose(); }
}
