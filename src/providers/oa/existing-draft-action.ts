import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord } from '../../runtime/state.js';
import { deriveRecoveryBinding, hashWriteInput, RecoveryError, TrackedExecution, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import type { OaDraftAction } from './draft-execution.js';
import { requireOaOperatorId } from './person.js';
import { OaResourceState } from './resource-state.js';
import { hasOaState, loadOaProfile, OaBudget, oaWriteScope, openOaState, pinOaContext, withOaClientUsingState,
  type OaClient, type OaProfile } from './session.js';
import { assertOaWorkflowWriteTarget } from './workflow.js';

interface DraftTarget { workflowId: string; requestId: string }
interface DraftPlan { fingerprint: string }
type Profile = Omit<OaProfile, 'env'>;

interface DraftActionAdapter<Input extends DraftTarget, Plan extends DraftPlan, Result> {
  operation: string; contract: string; step: string; notDispatched: string;
  changed: () => never;
  validateWriteTarget?: (workflowId: string) => void;
  binding: (profile: Pick<OaProfile, 'connection'>, workflowId: string, observing: boolean) => object;
  preflight: (client: OaClient, input: Input, after?: boolean) => Promise<Plan>;
  dispatch: (client: OaClient, input: Input, plan: Plan) => Promise<void>;
  result: (action: OaDraftAction, input: Input, execution: PublicExecutionSummary | null, readback: 'not-run' | 'live' | 'cached',
    profile?: Profile, dryRun?: boolean, observed?: Plan) => Result;
}

function missing(): never {
  throw new CliError('EXECUTION_NOT_FOUND', 'No matching draft execution exists in this application and operator scope.', { exitCode: 6 });
}

function priorTarget(record: ExecutionRecord, input: DraftTarget, saveStep: string, notDispatched: string, summary: PublicExecutionSummary, reconcile: boolean) {
  const step = record.steps.find(item => item.stepId === saveStep);
  if ([record.objectId, step?.objectId].some(value => value != null && value !== input.requestId)) throw new RecoveryError(summary);
  if (reconcile && (!['dispatching', 'uncertain', 'succeeded'].includes(record.status) || !step || step.status === 'failed')) {
    throw new CliError(notDispatched, 'There is no dispatched change to observe.', { exitCode: 6 });
  }
}

export async function runExistingDraftAction<Input extends DraftTarget, Plan extends DraftPlan, Result>(
  adapter: DraftActionAdapter<Input, Plan, Result>, action: OaDraftAction, input: Input, context: ExecutionContext, executionId?: string): Promise<Result> {
  const { operation, contract, result, changed } = adapter;
  const execution = context.execution ?? {};
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', `Use dry-run only with ${operation}.`, { exitCode: 2 });
    adapter.validateWriteTarget?.(input.workflowId);
    return result(action, input, null, 'not-run', undefined, true);
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Explicitly confirm the requested change to the existing OA draft.', { exitCode: 10 });
  }
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable idempotency key.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();

  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  let priorSummary: PublicExecutionSummary | undefined;
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget), target = adapter.binding(profile, input.workflowId, action === 'reconcile');
    const digest = (fingerprint: string) => hashWriteInput({ contract, input, target, fingerprint });
    const loginRequired = () => new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile before acting on a draft.', { exitCode: 3 });
    if (!await hasOaState(profile, budget)) throw loginRequired();
    const local = openOaState(profile, budget, action !== 'reconcile', OaResourceState);
    let prior: ExecutionRecord | undefined, summary: PublicExecutionSummary | undefined;
    let scope: ReturnType<typeof oaWriteScope>;
    try {
      const applicationScope = local.getAuthBinding(profile.binding);
      if (!applicationScope) throw loginRequired();
      scope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(scope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== operation) missing();
        if (prior.inputHash !== digest(prior.operationVersion)) {
          throw new CliError('IDEMPOTENCY_CONFLICT', 'The draft action input or workflow binding differs from the original plan.', { exitCode: 6 });
        }
        if (action === 'reconcile' && local.abandonExpiredUndispatchedExpense(applicationScope, prior.executionId)) {
          prior = local.getExecution(scope, { executionId: prior.executionId })!;
        }
        summary = TrackedExecution.status(local, scope, { executionId: prior.executionId })!;
        priorTarget(prior, input, adapter.step, adapter.notDispatched, summary, action === 'reconcile');
        if (action === 'reconcile') priorSummary = summary;
        else {
          if (prior.status === 'succeeded') return result(action, input, summary, 'cached', profile);
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The draft action failed before dispatch.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(summary);
        }
      }
    } finally { local.close(); }

    if (action !== 'reconcile') {
      adapter.validateWriteTarget?.(input.workflowId);
      assertOaWorkflowWriteTarget(profile.connection, input.requestId);
    }
    if (prior && action === 'prepare') return result(action, input, summary!, 'not-run', profile);
    budget.check();
    return await withOaClientUsingState({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, OaResourceState, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(scope)) changed();
      if (action === 'reconcile') {
        const observed = await adapter.preflight(client, input, true);
        if (observed.fingerprint !== prior!.operationVersion) throw new RecoveryError(priorSummary!);
        if (operation === 'oa.workflow.draft.submit') client.state.confirmExpenseResources(client.scope, prior!.executionId, input.requestId, 'submitted', true);
        else client.state.releaseVerifiedDraftPatchResources(client.scope, prior!.executionId, input.requestId, true);
        return result(action, input, priorSummary!, 'live', client.profile, false, observed);
      }
      const freshPlan = prior ? undefined : await adapter.preflight(client, input);
      const prepared = prior ? TrackedExecution.status(client.state, scope, { executionId: prior.executionId })! : TrackedExecution.prepare(client.state, scope, {
        operation, operationVersion: freshPlan!.fingerprint, inputHash: digest(freshPlan!.fingerprint),
        recoveryBinding: deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding,
          contextHash: profile.contextHash, operatorId: requireOaOperatorId(profile.connection.operatorId) }),
        ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution;
      if (action === 'prepare') {
        if (prepared.status === 'uncertain') throw new RecoveryError(prepared);
        if (prepared.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The draft action failed before dispatch.', { exitCode: 6 });
        return result(action, input, prepared, prepared.status === 'succeeded' ? 'cached' : 'not-run', client.profile);
      }
      let observation: Plan | undefined;
      const summary = await client.state.applyTrackedDraftChange(client.scope, scope, { executionId: prepared.executionId, operation,
        inputHash: digest(prepared.operationVersion), operationVersion: prepared.operationVersion, signal: client.budget.signal }, input.requestId, async tracker => {
        const before = await adapter.preflight(client, input);
        if (before.fingerprint !== prepared.operationVersion) changed();
        await tracker.step(adapter.step, async () => {
          await adapter.dispatch(client, input, before);
          return input.requestId;
        }, { primary: true });
        const after = await adapter.preflight(client, input, true);
        if (after.fingerprint !== prepared.operationVersion) changed();
        observation = after;
      });
      client.markCommitted();
      return result(action, input, summary, observation ? 'live' : 'cached', client.profile, false, observation);
    }, { requireOperator: true });
  } catch (failure) {
    if (priorSummary) throw new RecoveryError(priorSummary);
    throw failure;
  } finally { budget.dispose(); }
}
