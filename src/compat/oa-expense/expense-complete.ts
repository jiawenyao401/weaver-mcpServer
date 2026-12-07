import { assertOaWorkflowWriteTarget, saveOaWorkflowForm, saveOaWorkflowFormPath as savePath } from '../../providers/oa/workflow.js';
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
import { requireTravelExpenseBinding, expenseFormId, expenseFieldMappings } from './expense-form.js';
import { expenseDraftPosition, readExpenseTargetSnapshot, type ExpenseSnapshotRow, type ExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteInputSchema, validateExpenseCompleteInput, buildExpenseCompleteForm, calculateExpenseCompleteTotals,
  validateExpenseCompleteMetadata, verifyExpenseCompleteRows, expenseCompleteFieldMappings,
  type ExpenseCompleteInput, type ExpenseCompleteForm } from './expense-complete-form.js';
import { OaExpenseInvoiceGuard } from '../../providers/oa/invoice-eligibility.js';
import { homeExpenseFieldMappings } from './home-expense-form.js';
import { invoiceExpenseTypeSchema, requireExpenseInvoiceBinding, type InvoiceExpenseType } from './expense-invoice-binding.js';
import { receptionExpenseAttachmentFieldId, receptionInvoiceFields } from './reception-expense-fields.js';

export { expenseCompleteInputSchema } from './expense-complete-form.js';
export const expenseCompleteOperation = 'oa.expense.complete';
const contract = 'travel-expense-complete-v1';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const saveStep = 'complete-form-data';
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
const decimalId = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
const travelStatusFields = ['traveler', 'departureTime', 'origin', 'arrivalTime', 'destination', 'transport'] as const;
const paymentStatusFields = ['payee', 'bank', 'account', 'paymentAmount'] as const;
function fillStatusRowsSchema(keys: readonly string[]) {
  return { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false, required: ['dataIndex', 'missing'],
    properties: { dataIndex: { type: 'integer', minimum: 1 }, missing: { type: 'array', maxItems: keys.length, uniqueItems: true, items: { enum: keys } } } } };
}
export const expenseInspectInputSchema = { type: 'object', additionalProperties: false, required: ['targetRequestId'],
  properties: { targetRequestId: decimalId, expenseType: invoiceExpenseTypeSchema,
    includeFillStatus: { type: 'boolean', description: 'Include the form link and, for travel and home-travel, missing itinerary and payment fields.' } } };
export const expenseInspectOutputSchema = { type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'workflowId', 'formId', 'revision', 'status', 'canEdit', 'dataRows', 'travelRowIndices', 'attachmentIds', 'referencedInvoiceIds', 'assessment'],
  properties: { targetRequestId: decimalId, workflowId: decimalId, formId: decimalId,
    revision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    status: { type: 'object', additionalProperties: false, required: ['code', 'label'], properties: { code: { type: ['string', 'null'] }, label: { type: 'string' } } },
    canEdit: { type: ['boolean', 'null'] }, dataRows: { type: 'integer', minimum: 1, maximum: 1000 },
    travelRowIndices: { type: 'array', maxItems: 1000, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
    expenseRowIndices: { type: 'array', maxItems: 1000, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
    attachmentIds: { type: 'array', maxItems: 1000, items: { type: 'string' } }, referencedInvoiceIds: { type: 'array', maxItems: 1000, items: decimalId },
    assessment: { const: 'not-assessed' }, formUrl: oaFormUrlSchema,
    fillStatus: { type: 'object', additionalProperties: false, required: ['travel', 'payment', 'missingSections', 'recordedTotalAmount'],
      properties: { travel: fillStatusRowsSchema(travelStatusFields), payment: fillStatusRowsSchema(paymentStatusFields),
        missingSections: { type: 'array', uniqueItems: true, maxItems: 2, items: { enum: ['travel', 'payment'] } },
        recordedTotalAmount: { type: ['string', 'null'], pattern: '^[0-9]{1,12}(?:\\.[0-9]{1,2})?$' } } } } };
export interface ExpenseCompleteResult {
  targetRequestId: string; formUrl: string | null; execution: PublicExecutionSummary | null; completeDraftObserved: boolean;
  receipt: OaWorkflowWriteReceipt | null;
  revision: string | null; readback: 'not-run' | 'live' | 'cached'; preservedFieldsMatched: boolean | null;
  invoiceCount: number; totalAmount: string; businessComplete: boolean; dryRun: boolean;
}
export const expenseCompleteOutputSchema = { type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'execution', 'completeDraftObserved', 'revision', 'readback', 'preservedFieldsMatched', 'invoiceCount', 'totalAmount', 'businessComplete', 'dryRun'],
  properties: { targetRequestId: decimalId, formUrl: oaFormUrlSchema, execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, completeDraftObserved: { type: 'boolean' },
    receipt: oaWorkflowWriteReceiptSchema,
    revision: { anyOf: [{ type: 'string', pattern: '^[a-f0-9]{64}$' }, { type: 'null' }] }, readback: { enum: ['not-run', 'live', 'cached'] },
    preservedFieldsMatched: { type: ['boolean', 'null'] }, invoiceCount: { type: 'integer', minimum: 0, maximum: 100 },
    totalAmount: { type: 'string', pattern: '^(?:0|[1-9][0-9]*)\\.[0-9]{2}$' }, businessComplete: { type: 'boolean' }, dryRun: { type: 'boolean' } } };
function missing(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No completion execution exists in this application and operator scope.', { exitCode: 6 }); }
function conflict(): never { throw new CliError('OA_EXPENSE_COMPLETE_CONFLICT', 'The complete source revision or preserved fields changed. Do not overwrite the draft.', { exitCode: 6 }); }
function key(field: { fieldId: string; dataIndex?: number | null }): string { return `${field.fieldId}:${field.dataIndex ?? 'main'}`; }
function optionIds(row: ExpenseSnapshotRow | undefined): string[] {
  if (!row) return [];
  return row.dataOptions.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.optionId !== 'string') conflict();
    return value.optionId;
  });
}
function expectedForm(input: ExpenseCompleteInput, operatorId: string): ExpenseCompleteForm {
  const form = buildExpenseCompleteForm(input, { operatorId });
  if (form.dataDetails.length > 1000) throw new CliError('OA_EXPENSE_COMPLETE_LIMIT', 'The rendered form exceeds the supported bounded readback size.', { exitCode: 2 });
  return form;
}
function controlledKeys(form: ExpenseCompleteForm): Set<string> {
  return new Set(form.dataDetails.filter(row => row.fieldId !== expenseFieldMappings.attachments.fieldId).map(key));
}
/** Full snapshots are never stored; this projection retains all values outside the controlled write set. */
export function preservedExpenseFingerprint(snapshot: ExpenseTargetSnapshot, form: ExpenseCompleteForm): string {
  const controlled = controlledKeys(form);
  const rows = snapshot.rows.filter(row => !controlled.has(key(row)));
  const extra = snapshot.rows.filter(row => controlled.has(key(row)) && Object.keys(row.extra).length !== 0)
    .map(row => ({ key: key(row), extra: row.extra }));
  return hashWriteInput({ contract, targetRequestId: snapshot.targetRequestId, operatorId: snapshot.operatorId,
    workflowId: snapshot.workflowId, formId: snapshot.formId, formDataId: snapshot.formDataId, rows, extra });
}
function assertAttachments(snapshot: ExpenseTargetSnapshot, input: ExpenseCompleteInput): void {
  const attached = optionIds(snapshot.rows.find(row => row.fieldId === expenseFieldMappings.attachments.fieldId && row.dataIndex === null));
  if (attached.length !== input.attachmentIds.length || attached.some((id, i) => id !== input.attachmentIds[i])) {
    throw new CliError('OA_EXPENSE_COMPLETE_ATTACHMENTS_CHANGED', 'Completion must retain exactly the existing attachments and explicit material decisions.', { exitCode: 6 });
  }
}
/** Prove the proposed sparse replacement can be complete without silently deleting existing active rows. */
function assertProposedTarget(snapshot: ExpenseTargetSnapshot, form: ExpenseCompleteForm): void {
  const rows = new Map(snapshot.rows.map(row => [key(row), row]));
  const byField = new Map(Object.values(expenseCompleteFieldMappings).map(field => [field.fieldId as string, field]));
  for (const desired of form.dataDetails) {
    const definition = byField.get(desired.fieldId)!;
    const current = rows.get(key(desired));
    if (current && current.subFormId !== definition.subFormId) conflict();
    if (desired.fieldId === expenseFieldMappings.attachments.fieldId) continue;
    rows.set(key(desired), { fieldId: desired.fieldId, subFormId: definition.subFormId, dataIndex: desired.dataIndex ?? null,
      detailId: current?.detailId ?? null, rowId: current?.rowId ?? null, formDataId: snapshot.formDataId,
      content: desired.content ?? null, dataOptions: desired.dataOptions ?? [], extra: current?.extra ?? {} });
  }
  verifyExpenseCompleteRows([...rows.values()], form);
}
function plan(profile: Profile, metadata: string, preserved: string): string {
  return hashWriteInput({ contract, target: requireTravelExpenseBinding(profile), metadata, preserved, path: savePath, sparse: true });
}
function digest(input: ExpenseCompleteInput, profile: Profile, version: string): string {
  return hashWriteInput({ contract, input, target: requireTravelExpenseBinding(profile), version });
}
async function snapshot(client: OaClient, operator: VerifiedOaOperator, input: ExpenseCompleteInput, editable: boolean) {
  const raw = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: input.targetRequestId }) },
    { signal: client.budget.signal, preserveNumbers: true });
  client.budget.check(); operator.query();
  return readExpenseTargetSnapshot(raw, input.targetRequestId, operator.operatorId, requireTravelExpenseBinding(client.profile), { requireEditable: editable });
}
async function preflight(client: OaClient, input: ExpenseCompleteInput, after: boolean) {
  const operator = await verifyOaOperator(client), form = expectedForm(input, operator.operatorId);
  const fields = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: expenseFormId });
  const metadata = validateExpenseCompleteMetadata(fields, form), current = await snapshot(client, operator, input, !after);
  assertAttachments(current, input);
  if (after) verifyExpenseCompleteRows(current.rows, form);
  else {
    if (current.revision !== input.expectedRevision) conflict();
    assertProposedTarget(current, form);
    await new OaExpenseInvoiceGuard({ client, operator }).check(input.invoices);
  }
  return { operator, form, current, version: plan(client.profile, metadata, preservedExpenseFingerprint(current, form)), metadata };
}
function result(input: ExpenseCompleteInput, execution: PublicExecutionSummary | null, readback: ExpenseCompleteResult['readback'],
  { revision = null, dryRun = false, connection }: { revision?: string | null; dryRun?: boolean; connection?: Profile['connection'] } = {}): ExpenseCompleteResult {
  const formUrl = oaFormUrl(connection, readback === 'not-run' ? null : input.targetRequestId);
  return { targetRequestId: input.targetRequestId, formUrl, execution, completeDraftObserved: readback !== 'not-run', revision,
    receipt: oaWorkflowWriteReceipt(input.targetRequestId, readback === 'not-run' ? null : 'draft-saved', formUrl, execution),
    readback, preservedFieldsMatched: readback === 'live' ? true : null, invoiceCount: input.invoices.length,
    totalAmount: calculateExpenseCompleteTotals(input).totalAmount, businessComplete: readback !== 'not-run', dryRun };
}
function dispatched(record: ExecutionRecord): void {
  if (!['dispatching', 'uncertain', 'succeeded'].includes(record.status) || !record.steps.some(step => step.stepId === saveStep && step.status !== 'failed')) {
    throw new CliError('OA_EXPENSE_COMPLETE_NOT_DISPATCHED', 'No financial form save was dispatched for this execution.', { exitCode: 6 });
  }
}
function expenseFillStatus(rows: ExpenseSnapshotRow[], home: boolean) {
  const fields = home ? homeExpenseFieldMappings : expenseCompleteFieldMappings;
  const mapped = { ...fields, traveler: home ? homeExpenseFieldMappings.reimbursee : expenseCompleteFieldMappings.traveler,
    destination: home ? homeExpenseFieldMappings.residence : expenseCompleteFieldMappings.arrivalPlace };
  function section(keys: typeof travelStatusFields | typeof paymentStatusFields) {
    const subFormId = mapped[keys[0]].subFormId;
    const values = new Map<number, Set<string>>();
    for (const row of rows) {
      if (row.subFormId !== subFormId || row.dataIndex === null) continue;
      const present = values.get(row.dataIndex) ?? new Set<string>();
      values.set(row.dataIndex, present);
      const name = keys.find(key => mapped[key].fieldId === row.fieldId);
      if (name === undefined) continue;
      const selected = ['Employee', 'City'].includes(mapped[name].componentKey);
      const filled = selected ? row.dataOptions.some(option => option && typeof option === 'object' && !Array.isArray(option) &&
        typeof option.optionId === 'string' && option.optionId.trim() !== '') : typeof row.content === 'string' && row.content.trim() !== '';
      if (filled) present.add(name);
    }
    return [...values].sort(([a], [b]) => a - b).map(([dataIndex, present]) => ({ dataIndex, missing: keys.filter(key => !present.has(key)) }));
  }
  const travel = section(travelStatusFields), payment = section(paymentStatusFields);
  const missingSections: string[] = [];
  if (!travel.length) missingSections.push('travel');
  if (!payment.length) missingSections.push('payment');
  const amount = rows.find(row => row.fieldId === fields.totalAmount.fieldId && row.dataIndex === null)?.content;
  const recordedTotalAmount = typeof amount === 'string' && /^[0-9]{1,12}(?:\.[0-9]{1,2})?$/u.test(amount) ? amount : null;
  return { travel, payment, missingSections, recordedTotalAmount };
}

export async function inspectExpenseTarget(input: { targetRequestId: string; expenseType?: InvoiceExpenseType; includeFillStatus?: boolean }, context: ExecutionContext) {
  return withOaClient(context, async client => {
    const home = input.expenseType === 'home-travel';
    const reception = input.expenseType === 'business-reception';
    const target = requireExpenseInvoiceBinding(client.profile, input.expenseType);
    const operator = await verifyOaOperator(client);
    const raw = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: input.targetRequestId }) },
      { signal: client.budget.signal, preserveNumbers: true });
    const value = readExpenseTargetSnapshot(raw, input.targetRequestId, operator.operatorId, target, { requireEditable: false });
    const fields = home ? homeExpenseFieldMappings : expenseCompleteFieldMappings;
    const attachment = reception ? receptionExpenseAttachmentFieldId : fields.attachments.fieldId;
    const invoice = reception ? receptionInvoiceFields.invoice : fields.invoice;
    const attachmentIds = optionIds(value.rows.find(row => row.fieldId === attachment && row.dataIndex === null));
    const referencedInvoiceIds = value.rows.filter(row => row.fieldId === invoice.fieldId && row.subFormId === invoice.subFormId).flatMap(optionIds);
    if (referencedInvoiceIds.some(id => /^[1-9][0-9]{0,127}$/u.exec(id)?.[0] !== id)) conflict();
    return { targetRequestId: input.targetRequestId, workflowId: value.workflowId, formId: value.formId, ...expenseDraftPosition(value),
      status: { code: value.statusCode, label: value.statusLabel }, canEdit: value.canEdit, dataRows: value.rows.length,
      attachmentIds, referencedInvoiceIds, assessment: 'not-assessed' as const,
      ...(input.includeFillStatus && { formUrl: oaFormUrl(client.profile.connection, value.targetRequestId),
        ...(!reception && { fillStatus: expenseFillStatus(value.rows, home) }) }) };
  }, { requireOperator: true });
}

/** Complete the single configured template using explicit facts. No create, inferred policy or submission. */
export async function runExpenseComplete(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseCompleteResult> {
  const input = validateExpenseCompleteInput(raw), execution = context.execution ?? {};
  expectedForm(input, '1');
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.expense.complete.', { exitCode: 2 });
    return result(input, null, 'not-run', { dryRun: true });
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) throw new CliError('CONFIRMATION_REQUIRED', 'Confirm the explicit complete financial draft replacement.', { exitCode: 10 });
  if (action === 'direct' && !execution.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable completion idempotency key.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget); requireTravelExpenseBinding(profile);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in before preparing financial draft completion.', { exitCode: 3 });
    const local = openOaState(profile, budget, action !== 'reconcile'); let prior: ExecutionRecord | undefined, summary: PublicExecutionSummary | undefined; let writeScope: ExecutionScope;
    try {
      const app = local.getAuthBinding(profile.binding); if (!app) throw new CliError('OA_LOGIN_REQUIRED', 'Log in before preparing completion.', { exitCode: 3 });
      writeScope = oaWriteScope(profile, app);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation: expenseCompleteOperation, idempotencyKey: execution.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== expenseCompleteOperation) missing();
        if (prior.inputHash !== digest(input, profile, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT', 'The complete input differs from its original plan.', { exitCode: 6 });
        if (action === 'reconcile' && local.abandonExpiredUndispatchedExpense(app, prior.executionId)) {
          prior = local.getExecution(writeScope, { executionId: prior.executionId })!;
        }
        summary = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!;
        if (prior.objectId !== null && prior.objectId !== input.targetRequestId) throw new RecoveryError(summary);
        if (action === 'reconcile') dispatched(prior);
        else {
          if (prior.status === 'succeeded') return result(input, summary, 'cached', action === 'prepare' ? {} : { connection: profile.connection });
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'Completion failed before dispatch; inspect status before a new task.', { exitCode: 6 });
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
        return result(input, summary!, 'live', { revision: observed.current.revision, connection: client.profile.connection });
      }
      const checked = prior ? undefined : await preflight(client, input, false);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation: expenseCompleteOperation, operationVersion: checked!.version, inputHash: digest(input, client.profile, checked!.version),
        recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash,
          operatorId: requireOaOperatorId(client.profile.connection.operatorId) }), ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(input, TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run');
      let revision: string | null = null;
      let applied: PublicExecutionSummary;
      try { applied = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId, operation: expenseCompleteOperation,
        operationVersion: prepared.operationVersion, inputHash: digest(input, client.profile, prepared.operationVersion), signal: client.budget.signal }, async tracker => {
        client.state.claimExpenseResources(client.scope, prepared.executionId, input.targetRequestId,
          input.invoices.map(invoice => ({ kind: 'invoice', resourceKey: hashWriteInput(['invoice', invoice.number]) })));
        // Read the revision while holding the local target/invoice reservation, including a transfer from a completed save.
        const fresh = await preflight(client, input, false); if (fresh.version !== prepared.operationVersion) conflict();
        const patch = { ...fresh.form, dataDetails: fresh.form.dataDetails.filter(row => row.fieldId !== expenseFieldMappings.attachments.fieldId) };
        await tracker.step(saveStep, async () => {
          await saveOaWorkflowForm(client, fresh.operator, input.targetRequestId, patch);
          return input.targetRequestId;
        }, { primary: true });
        const after = await snapshot(client, fresh.operator, input, true); assertAttachments(after, input); verifyExpenseCompleteRows(after.rows, fresh.form);
        if (plan(client.profile, fresh.metadata, preservedExpenseFingerprint(after, fresh.form)) !== prepared.operationVersion) conflict();
        client.state.confirmExpenseResources(client.scope, prepared.executionId, input.targetRequestId, 'linked');
        revision = after.revision; return input.targetRequestId;
      }); } catch (failure) {
        try {
          const current = client.state.getExecution(writeScope, { executionId: prepared.executionId });
          if (current?.status === 'failed') client.state.releaseExpenseResources(client.scope, prepared.executionId, input.targetRequestId);
          else if (current?.status !== 'succeeded') client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, input.targetRequestId);
        } catch { /* Keep the original recovery evidence; failed cleanup retains the conservative claim. */ }
        throw failure;
      }
      client.markCommitted(); return result(input, applied, revision ? 'live' : 'cached', { revision, connection: client.profile.connection });
    }, { requireOperator: true });
    } catch (failure) { if (action === 'reconcile' && summary) throw new RecoveryError(summary); throw failure; }
  } finally { budget.dispose(); }
}
