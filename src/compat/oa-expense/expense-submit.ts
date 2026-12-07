import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput, executionSummarySchema, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { assertOaWorkflowWriteTarget } from '../../providers/oa/workflow.js';
import { requireTravelExpenseBinding } from './expense-form.js';
import { readExpenseTargetSnapshot, type ExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteInputSchema, validateExpenseCompleteInput, buildExpenseCompleteForm, validateExpenseCompleteMetadata, verifyExpenseCompleteRows, type ExpenseCompleteInput } from './expense-complete-form.js';
import { OaExpenseInvoiceGuard } from '../../providers/oa/invoice-eligibility.js';
import { oaFormUrl, oaFormUrlSchema, oaWorkflowWriteReceipt, oaWorkflowWriteReceiptSchema, type OaWorkflowWriteReceipt } from '../../providers/oa/form-url.js';

export const expenseSubmitOperation = 'oa.workflow.submit';
const contract = 'complete-travel-first-submit-v1', stepId = 'submit-request';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const submitPath = '/api/workflow/core/paService/v1/submitRequest';
// These labels are source-derived candidates. No target-specific submitted numeric/node mapping is asserted.
const positiveLabels = new Set(['审批中', '流转中', '已完成', '已归档', '已办结', '办结', '归档', '正常归档']);
const protocolHash = hashWriteInput({ sdk: 'b2f44db2ed8fabbdabf2fb6c12f111ad57e7980d99817ff14706e205919bb105',
  method: 'POST', path: submitPath, token: 'runtime-query', userid: 'exact-json-integer', requestId: 'exact-json-integer',
  body: ['userid', 'requestId', 'remark?'], noApprovalOrNodeOverrides: true, postEvidence: ['same-complete-business-revision', 'positive-label', 'new-SUBMIT-log'] });
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
export interface ExpenseSubmitInput { expense: ExpenseCompleteInput; remark?: string }
export interface ExpenseSubmitResult {
  targetRequestId: string; formUrl: string | null; receipt: OaWorkflowWriteReceipt | null;
  execution: PublicExecutionSummary | null; submissionObserved: boolean; fullFormMatched: boolean | null;
  readback: 'not-run' | 'live' | 'cached'; flowStatus: { code: string | null; label: string } | null; dryRun: boolean;
}
export const expenseSubmitInputSchema = { type: 'object', additionalProperties: false, required: ['expense'], properties: {
  expense: expenseCompleteInputSchema,
  remark: { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } },
} };
export const expenseSubmitOutputSchema = { type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'execution', 'submissionObserved', 'fullFormMatched', 'readback', 'flowStatus', 'dryRun'],
  properties: { targetRequestId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*$' },
    formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, submissionObserved: { type: 'boolean' }, fullFormMatched: { type: ['boolean', 'null'] },
    readback: { enum: ['not-run', 'live', 'cached'] }, dryRun: { type: 'boolean' }, flowStatus: { anyOf: [{ type: 'null' },
      { type: 'object', additionalProperties: false, required: ['code', 'label'], properties: { code: { type: ['string', 'null'], maxLength: 32 }, label: { type: 'string', minLength: 1, maxLength: 256 } } }] } },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<ExpenseSubmitInput>(expenseSubmitInputSchema);
function input(value: unknown): ExpenseSubmitInput {
  if (!validate(value) || (value.remark !== undefined && (value.remark.length > 1000 || Buffer.from(value.remark).toString('utf8') !== value.remark))) {
    throw new CliError('OA_EXPENSE_SUBMIT_INPUT_INVALID', 'Provide the complete expense intent, exact current revision and optional bounded remark.', { exitCode: 2 });
  }
  return { expense: validateExpenseCompleteInput(value.expense), ...(value.remark === undefined ? {} : { remark: value.remark }) };
}
function plan(value: ExpenseSubmitInput, target: ReturnType<typeof requireTravelExpenseBinding>, metadata: string): string {
  return hashWriteInput({ contract, protocolHash, target, metadata, targetRequestId: value.expense.targetRequestId, revision: value.expense.expectedRevision });
}
function digest(value: ExpenseSubmitInput, target: ReturnType<typeof requireTravelExpenseBinding>, fingerprint: string): string { return hashWriteInput({ contract, protocolHash, value, target, fingerprint }); }
function missing(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No submission execution exists in this application and operator scope.', { exitCode: 6 }); }
function result(value: ExpenseSubmitInput, execution: PublicExecutionSummary | null, readback: ExpenseSubmitResult['readback'], snapshot?: ExpenseTargetSnapshot,
  dryRun = false, connection?: Profile['connection']): ExpenseSubmitResult {
  const targetRequestId = value.expense.targetRequestId, submissionObserved = readback !== 'not-run';
  const formUrl = oaFormUrl(connection, submissionObserved ? targetRequestId : null);
  return { targetRequestId, formUrl, receipt: oaWorkflowWriteReceipt(targetRequestId, submissionObserved ? 'submitted' : null, formUrl, execution),
    execution, submissionObserved, fullFormMatched: readback === 'live' ? true : null,
    readback, flowStatus: snapshot ? { code: snapshot.statusCode, label: snapshot.statusLabel } : null, dryRun };
}
function requireDispatched(record: ExecutionRecord): void {
  const step = record.steps.find(part => part.stepId === stepId);
  if (!['dispatching', 'uncertain', 'succeeded'].includes(record.status) || !step || step.status === 'failed') throw new CliError('OA_EXPENSE_SUBMIT_NOT_DISPATCHED', 'This plan has no dispatched submission to reconcile.', { exitCode: 6 });
}
function assertRecordedTarget(record: ExecutionRecord, value: ExpenseSubmitInput, summary: PublicExecutionSummary): void {
  const ids = [record.objectId, ...record.steps.filter(part => part.stepId === stepId).map(part => part.objectId)].filter(part => part !== null);
  if (ids.some(part => part !== value.expense.targetRequestId)) throw new RecoveryError(summary);
}
function statusCode(snapshot: ExpenseTargetSnapshot): void {
  if (snapshot.statusCode !== null && (/^(?:0|[1-9][0-9]{0,31})$/u.exec(snapshot.statusCode)?.[0] !== snapshot.statusCode)) throw new CliError('OA_EXPENSE_SUBMIT_STATE_UNKNOWN', 'OA did not return a supported workflow state code.', { exitCode: 6 });
}
function submitted(snapshot: ExpenseTargetSnapshot): void {
  statusCode(snapshot);
  const label = snapshot.statusLabel.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!positiveLabels.has(label) || snapshot.statusCode === '0' || snapshot.statusCode === '6' ||
    !snapshot.logs.some(log => typeof log.logType === 'string' && log.logType.trim().toUpperCase() === 'SUBMIT')) {
    throw new CliError('OA_EXPENSE_SUBMIT_STATE_UNKNOWN', 'The complete target has no unambiguous non-draft positive state and new SUBMIT evidence.', { exitCode: 6 });
  }
}
async function read(client: OaClient, value: ExpenseSubmitInput, operator: VerifiedOaOperator, after = false): Promise<ExpenseTargetSnapshot> {
  const target = requireTravelExpenseBinding(client.profile);
  const response = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: value.expense.targetRequestId }) }, { preserveNumbers: true, signal: client.budget.signal });
  const snapshot = readExpenseTargetSnapshot(response, value.expense.targetRequestId, operator.operatorId, target, { requireEditable: !after });
  statusCode(snapshot);
  if (snapshot.revision !== value.expense.expectedRevision) throw new CliError('OA_EXPENSE_SUBMIT_REVISION_MISMATCH', 'The complete expense revision changed; submission was not verified.', { exitCode: 6 });
  const form = buildExpenseCompleteForm(value.expense, { operatorId: operator.operatorId }); verifyExpenseCompleteRows(snapshot.rows, form);
  if (after) submitted(snapshot);
  else if (snapshot.statusCode !== null && snapshot.statusCode !== '0' && snapshot.statusCode !== '6') throw new CliError('OA_EXPENSE_SUBMIT_STATE_UNKNOWN', 'The target is not in a source-supported initial draft state.', { exitCode: 6 });
  client.budget.check(); operator.query(); return snapshot;
}
async function preflight(client: OaClient, value: ExpenseSubmitInput, after = false) {
  const operator = await verifyOaOperator(client), target = requireTravelExpenseBinding(client.profile), form = buildExpenseCompleteForm(value.expense, { operatorId: operator.operatorId });
  const metadata = validateExpenseCompleteMetadata(await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId }), form);
  const snapshot = await read(client, value, operator, after);
  // Submission itself can occupy invoices. Read-only result observation must not demand post-submit unused status.
  if (!after) await new OaExpenseInvoiceGuard({ client, operator }).check(value.expense.invoices);
  return { operator, snapshot, fingerprint: plan(value, target, metadata) };
}

/** First submission of this complete travel draft only. Never approves another node, repairs, creates or resubmits. */
export async function runExpenseSubmit(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseSubmitResult> {
  const value = input(raw), execution = context.execution ?? {};
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.workflow.submit.', { exitCode: 2 });
    return result(value, null, 'not-run', undefined, true);
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) throw new CliError('CONFIRMATION_REQUIRED', 'Confirm formal submission separately from saving a draft.', { exitCode: 10 });
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable idempotency key for formal submission.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget), target = requireTravelExpenseBinding(profile);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to this OA profile before preparing submission.', { exitCode: 3 });
    const local = openOaState(profile, budget, action !== 'reconcile'); let prior: ExecutionRecord | undefined, priorSummary: PublicExecutionSummary | undefined; let writeScope: ExecutionScope;
    try {
      const applicationScope = local.getAuthBinding(profile.binding); if (!applicationScope) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation: expenseSubmitOperation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined; if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== expenseSubmitOperation) missing();
        if (prior.inputHash !== digest(value, target, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT', 'The complete expense intent, remark or target binding differs from the original submission.', { exitCode: 6 });
        if (action === 'reconcile' && local.abandonExpiredUndispatchedExpense(applicationScope, prior.executionId)) {
          prior = local.getExecution(writeScope, { executionId: prior.executionId })!;
        }
        priorSummary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!; assertRecordedTarget(prior, value, priorSummary);
        if (action === 'reconcile') requireDispatched(prior);
        else {
          if (prior.status === 'succeeded') return result(value, priorSummary, 'cached', undefined, false, profile.connection);
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'This submission failed before dispatch; inspect the original execution.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(priorSummary);
        }
      }
    } finally { local.close(); }
    if (action !== 'reconcile') assertOaWorkflowWriteTarget(profile.connection, value.expense.targetRequestId);
    if (prior && action === 'prepare') return result(value, priorSummary!, 'not-run');
    budget.check();
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) throw new CliError('OA_EXPENSE_CONTEXT_CHANGED', 'The fixed submission application context changed.', { exitCode: 6 });
      if (action === 'reconcile') {
        const current = client.state.getExecution(writeScope, { executionId: prior!.executionId }); if (!current || current.operation !== expenseSubmitOperation) missing();
        requireDispatched(current); const summary = TrackedExecution.status(client.state, writeScope, { executionId: current.executionId })!; assertRecordedTarget(current, value, summary);
        const observed = await preflight(client, value, true);
        if (observed.fingerprint !== current.operationVersion) throw new RecoveryError(summary);
        client.state.confirmExpenseResources(client.scope, current.executionId, value.expense.targetRequestId, 'submitted');
        return result(value, summary, 'live', observed.snapshot, false, client.profile.connection);
      }
      const checked = prior ? undefined : await preflight(client, value);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation: expenseSubmitOperation, recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash, operatorId: requireOaOperatorId(client.profile.connection.operatorId) }),
        operationVersion: checked!.fingerprint, inputHash: digest(value, target, checked!.fingerprint), ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(value, TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run');
      let observed: ExpenseTargetSnapshot | undefined;
      let summary: PublicExecutionSummary;
      try { summary = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId, operation: expenseSubmitOperation,
        inputHash: digest(value, target, prepared.operationVersion), operationVersion: prepared.operationVersion, signal: client.budget.signal }, async tracker => {
        client.state.claimExpenseResources(client.scope, prepared.executionId, value.expense.targetRequestId,
          value.expense.invoices.map(invoice => ({ kind: 'invoice', resourceKey: hashWriteInput(['invoice', invoice.number]) })));
        // A previous complete save may transfer its reservation; validate the current revision only after that transfer.
        const fresh = await preflight(client, value);
        if (fresh.fingerprint !== prepared.operationVersion) throw new CliError('OA_EXPENSE_SUBMIT_PLAN_CHANGED', 'The complete draft or schema changed after preparation.', { exitCode: 6 });
        await tracker.step(stepId, async () => {
          const requestId = (JSON as JSON & { rawJSON(text: string): object }).rawJSON(value.expense.targetRequestId);
          await client.request({ method: 'POST', path: submitPath, json: fresh.operator.json({ requestId, ...(value.remark === undefined ? {} : { remark: value.remark }) }) }, { preserveNumbers: true, signal: client.budget.signal });
          return value.expense.targetRequestId;
        }, { primary: true });
        observed = await read(client, value, fresh.operator, true);
        client.state.confirmExpenseResources(client.scope, prepared.executionId, value.expense.targetRequestId, 'submitted');
        return value.expense.targetRequestId;
      }); } catch (failure) {
        try {
          const current = client.state.getExecution(writeScope, { executionId: prepared.executionId });
          if (current?.status === 'failed') client.state.releaseExpenseResources(client.scope, prepared.executionId, value.expense.targetRequestId);
          else if (current?.status !== 'succeeded') client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, value.expense.targetRequestId);
        } catch { /* An unavailable state store cannot release ownership or replace known submission recovery evidence. */ }
        throw failure;
      }
      client.markCommitted(); return result(value, summary, observed ? 'live' : 'cached', observed, false, client.profile.connection);
    }, { requireOperator: true }); } catch (failure) { if (action === 'reconcile' && priorSummary) throw new RecoveryError(priorSummary); throw failure; }
  } finally { budget.dispose(); }
}
