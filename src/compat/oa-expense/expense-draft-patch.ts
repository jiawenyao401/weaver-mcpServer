import { assertOaWorkflowWriteTarget, saveOaWorkflowForm } from '../../providers/oa/workflow.js';
import { oaFormUrl, oaWorkflowWriteReceipt, type OaWorkflowWriteReceipt } from '../../providers/oa/form-url.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput,
  type PublicExecutionSummary } from '../../runtime/write-execution.js';
import type { VerifiedOaOperator } from '../../providers/oa/identity.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient,
  type OaClient, type OaProfile } from './session.js';
import { requireTravelExpenseBinding } from './expense-form.js';

const saveStep = 'save-form-data';
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
type Target = { workflowId: string; formId: string; bindingRequestId?: string };
type PatchInput = { targetRequestId: string };
type PatchForm = Parameters<typeof saveOaWorkflowForm>[3];
interface PatchObservation<T> { fingerprint: string; data: T }
interface PatchPlan<T> extends PatchObservation<T> {
  operator: VerifiedOaOperator;
  patch: PatchForm;
  observe(): Promise<PatchObservation<T>>;
}
interface ExpenseDraftPatch<Input extends PatchInput, Observation, Result> {
  operation: string;
  errorPrefix: 'OA_EXPENSE_AMEND' | 'OA_EXPENSE_PAYMENT' | 'OA_EXPENSE_ITINERARY' | 'OA_HOME_FILL';
  binding?(profile: Profile): Target;
  parse(value: unknown): Input;
  digest(input: Input, target: Target, version: string): string;
  preflight(client: OaClient, input: Input, reconcile: boolean): Promise<PatchPlan<Observation>>;
  result(input: Input, execution: PublicExecutionSummary | null, readback: 'not-run' | 'live' | 'cached',
    dryRun: boolean, observation?: Observation): Result;
}

function recoveryBinding(profile: Profile): string {
  return deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash,
    operatorId: requireOaOperatorId(profile.connection.operatorId) });
}
function missing(): never {
  throw new CliError('EXECUTION_NOT_FOUND', 'No amendment execution exists in this application and operator scope.', { exitCode: 6 });
}
function assertRecordedTarget(record: ExecutionRecord, input: PatchInput, summary: PublicExecutionSummary): void {
  const ids = [record.objectId, ...record.steps.filter(step => step.stepId === saveStep).map(step => step.objectId)]
    .filter(value => value !== null);
  if (ids.some(value => value !== input.targetRequestId)) throw new RecoveryError(summary);
}
function requireDispatched(record: ExecutionRecord, errorPrefix: string): void {
  const saved = record.steps.find(step => step.stepId === saveStep);
  if (!['dispatching', 'uncertain', 'succeeded'].includes(record.status) || !saved || saved.status === 'failed') {
    throw new CliError(`${errorPrefix}_NOT_DISPATCHED`, 'This amendment has no dispatched save to reconcile.', { exitCode: 6 });
  }
}

/** Shared confirmed write and recovery for sparse patches to an existing expense draft. */
export async function runExpenseDraftPatch<Input extends PatchInput, Observation, Result extends object>(definition: ExpenseDraftPatch<Input, Observation, Result>,
  action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<Result & { formUrl: string | null; receipt: OaWorkflowWriteReceipt | null }> {
  const { operation, errorPrefix, result, digest } = definition;
  const input = definition.parse(raw), execution = context.execution ?? {};
  function output(summary: PublicExecutionSummary | null, readback: 'not-run' | 'live' | 'cached',
    { dryRun = false, observation, connection }: { dryRun?: boolean; observation?: Observation; connection?: Profile['connection'] } = {}) {
    const saved = readback !== 'not-run', target = input.targetRequestId;
    const formUrl = oaFormUrl(connection, action === 'prepare' || !saved ? null : target);
    return { ...result(input, summary, readback, dryRun, observation), formUrl,
      receipt: oaWorkflowWriteReceipt(target, saved ? 'draft-saved' : null, formUrl, summary) };
  }
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', `Use dry-run only with ${operation}.`, { exitCode: 2 });
    return output(null, 'not-run', { dryRun: true });
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Confirm the bounded amendment of this existing draft explicitly.', { exitCode: 10 });
  }
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED',
    'Use a stable idempotency key for this draft amendment.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget), target = (definition.binding ?? requireTravelExpenseBinding)(profile);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED',
      'Log in to this OA profile before preparing a draft amendment.', { exitCode: 3 });
    const local = openOaState(profile, budget, action !== 'reconcile');
    let prior: ExecutionRecord | undefined, priorSummary: PublicExecutionSummary | undefined;
    let writeScope: ExecutionScope;
    try {
      const applicationScope = local.getAuthBinding(profile.binding);
      if (!applicationScope) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to this OA profile before preparing a draft amendment.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== operation) missing();
        if (prior.inputHash !== digest(input, target, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT',
          'The amendment input or template binding differs from the original plan.', { exitCode: 6 });
        if (action === 'reconcile' && local.abandonExpiredUndispatchedExpense(applicationScope, prior.executionId)) {
          prior = local.getExecution(writeScope, { executionId: prior.executionId })!;
        }
        priorSummary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!;
        assertRecordedTarget(prior, input, priorSummary);
        if (action === 'reconcile') requireDispatched(prior, errorPrefix);
        else {
          if (prior.status === 'succeeded') return output(priorSummary, 'cached', { connection: profile.connection });
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED',
            'The amendment failed before dispatch. Inspect status before preparing a new execution.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(priorSummary);
        }
      }
    } finally { local.close(); }
    if (action !== 'reconcile') assertOaWorkflowWriteTarget(profile.connection, input.targetRequestId);
    if (prior && action === 'prepare') return output(priorSummary!, 'not-run');
    budget.check();
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) throw new CliError('OA_EXPENSE_CONTEXT_CHANGED',
        'The fixed amendment application context changed before execution.', { exitCode: 6 });
      if (action === 'reconcile') {
        const current = client.state.getExecution(writeScope, { executionId: prior!.executionId });
        if (!current || current.operation !== operation) missing();
        requireDispatched(current, errorPrefix);
        const summary = TrackedExecution.status(client.state, writeScope, { executionId: current.executionId })!;
        assertRecordedTarget(current, input, summary);
        const observed = await definition.preflight(client, input, true);
        if (observed.fingerprint !== current.operationVersion) throw new RecoveryError(summary);
        client.state.releaseVerifiedDraftPatchResources(client.scope, current.executionId, input.targetRequestId, true);
        return output(summary, 'live', { observation: observed.data, connection: client.profile.connection });
      }
      const checked = prior ? undefined : await definition.preflight(client, input, false);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation, recoveryBinding: recoveryBinding(client.profile), operationVersion: checked!.fingerprint,
        inputHash: digest(input, target, checked!.fingerprint), ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return output(TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run');
      let observation: PatchObservation<Observation> | undefined;
      const summary = await client.state.applyTrackedDraftChange(client.scope, writeScope, { executionId: prepared.executionId,
        operation, inputHash: digest(input, target, prepared.operationVersion), operationVersion: prepared.operationVersion,
        signal: client.budget.signal }, input.targetRequestId, async tracker => {
        const fresh = await definition.preflight(client, input, false);
        if (fresh.fingerprint !== prepared.operationVersion) {
          throw new CliError(`${errorPrefix}_PLAN_CHANGED`, 'The complete draft or its field metadata changed after preparation.', { exitCode: 6 });
        }
        await tracker.step(saveStep, async () => {
          client.budget.check();
          await saveOaWorkflowForm(client, fresh.operator, input.targetRequestId, fresh.patch);
          // The existing target is known before dispatch. A response tracking ID is not a newly created request.
          // Return immediately so the ledger records this target before cancellation or full-value readback checks.
          return input.targetRequestId;
        }, { primary: true });
        const observed = await fresh.observe();
        if (observed.fingerprint !== prepared.operationVersion) {
          throw new CliError(`${errorPrefix}_READBACK_MISMATCH`, 'The amended target or an untouched form value differs from the prepared full snapshot.', { exitCode: 6 });
        }
        observation = observed;
      });
      client.markCommitted();
      return output(summary, observation ? 'live' : 'cached', {
        ...(observation ? { observation: observation.data } : {}), connection: client.profile.connection,
      });
    }, { requireOperator: true });
    } catch (failure) {
      if (action === 'reconcile' && priorSummary) throw new RecoveryError(priorSummary);
      throw failure;
    }
  } finally { budget.dispose(); }
}
