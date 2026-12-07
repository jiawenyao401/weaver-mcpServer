import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput, executionSummarySchema, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { assertOaWorkflowWriteTarget } from '../../providers/oa/workflow.js';
import { invoiceExpenseTypeSchema, requireExpenseInvoiceBinding, type InvoiceExpenseType } from './expense-invoice-binding.js';
import { OaExpenseInvoiceGuard, validateExpenseInvoiceGuardInputs, type ExpenseInvoiceGuardInput } from '../../providers/oa/invoice-eligibility.js';

export const invoiceVerifyOperation = 'oa.expense.invoice.verify';
const contract = 'expense-invoice-verification-v1', verifyStep = 'verify-invoice';
const observedAuthenticityStep = 'observe-invoice-authenticity';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const verifyPath = '/sapi/inc/biz/v1/valid';
export const invoiceVerificationProtocolHash = hashWriteInput({ sdk: 'cc86d25436d11de4f48b98161b5ef7bc5277d9756f29ecfbeb2a8ba2b57b2942',
  path: verifyPath, method: 'POST', token: 'runtime-json-body', userid: 'exact-json-integer', flag: 100,
  is_cut: 0, is_save: 0, operate_type: 0, scan: '', req_base: { dev: 1, trace: 'runtime-time-string' } });
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
export interface ExpenseInvoiceVerifyInput { expenseType?: InvoiceExpenseType; targetRequestId: string; invoice: ExpenseInvoiceGuardInput }
export interface ExpenseInvoiceVerifyResult {
  targetRequestId: string; infoId: string; execution: PublicExecutionSummary | null; verificationObserved: boolean;
  authenticityVerified: boolean | null; readback: 'not-run' | 'live' | 'cached'; businessComplete: false; dryRun: boolean;
}
const decimalId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*$' };
export const expenseInvoiceVerifyInputSchema = {
  type: 'object', additionalProperties: false, required: ['targetRequestId', 'invoice'], properties: {
    expenseType: invoiceExpenseTypeSchema, targetRequestId: decimalId, invoice: { type: 'object', additionalProperties: false,
      required: ['infoId', 'number', 'date', 'buyer', 'totalAmount'], properties: {
        infoId: decimalId, number: { type: 'string', minLength: 20, maxLength: 20, pattern: '^[0-9]{20}$', not: { const: '00000000000000000000' } },
        date: { type: 'string', minLength: 10, maxLength: 10, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
        buyer: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } },
        totalAmount: { type: 'string', maxLength: 16, pattern: '^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}$' },
      } },
  },
};
export const expenseInvoiceVerifyOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'infoId', 'execution', 'verificationObserved', 'authenticityVerified', 'readback', 'businessComplete', 'dryRun'],
  properties: { targetRequestId: decimalId, infoId: decimalId, execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    verificationObserved: { type: 'boolean' }, authenticityVerified: { type: ['boolean', 'null'] }, readback: { enum: ['not-run', 'live', 'cached'] },
    businessComplete: { const: false }, dryRun: { type: 'boolean' } },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<ExpenseInvoiceVerifyInput>(expenseInvoiceVerifyInputSchema);
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function input(value: unknown): ExpenseInvoiceVerifyInput {
  if (!validate(value) || !id(value.targetRequestId)) throw new CliError('OA_EXPENSE_INVOICE_VERIFY_INPUT_INVALID', 'Provide one explicit expense target and complete known invoice entity facts.', { exitCode: 2 });
  validateExpenseInvoiceGuardInputs([value.invoice]); return structuredClone(value);
}
function notFound(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No invoice-verification execution exists in this application and operator scope.', { exitCode: 6 }); }
function digest(value: ExpenseInvoiceVerifyInput, target: ReturnType<typeof requireExpenseInvoiceBinding>, plan: string): string {
  return hashWriteInput({ contract, protocolHash: invoiceVerificationProtocolHash, value, target, plan });
}
function result(value: ExpenseInvoiceVerifyInput, execution: PublicExecutionSummary | null, readback: ExpenseInvoiceVerifyResult['readback'], dryRun = false): ExpenseInvoiceVerifyResult {
  return { targetRequestId: value.targetRequestId, infoId: value.invoice.infoId, execution, verificationObserved: readback !== 'not-run',
    authenticityVerified: readback === 'live' ? true : null, readback, businessComplete: false, dryRun };
}
function assertRecordedTarget(record: ExecutionRecord, value: ExpenseInvoiceVerifyInput, summary: PublicExecutionSummary): void {
  const ids = [record.objectId, ...record.steps.filter(step => step.stepId === verifyStep || step.stepId === observedAuthenticityStep)
    .map(step => step.objectId)].filter(part => part !== null);
  if (ids.some(part => part !== value.invoice.infoId)) throw new RecoveryError(summary);
}
function requireVerificationEvidence(record: ExecutionRecord): void {
  const step = record.steps.find(part => part.stepId === verifyStep || part.stepId === observedAuthenticityStep);
  if (!['dispatching', 'uncertain', 'succeeded'].includes(record.status) || !step || step.status === 'failed') {
    throw new CliError('OA_INVOICE_VERIFICATION_NOT_DISPATCHED', 'This plan has no dispatched verification or recorded authenticity observation to reconcile.', { exitCode: 6 });
  }
}
async function targetProof(client: OaClient, value: ExpenseInvoiceVerifyInput, operator: VerifiedOaOperator): Promise<string> {
  const target = requireExpenseInvoiceBinding(client.profile, value.expenseType);
  const response = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: value.targetRequestId }) },
    { preserveNumbers: true, signal: client.budget.signal });
  const data = object(response.data) ? response.data : {}, base = object(data.workflowBaseInfo) ? data.workflowBaseInfo : {}, form = object(data.formData) ? data.formData : {};
  const nested = object(form.form) ? form.form : {}, requestIds = [base.requestId, data.requestId].filter(part => part != null), formIds = [form.formId, nested.id].filter(part => part != null);
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  const label = typeof status === 'string' ? status.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
  const code = object(base.flowStatus) ? base.flowStatus.code : undefined;
  if (!requestIds.length || requestIds.some(part => part !== value.targetRequestId) || base.workflowId !== target.workflowId ||
    (data.workflowId != null && data.workflowId !== target.workflowId) || (form.module != null && form.module !== 'workflow') ||
    (code != null && code !== 0 && code !== 6 && code !== '0' && code !== '6') ||
    !formIds.length || formIds.some(part => part !== target.formId) || base.userId !== operator.operatorId || base.canEdit !== true ||
    !['待提交', '草稿', 'draft', 'pending', 'pending submission'].includes(label) || !Array.isArray(data.workflowRequestLogs) || data.workflowRequestLogs.length > 1000 ||
    data.workflowRequestLogs.some(log => !object(log) || typeof log.logType !== 'string' || !log.logType.trim() || log.logType.trim().toUpperCase() === 'SUBMIT')) {
    throw new CliError('OA_EXPENSE_INVOICE_VERIFY_TARGET_INVALID', 'The invoice verification target is not this operator-owned editable pending expense draft.', { exitCode: 6 });
  }
  client.budget.check(); operator.query();
  return hashWriteInput({ contract, protocolHash: invoiceVerificationProtocolHash, target, targetRequestId: value.targetRequestId, operatorId: operator.operatorId, invoice: value.invoice });
}
function zero(value: unknown): boolean { return value === 0 || value === '0'; }
function verificationReply(value: unknown, infoId: string): void {
  if (!object(value) || !object(value.message) || !zero(value.message.errcode) || (Object.hasOwn(value, 'errcode') && !zero(value.errcode)) || !object(value.data)) invalidReply();
  const data = value.data;
  if ((data.fail !== undefined && data.fail !== false) || (data.res_base != null && (!object(data.res_base) || !zero(data.res_base.ret))) ||
    !object(data.info) || data.info.id !== infoId || (data.info.fid != null && data.info.fid !== infoId) || (data.info.ret !== undefined && !zero(data.info.ret))) invalidReply();
  const pro = object(data.info.comm_info) && object(data.info.comm_info.pro) ? data.info.comm_info.pro : null;
  const valid = pro?.valid;
  if (pro && Object.hasOwn(pro, 'valid') && valid !== true && valid !== 1 && valid !== '1' && valid !== 'true') {
    if (valid !== false && valid !== 0 && valid !== '0' && valid !== 'false') invalidReply();
    throw new CliError('OA_INVOICE_VERIFICATION_REJECTED', 'OA returned an explicit non-verified invoice verdict.', { exitCode: 6 });
  }
}
function invalidReply(): never { throw new CliError('OA_INVOICE_VERIFICATION_RESPONSE_INVALID', 'OA did not bind this invoice verification result to the exact known invoice entity.', { exitCode: 6 }); }
async function preflight(client: OaClient, value: ExpenseInvoiceVerifyInput) {
  const operator = await verifyOaOperator(client), fingerprint = await targetProof(client, value, operator);
  return { operator, fingerprint };
}

/** The caller owns the target and invoice claims. An already verified entity needs only live evidence. */
export async function ensureExpenseInvoiceVerified(client: OaClient, operator: VerifiedOaOperator, invoice: ExpenseInvoiceGuardInput,
  tracker: TrackedExecution, stepId: string, primary = false): Promise<string> {
  const guard = new OaExpenseInvoiceGuard({ client, operator });
  if ((await guard.check([invoice], { requireAuthenticity: false })).allAuthentic) {
    return primary ? tracker.step(observedAuthenticityStep, async () => invoice.infoId, { primary: true }) : invoice.infoId;
  }
  return tracker.step(stepId, async () => {
    const acknowledgement = await client.request({ method: 'POST', path: verifyPath, invoiceVerify: {
      tenantKey: client.profile.connection.tenantKey, userid: operator.operatorId, infoId: invoice.infoId,
    } }, { preserveNumbers: true, signal: client.budget.signal });
    verificationReply(acknowledgement, invoice.infoId);
    await guard.check([invoice]);
    return invoice.infoId;
  }, { primary });
}

/** A tracked, potentially quota-consuming OA verification; never uploads, imports, links or submits. */
export async function runExpenseInvoiceVerify(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseInvoiceVerifyResult> {
  const value = input(raw), execution = context.execution ?? {};
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.expense.invoice.verify.', { exitCode: 2 });
    return result(value, null, 'not-run', true);
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) throw new CliError('CONFIRMATION_REQUIRED', 'Confirm this potentially quota-consuming invoice verification explicitly.', { exitCode: 10 });
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable idempotency key for invoice verification.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) notFound();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget), target = requireExpenseInvoiceBinding(profile, value.expenseType);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to this OA profile before preparing invoice verification.', { exitCode: 3 });
    const local = openOaState(profile, budget, action !== 'reconcile');
    let prior: ExecutionRecord | undefined, priorSummary: PublicExecutionSummary | undefined; let writeScope: ExecutionScope;
    try {
      const applicationScope = local.getAuthBinding(profile.binding); if (!applicationScope) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation: invoiceVerifyOperation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined; if (executionId && !prior) notFound();
      if (prior) {
        if (prior.operation !== invoiceVerifyOperation) notFound();
        if (prior.inputHash !== digest(value, target, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT', 'Invoice verification facts or target binding differ from the original plan.', { exitCode: 6 });
        if (action === 'reconcile' && local.abandonExpiredUndispatchedExpense(applicationScope, prior.executionId)) {
          prior = local.getExecution(writeScope, { executionId: prior.executionId })!;
        }
        priorSummary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!; assertRecordedTarget(prior, value, priorSummary);
        if (action === 'reconcile') requireVerificationEvidence(prior);
        else {
          if (prior.status === 'succeeded') return result(value, priorSummary, 'cached');
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'This verification failed before dispatch; inspect its original state.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(priorSummary);
          if (action === 'prepare') return result(value, priorSummary, 'not-run');
        }
      }
    } finally { local.close(); }
    if (action !== 'reconcile') assertOaWorkflowWriteTarget(profile.connection, value.targetRequestId);
    budget.check();
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) throw new CliError('OA_EXPENSE_CONTEXT_CHANGED', 'The fixed verification application context changed before execution.', { exitCode: 6 });
      if (action === 'reconcile') {
        const current = client.state.getExecution(writeScope, { executionId: prior!.executionId }); if (!current || current.operation !== invoiceVerifyOperation) notFound();
        requireVerificationEvidence(current); const summary = TrackedExecution.status(client.state, writeScope, { executionId: current.executionId })!; assertRecordedTarget(current, value, summary);
        const operator = await verifyOaOperator(client); await new OaExpenseInvoiceGuard({ client, operator }).check([value.invoice]);
        if (!client.state.releaseExpenseInvoiceVerification(client.scope, current.executionId, value.targetRequestId, value.invoice.infoId)) throw new RecoveryError(summary);
        return result(value, summary, 'live');
      }
      const checked = prior ? undefined : await preflight(client, value);
      if (checked) await new OaExpenseInvoiceGuard({ client, operator: checked.operator }).check([value.invoice], { requireAuthenticity: false });
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation: invoiceVerifyOperation, recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash, operatorId: requireOaOperatorId(client.profile.connection.operatorId) }),
        operationVersion: checked!.fingerprint, inputHash: digest(value, target, checked!.fingerprint), ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(value, TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run');
      let claimedHere = false, verifiedNow = false;
      let summary: PublicExecutionSummary;
      try {
        summary = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId, operation: invoiceVerifyOperation,
          inputHash: digest(value, target, prepared.operationVersion), operationVersion: prepared.operationVersion, signal: client.budget.signal }, async tracker => {
          const fresh = await preflight(client, value);
          if (fresh.fingerprint !== prepared.operationVersion) throw new CliError('OA_INVOICE_VERIFICATION_PLAN_CHANGED', 'The expense verification plan changed before dispatch.', { exitCode: 6 });
          client.state.claimExpenseResources(client.scope, prepared.executionId, value.targetRequestId,
            [{ kind: 'invoice', resourceKey: hashWriteInput(['invoice', value.invoice.number]) }]);
          claimedHere = true;
          const verifiedId = await ensureExpenseInvoiceVerified(client, fresh.operator, value.invoice, tracker, verifyStep, true);
          client.state.releaseExpenseInvoiceVerification(client.scope, prepared.executionId, value.targetRequestId, verifiedId, true);
          verifiedNow = true;
          return verifiedId;
        });
      } catch (failure) {
        try {
          if (claimedHere && !client.state.releaseExpenseInvoiceVerification(client.scope, prepared.executionId, value.targetRequestId)) {
            client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, value.targetRequestId);
          }
        } catch { /* Preserve the original execution evidence. */ }
        throw failure;
      }
      client.markCommitted(); return result(value, summary, verifiedNow ? 'live' : 'cached');
    }, { requireOperator: true }); } catch (failure) { if (action === 'reconcile' && priorSummary) throw new RecoveryError(priorSummary); throw failure; }
  } finally { budget.dispose(); }
}
