import { assertOaWorkflowWriteTarget, saveOaWorkflowForm } from '../../providers/oa/workflow.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput,
  executionSummarySchema, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { oaFormUrl, oaFormUrlSchema, oaWorkflowWriteReceipt, oaWorkflowWriteReceiptSchema, type OaWorkflowWriteReceipt } from '../../providers/oa/form-url.js';
import { requireExpenseInvoiceBinding, type InvoiceExpenseType } from './expense-invoice-binding.js';
import { OaExpenseInvoiceGuard } from '../../providers/oa/invoice-eligibility.js';
import { invoiceLinkInputSchema, validateInvoiceLinkInput, validateInvoiceLinkMetadata, inspectInvoiceLinkTarget,
  type InvoiceLinkInput } from './expense-invoice-link-form.js';

export { invoiceLinkInputSchema } from './expense-invoice-link-form.js';
export const invoiceLinkOperation = 'oa.expense.invoice.link';
const contract = 'travel-invoice-link-v1', saveStep = 'link-invoice-data';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
export interface ExpenseInvoiceLinkResult {
  targetRequestId: string; formUrl: string | null; execution: PublicExecutionSummary | null; linkedToDraft: boolean;
  readback: 'not-run' | 'live' | 'cached'; revision: string | null; preservedFieldsMatched: boolean | null;
  receipt: OaWorkflowWriteReceipt | null;
  invoiceCount: number; claimAmountsConfirmed: boolean; pendingClaimCount: number; authenticityVerified: boolean | null; businessComplete: false; dryRun: boolean;
}
const oaIdSchema = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
export const invoiceLinkPreflightOutputSchema = { type: 'object', additionalProperties: false,
  required: ['formId', 'workflowId', 'invoiceFieldsVerified'],
  properties: { formId: oaIdSchema, workflowId: oaIdSchema, invoiceFieldsVerified: { const: true } },
};
export const invoiceLinkOutputSchema = { type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'execution', 'linkedToDraft', 'readback', 'revision', 'preservedFieldsMatched', 'invoiceCount', 'claimAmountsConfirmed', 'pendingClaimCount', 'authenticityVerified', 'businessComplete', 'dryRun'],
  properties: {
    targetRequestId: oaIdSchema, formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, linkedToDraft: { type: 'boolean' },
    readback: { enum: ['not-run', 'live', 'cached'] }, revision: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
    preservedFieldsMatched: { type: ['boolean', 'null'] }, invoiceCount: { type: 'integer', minimum: 1, maximum: 100 },
    claimAmountsConfirmed: { type: 'boolean' }, pendingClaimCount: { type: 'integer', minimum: 0, maximum: 100 },
    authenticityVerified: { type: ['boolean', 'null'] }, businessComplete: { const: false }, dryRun: { type: 'boolean' },
  } };
function missing(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No invoice-link execution exists in this application and operator scope.', { exitCode: 6 }); }
function conflict(): never { throw new CliError('OA_EXPENSE_INVOICE_LINK_PLAN_CHANGED', 'The draft, invoice rows or form metadata changed after preparation.', { exitCode: 6 }); }
function digest(input: InvoiceLinkInput, profile: Profile, version: string): string {
  return hashWriteInput({ contract, input, target: requireExpenseInvoiceBinding(profile, input.expenseType), version });
}
function result(input: InvoiceLinkInput, execution: PublicExecutionSummary | null, readback: ExpenseInvoiceLinkResult['readback'],
  { revision = null, authenticityVerified = null, dryRun = false, connection }: {
    revision?: string | null; authenticityVerified?: boolean | null; dryRun?: boolean; connection?: Profile['connection'];
  } = {}): ExpenseInvoiceLinkResult {
  const formUrl = oaFormUrl(connection, readback === 'not-run' ? null : input.targetRequestId);
  return { targetRequestId: input.targetRequestId, formUrl, execution, linkedToDraft: readback !== 'not-run', readback, revision,
    receipt: oaWorkflowWriteReceipt(input.targetRequestId, readback === 'not-run' ? null : 'draft-saved', formUrl, execution),
    preservedFieldsMatched: readback === 'live' ? true : null, invoiceCount: input.invoices.length,
    claimAmountsConfirmed: input.invoices.every(invoice => invoice.claimedAmount !== undefined), pendingClaimCount: input.invoices.filter(invoice => invoice.claimedAmount === undefined).length,
    authenticityVerified, businessComplete: false, dryRun };
}
function dispatched(prior: ExecutionRecord): void {
  if (!['dispatching', 'uncertain', 'succeeded'].includes(prior.status) || !prior.steps.some(step => step.stepId === saveStep && step.status !== 'failed')) {
    throw new CliError('OA_EXPENSE_INVOICE_LINK_NOT_DISPATCHED', 'This execution has no dispatched invoice link to reconcile.', { exitCode: 6 });
  }
}
async function readInvoiceLinkMetadata(client: OaClient, operator: VerifiedOaOperator, formId: string, expenseType?: InvoiceExpenseType): Promise<string> {
  const fields = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId });
  return validateInvoiceLinkMetadata(fields, expenseType);
}

export async function runExpenseInvoicePreflight(context: ExecutionContext, expenseType?: InvoiceExpenseType) {
  return withOaClient(context, async client => {
    const { formId, workflowId } = requireExpenseInvoiceBinding(client.profile, expenseType);
    const operator = await verifyOaOperator(client);
    await readInvoiceLinkMetadata(client, operator, formId, expenseType);
    return { formId, workflowId, invoiceFieldsVerified: true } as const;
  }, { requireOperator: true, checkProfile: profile => requireExpenseInvoiceBinding(profile, expenseType) });
}

async function preflight(client: OaClient, input: InvoiceLinkInput, after: boolean) {
  const target = requireExpenseInvoiceBinding(client.profile, input.expenseType), operator = await verifyOaOperator(client);
  const metadata = await readInvoiceLinkMetadata(client, operator, target.formId, input.expenseType);
  const raw = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: input.targetRequestId }) },
    { signal: client.budget.signal, preserveNumbers: true });
  const inspected = inspectInvoiceLinkTarget(raw, input, operator.operatorId, target, { after, requireEditable: !after });
  // Preparation and dispatch require live proof of eligibility and authenticity.
  // Association can change occupancy, so later readback checks the exact form references.
  const guard = after ? null : await new OaExpenseInvoiceGuard({ client, operator }).check(input.invoices);
  client.budget.check(); operator.query();
  return { ...inspected, operator, guard,
    version: hashWriteInput({ contract, target, metadata, preserved: inspected.preservedFingerprint }) };
}

/** Append verified invoice entities to the dedicated subform without inventing unrelated financial facts. */
export async function runExpenseInvoiceLink(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseInvoiceLinkResult> {
  const input = validateInvoiceLinkInput(raw), execution = context.execution ?? {};
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.expense.invoice.link.', { exitCode: 2 });
    return result(input, null, 'not-run', { dryRun: true });
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) throw new CliError('CONFIRMATION_REQUIRED', 'Confirm linking the verified invoice entities to this existing draft.', { exitCode: 10 });
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable invoice-link idempotency key.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget); requireExpenseInvoiceBinding(profile, input.expenseType);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in before linking invoice entities.', { exitCode: 3 });
    const local = openOaState(profile, budget, true); let prior: ExecutionRecord | undefined, summary: PublicExecutionSummary | undefined; let writeScope: ExecutionScope;
    try {
      const app = local.getAuthBinding(profile.binding); if (!app) throw new CliError('OA_LOGIN_REQUIRED', 'Log in before linking invoice entities.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, app);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation: invoiceLinkOperation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== invoiceLinkOperation) missing();
        if (prior.inputHash !== digest(input, profile, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT', 'The invoice links differ from the prepared input.', { exitCode: 6 });
        summary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!;
        if (prior.objectId !== null && prior.objectId !== input.targetRequestId) throw new RecoveryError(summary);
        if (action === 'reconcile') dispatched(prior);
        else {
          if (prior.status === 'succeeded') return result(input, summary, 'cached', action === 'prepare' ? {} : { connection: profile.connection });
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'This invoice-link execution failed before dispatch; inspect its status.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(summary);
        }
      }
    } finally { local.close(); }
    if (action !== 'reconcile') assertOaWorkflowWriteTarget(profile.connection, input.targetRequestId);
    if (prior && action === 'prepare') return result(input, summary!, 'not-run');
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) conflict();
      if (action === 'reconcile') {
        const observed = await preflight(client, input, true);
        if (observed.version !== prior!.operationVersion) throw new RecoveryError(summary!);
        client.state.confirmExpenseResources(client.scope, prior!.executionId, input.targetRequestId, 'linked', true);
        return result(input, summary!, 'live', { revision: observed.snapshot.revision, connection: client.profile.connection });
      }
      const checked = prior ? undefined : await preflight(client, input, false);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation: invoiceLinkOperation, operationVersion: checked!.version, inputHash: digest(input, client.profile, checked!.version),
        recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash,
          operatorId: requireOaOperatorId(client.profile.connection.operatorId) }), ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(input, TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run');
      let revision: string | null = null, authentic: boolean | null = null;
      let applied: PublicExecutionSummary;
      try { applied = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId, operation: invoiceLinkOperation,
        operationVersion: prepared.operationVersion, inputHash: digest(input, client.profile, prepared.operationVersion), signal: client.budget.signal }, async tracker => {
        client.state.claimExpenseResources(client.scope, prepared.executionId, input.targetRequestId,
          input.invoices.map(invoice => ({ kind: 'invoice', resourceKey: hashWriteInput(['invoice', invoice.number]) })));
        const fresh = await preflight(client, input, false); if (fresh.version !== prepared.operationVersion) conflict();
        authentic = fresh.guard!.allAuthentic;
        await tracker.step(saveStep, async () => {
          await saveOaWorkflowForm(client, fresh.operator, input.targetRequestId, fresh.form);
          return input.targetRequestId;
        }, { primary: true });
        const after = await preflight(client, input, true); if (after.version !== prepared.operationVersion) conflict();
        client.state.confirmExpenseResources(client.scope, prepared.executionId, input.targetRequestId, 'linked');
        revision = after.snapshot.revision; return input.targetRequestId;
      }); } catch (failure) {
        try {
          const current = client.state.getExecution(writeScope, { executionId: prepared.executionId });
          if (current?.status === 'failed') client.state.releaseExpenseResources(client.scope, prepared.executionId, input.targetRequestId);
          else if (current?.status !== 'succeeded') client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, input.targetRequestId);
        } catch { /* Retain the conservative claim and original recovery evidence. */ }
        throw failure;
      }
      client.markCommitted(); return result(input, applied, revision ? 'live' : 'cached', {
        revision, authenticityVerified: authentic, connection: client.profile.connection,
      });
    }, { requireOperator: true });
    } catch (failure) { if (action === 'reconcile' && summary) throw new RecoveryError(summary); throw failure; }
  } finally { budget.dispose(); }
}
