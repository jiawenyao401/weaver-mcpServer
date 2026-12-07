import { CliError } from '../../runtime/errors.js';
import { deriveRecoveryBinding, TrackedExecution, type ExecutionLocator } from '../../runtime/write-execution.js';
import { requireOaOperatorId } from './person.js';
import { hasOaState, loadOaProfile, oaWriteScope, OaBudget, openOaState, type OaInvocationContext } from './session.js';

const draftCreationOperations = ['oa.workflow.draft.create', 'oa.workflow.travel.application.draft', 'oa.expense.draft', 'oa.expense.home.draft'] as const;
const draftObjectPattern = /^[1-9][0-9]{0,127}(?![\s\S])/u;

export const localDraftListOutputSchema = { type: 'object', additionalProperties: false, required: ['source', 'items'], properties: {
  source: { const: 'local-executions' }, items: { type: 'array', maxItems: 20, items: {
    type: 'object', additionalProperties: false, required: ['requestId'], properties: { requestId: { type: 'string', pattern: draftObjectPattern.source } },
  } },
} };

/** Recover known IDs from this operator's current application's creation acknowledgements. OA decides current editability. */
export async function readOaLocalDraftCandidates(context: OaInvocationContext) {
  const source = 'local-executions' as const;
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const profile = await loadOaProfile(context, budget);
    requireOaOperatorId(profile.connection.operatorId);
    if (!await hasOaState(profile, budget)) return { source, items: [] };
    const state = openOaState(profile, budget, true);
    try {
      const application = state.getAuthBinding(profile.binding);
      if (!application) return { source, items: [] };
      const candidates = state.listAcknowledgedStepObjects(oaWriteScope(profile, application), draftCreationOperations,
        ['create-draft', 'workflow-create'], 20);
      const items = candidates.filter(id => draftObjectPattern.test(id)).map(requestId => ({ requestId }));
      budget.check();
      return { source, items };
    } finally { state.close(); }
  } finally { budget.dispose(); }
}

/** Look up a recorded write in the current configuration and operator scope without opening a session. */
export async function readOaExecutionStatus(locator: ExecutionLocator, context: OaInvocationContext) {
  const missing = () => new CliError('EXECUTION_NOT_FOUND', 'No execution exists in the current OA configuration and operator scope.', { exitCode: 6 });
  if ('idempotencyKey' in locator && Buffer.byteLength(locator.idempotencyKey) > 256) {
    throw new CliError('EXECUTION_STATUS_INPUT_INVALID', 'Use an idempotency key of at most 256 bytes.', { exitCode: 2 });
  }
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const profile = await loadOaProfile(context, budget);
    if (!await hasOaState(profile, budget)) throw missing();
    const state = openOaState(profile, budget, true);
    try {
      const binding = deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding,
        contextHash: profile.contextHash, operatorId: requireOaOperatorId(profile.connection.operatorId) });
      const id = 'executionId' in locator ? locator.executionId
        : state.getExecutionForRecoveryByKey(binding, locator.operation, locator.idempotencyKey)?.executionId;
      const record = id ? TrackedExecution.statusForRecovery(state, binding, id) : undefined;
      budget.check();
      if (!record) throw missing();
      return record;
    } finally { state.close(); }
  } finally { budget.dispose(); }
}
