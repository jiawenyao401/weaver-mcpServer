import { assertOaWorkflowWriteTarget, createOaWorkflowDraft, saveOaWorkflowForm } from '../../providers/oa/workflow.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { assertExpenseWorkflowInScope } from '../../providers/oa/specialized-templates.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { snapshotOaMaterials, OaAttachmentUploader, type OaAttachmentSnapshot } from '../../providers/oa/attachments.js';
import { oaInvoiceExtension } from '../../providers/oa/attachment-format.js';
import { checkInvoiceMaterials, invoiceMaterialIssues } from '../../providers/oa/invoice-materials.js';
import { requireTravelExpenseBinding, expenseFormId, expensePendingFacts, type ExpenseInput } from './expense-form.js';
import { prepareTravelWorkflowDraft, runExpense } from './expense.js';
import { oaDraftContext, type OaDraftContext } from '../../providers/oa/draft-execution.js';
import { oaFormUrl, oaWorkflowWriteReceipt, type OaWorkflowWriteReceipt } from '../../providers/oa/form-url.js';
import { createInvoiceAdmission, invoiceMaterialFacts, verifyStoredInvoice, invoiceAdmissionProtocolHash, ofdAdmissionProtocolHash } from './expense-invoice.js';
import { ensureExpenseInvoiceVerified, invoiceVerificationProtocolHash } from './expense-invoice-verify.js';
import { OaExpenseInvoiceGuard } from '../../providers/oa/invoice-eligibility.js';
import { inspectInvoiceLinkTarget, validateInvoiceLinkMetadata, type InvoiceLinkInput } from './expense-invoice-link-form.js';
import { expenseDraftPosition, readExpenseTargetSnapshot } from './expense-amend-form.js';
import type { InvoiceUploadAck, InvoiceSavedAck } from '../../providers/oa/invoice-admission.js';
import { hasWorkflowInvoices, validateExpenseWorkflowInput, type ExpenseWorkflowInput, type WorkflowInvoiceMaterial } from './expense-workflow-input.js';

const operation = 'oa.expense.draft', contract = 'travel-invoice-workflow-v4';
const verifiedContract = 'travel-invoice-workflow-v3';
const admissionContract = 'travel-invoice-workflow-v2', legacyContract = 'travel-invoice-workflow-v1';
type WorkflowContract = typeof contract | typeof verifiedContract | typeof admissionContract | typeof legacyContract;
const hasVerifiedInvoices = (version: WorkflowContract) => version === contract || version === verifiedContract;
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
export interface ExpenseWorkflowResult {
  mode: 'incomplete'; businessComplete: false; draftSaved: boolean; invoicesLinkedToDraft: boolean;
  execution: PublicExecutionSummary | null; requestId: string | null; formUrl: string | null; readback: 'not-run' | 'live' | 'cached';
  receipt: OaWorkflowWriteReceipt | null;
  serverDefaultsPresent: boolean | null; repeatedNoticeTruncated: boolean | null;
  materialCount: number; invoiceMaterialCount: number; missingFacts: readonly string[]; dryRun: boolean;
  workflowComplete: boolean; invoiceInfoIds: string[]; pendingClaimCount: number; claimAmountsConfirmed: boolean;
  oaContext?: OaDraftContext | null;
  revision: string | null; travelRowIndices: number[];
}
function fail(code: string, message: string, exitCode = 6): never { throw new CliError(code, message, { exitCode }); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function missing(): never { return fail('EXECUTION_NOT_FOUND', 'No default invoice-workflow execution exists in this application and operator scope.'); }
function changed(): never { return fail('OA_EXPENSE_WORKFLOW_PLAN_CHANGED', 'The fixed expense source, people, template or draft changed. No pending write was replayed.'); }
function supportInput(input: ExpenseWorkflowInput): ExpenseInput {
  return { ...input, materials: input.materials.filter(material => material.kind === 'support') };
}
function invoices(input: ExpenseWorkflowInput) {
  return input.materials.flatMap((material, index) => material.kind === 'invoice' ? [{ material, index }] : []);
}
function digest(input: ExpenseWorkflowInput, files: readonly OaAttachmentSnapshot[], profile: Profile, version: string, activeContract: WorkflowContract = contract): string {
  return hashWriteInput({ contract: activeContract, input, target: requireTravelExpenseBinding(profile), version,
    files: files.map(({ path, name, byteLength, sha256 }) => ({ path, name, byteLength, sha256 })) });
}
function receipt(summary: PublicExecutionSummary, name: string): string | null {
  const step = summary.steps.find(step => step.stepId === name);
  return step?.status === 'succeeded' && id(step.objectId) ? step.objectId : null;
}
function requestId(summary: PublicExecutionSummary): string | null {
  const values = [summary.objectId, summary.steps.find(step => step.stepId === 'workflow-create')?.objectId].filter(value => value != null);
  if (!values.length) return null;
  if (!values.every(id) || new Set(values).size !== 1) throw new RecoveryError(summary);
  return values[0]!;
}
function invoiceIds(summary: PublicExecutionSummary, input: ExpenseWorkflowInput): string[] {
  return invoices(input).map(({ index }) => receipt(summary, `invoice.${index}.reuse`) ?? receipt(summary, `invoice.${index}.save`)).filter(id);
}
function checkpoint(summary: PublicExecutionSummary, prefix: string): string | null {
  const steps = summary.steps.filter(step => step.stepId.startsWith(prefix) && step.status === 'succeeded');
  if (steps.length !== 1 || steps[0]!.objectId !== requestId(summary)) return null;
  const value = steps[0]!.stepId.slice(prefix.length);
  return /^[a-f0-9]{64}$/u.exec(value)?.[0] === value ? value : null;
}
function result(input: ExpenseWorkflowInput, summary: PublicExecutionSummary | null, readback: ExpenseWorkflowResult['readback'],
  { complete = false, draftSaved = complete, authentic = false, defaults = null, dryRun = false, profile, showLink = draftSaved, position }: {
    complete?: boolean; draftSaved?: boolean; authentic?: boolean; defaults?: boolean | null; dryRun?: boolean; profile?: Profile; showLink?: boolean;
    position?: ReturnType<typeof expenseDraftPosition>;
  } = {}): ExpenseWorkflowResult {
  const rows = invoices(input), pending = rows.filter(({ material }) => material.claimedAmount === undefined).length;
  const missingFacts = draftSaved ? expensePendingFacts.filter(fact => fact !== '结构化发票记录及验真尚未完成') : [...expensePendingFacts];
  if (draftSaved) {
    if (!authentic) missingFacts.push('发票验真与最终报销资格待核实');
    if (!complete) missingFacts.push('发票专栏关联待完成');
  }
  const savedRequestId = summary ? requestId(summary) : null;
  const formUrl = oaFormUrl(profile?.connection, showLink ? savedRequestId : null);
  return { mode: 'incomplete', businessComplete: false, draftSaved, invoicesLinkedToDraft: complete,
    execution: summary, requestId: savedRequestId, formUrl, revision: position?.revision ?? null, travelRowIndices: position?.travelRowIndices ?? [],
    receipt: oaWorkflowWriteReceipt(savedRequestId, draftSaved ? 'draft-saved' : null, formUrl, summary), readback, serverDefaultsPresent: defaults,
    repeatedNoticeTruncated: complete ? false : null, materialCount: input.materials.length, invoiceMaterialCount: rows.length,
    missingFacts, dryRun, workflowComplete: complete, invoiceInfoIds: summary ? invoiceIds(summary, input) : [],
    pendingClaimCount: pending, claimAmountsConfirmed: pending === 0, oaContext: profile ? oaDraftContext(profile) : null };
}
async function read(client: OaClient, operator: Awaited<ReturnType<typeof prepareTravelWorkflowDraft>>['operator'], target: string) {
  return client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: target }) }, { signal: client.budget.signal, preserveNumbers: true });
}
function linkInput(input: ExpenseWorkflowInput, target: string, revision: string, ids: readonly string[]): InvoiceLinkInput {
  const rows = invoices(input);
  if (ids.length !== rows.length || !ids.every(id) || new Set(ids).size !== ids.length) changed();
  return { mode: 'invoice-link', targetRequestId: target, expectedRevision: revision,
    invoices: rows.map(({ material }, index) => ({ infoId: ids[index]!, ...invoiceMaterialFacts(material), description: material.description,
      ...(material.claimedAmount === undefined ? {} : { claimedAmount: material.claimedAmount }) })) };
}
async function resolveInvoice(client: OaClient, operator: Awaited<ReturnType<typeof prepareTravelWorkflowDraft>>['operator'], material: WorkflowInvoiceMaterial): Promise<string | null> {
  return new OaExpenseInvoiceGuard({ client, operator }).match(invoiceMaterialFacts(material));
}
async function preflight(client: OaClient, input: ExpenseWorkflowInput, checkPool: boolean, activeContract: WorkflowContract = contract) {
  const main = await prepareTravelWorkflowDraft(client, supportInput(input), activeContract !== contract);
  const metadata = validateInvoiceLinkMetadata(await new OaFormReader({ request: client.request, operator: main.operator, budget: client.budget }).fields({ formId: expenseFormId }));
  if (checkPool) for (const row of invoices(input)) await resolveInvoice(client, main.operator, row.material);
  return { main, metadata, version: hashWriteInput({ contract: activeContract, main: main.fingerprint,
    invoiceMetadata: metadata, target: requireTravelExpenseBinding(client.profile),
    ...(activeContract === legacyContract ? {} : { invoiceProtocolHash: invoices(input).some(({ material }) => oaInvoiceExtension(material.path) === 'ofd')
      ? ofdAdmissionProtocolHash : invoiceAdmissionProtocolHash }),
    ...(hasVerifiedInvoices(activeContract) ? { invoiceVerificationProtocolHash } : {}) }) };
}

/** A fixed default task: one ledger, frozen originals, dedicated invoice entities, one final verified draft. */
export async function runExpenseWorkflow(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseWorkflowResult> {
  const input = validateExpenseWorkflowInput(raw), options = context.execution ?? {};
  if (options.dryRun) {
    if (action !== 'direct') fail('INVALID_INPUT', 'Use dry-run only on the default draft operation.', 2);
    return result(input, null, 'not-run', { dryRun: true });
  }
  if ((action === 'direct' || action === 'apply') && options.confirm !== true) fail('CONFIRMATION_REQUIRED', 'Confirm the draft workflow, including invoice admission, potentially quota-consuming verification and linking.', 10);
  if (action === 'direct' && !options.idempotencyKey) fail('IDEMPOTENCY_KEY_REQUIRED', 'Use one stable idempotency key for the complete default workflow.', 2);
  if ((action === 'apply' || action === 'reconcile') && !executionId) missing();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const files = await snapshotOaMaterials(input.materials.map(material => material.path), { signal: budget.signal, fileReadPolicy: context.fileReadPolicy });
    const materials = input.materials.map((material, index) => material.kind === 'invoice'
      ? { path: material.path, kind: 'invoice', sha256: material.sha256, invoice: material.invoice }
      : { path: material.path, kind: 'support', sha256: material.sha256 ?? files[index]!.sha256 });
    const checkedMaterials = await checkInvoiceMaterials({ materials }, { signal: budget.signal, fileReadPolicy: context.fileReadPolicy });
    if (checkedMaterials.status !== 'consistent' || input.materials.some((material, index) => material.sha256 !== undefined && material.sha256 !== files[index]!.sha256)) {
      throw new CliError('OA_EXPENSE_INVOICE_FACTS_UNRESOLVED', 'Resolve invoice source facts and duplicate materials before the workflow makes any OA write.',
        { exitCode: 6, details: invoiceMaterialIssues(checkedMaterials) });
    }
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget);
    const binding = requireTravelExpenseBinding(profile);
    if (!await hasOaState(profile, budget)) fail('OA_LOGIN_REQUIRED', 'Log in before preparing the default expense workflow.', 3);
    const local = openOaState(profile, budget, true);
    let prior: ExecutionRecord | undefined, old: PublicExecutionSummary | undefined;
    let writeScope: ExecutionScope, activeContract: WorkflowContract = contract;
    try {
      const app = local.getAuthBinding(profile.binding); if (!app) fail('OA_LOGIN_REQUIRED', 'Log in before preparing the default expense workflow.', 3);
      writeScope = oaWriteScope(profile, app);
      const locator = executionId ? { executionId } : options.idempotencyKey ? { operation, idempotencyKey: options.idempotencyKey } : null;
      prior = locator ? local.getExecution(writeScope, locator) : undefined;
      if (executionId && !prior) missing();
      if (prior) {
        if (prior.operation !== operation) missing();
        const { inputHash, operationVersion } = prior;
        const known = ([contract, verifiedContract, admissionContract, legacyContract] as const).find(candidate =>
          inputHash === digest(input, files, profile, operationVersion, candidate));
        if (!known) fail('IDEMPOTENCY_CONFLICT', 'The workflow facts, originals or template differ from the original execution.');
        activeContract = known;
        old = TrackedExecution.status(local, writeScope, { executionId: prior.executionId })!;
        if (action !== 'reconcile') {
          if (prior.status === 'succeeded') return result(input, old, 'cached', { complete: true, authentic: hasVerifiedInvoices(activeContract), profile, showLink: action !== 'prepare' });
          if (prior.status === 'failed') fail('EXECUTION_ALREADY_FAILED', 'The workflow failed before dispatch; inspect its original execution.');
          if (prior.status !== 'prepared') throw new RecoveryError(old);
          if (!hasVerifiedInvoices(activeContract)) changed();
        } else if (!requestId(old)) throw new RecoveryError(old);
      }
    } finally { local.close(); }
    if (action !== 'reconcile') {
      assertExpenseWorkflowInScope(binding.workflowId);
      if (action === 'prepare' && old) return result(input, old, 'not-run', { profile });
    }
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(writeScope)) changed();
      if (action === 'reconcile') {
        const original = old!;
        const target = requestId(original)!, invoiceRows = invoices(input), ids = invoiceIds(original, input);
        const plan = await preflight(client, input, false, activeContract);
        if (plan.version !== original.operationVersion || ids.length !== invoiceRows.length) throw new RecoveryError(original);
        const base = checkpoint(original, 'created-base.'); if (!base) throw new RecoveryError(original);
        const desired = linkInput(input, target, base, ids), operator = plan.main.operator, binding = requireTravelExpenseBinding(client.profile);
        const linkStep = original.steps.find(step => step.stepId === 'workflow-link');
        if (hasVerifiedInvoices(activeContract) && !linkStep) {
          const dispatched = invoiceRows.flatMap(({ index }, position) => {
            const stepId = `invoice.${index}.authenticity`, infoId = ids[position]!;
            const step = original.steps.find(part => part.stepId === stepId && part.status !== 'failed');
            if (!step) return [];
            if ((step.status === 'succeeded' || step.objectId !== null) && step.objectId !== infoId) throw new RecoveryError(original);
            return [{ stepId, infoId }];
          });
          if (!dispatched.length) throw new RecoveryError(original);
          const observed = inspectInvoiceLinkTarget(await read(client, operator, target), desired, operator.operatorId, binding);
          const guard = await new OaExpenseInvoiceGuard({ client, operator }).check(desired.invoices, { requireAuthenticity: false });
          const authenticIds = new Set(guard.invoices.filter(invoice => invoice.authenticityVerified).map(invoice => invoice.infoId));
          if (dispatched.some(({ infoId }) => !authenticIds.has(infoId))) throw new RecoveryError(original);
          if (!client.state.confirmUnlinkedExpenseWorkflowVerification(client.scope, original.executionId, target, dispatched)) {
            throw new RecoveryError(original);
          }
          return result(input, original, 'live', { draftSaved: true, authentic: guard.allAuthentic, profile: client.profile, position: expenseDraftPosition(observed.snapshot) });
        }
        const preserved = checkpoint(original, 'link-base.'); if (!linkStep || linkStep.status === 'failed' || !preserved) throw new RecoveryError(original);
        for (const [position, { material }] of invoiceRows.entries()) {
          await verifyStoredInvoice(client, operator, ids[position]!, invoiceMaterialFacts(material));
        }
        const observed = inspectInvoiceLinkTarget(await read(client, operator, target), desired, operator.operatorId, binding, { after: true, requireEditable: false });
        if (observed.preservedFingerprint !== preserved) throw new RecoveryError(original);
        client.state.confirmExpenseResources(client.scope, original.executionId, target, 'linked', true);
        return result(input, original, 'live', { complete: true, authentic: hasVerifiedInvoices(activeContract), profile: client.profile, position: expenseDraftPosition(observed.snapshot) });
      }
      const initial = prior ? undefined : await preflight(client, input, true);
      const prepared = prior ?? client.state.getExecution(writeScope, { executionId: TrackedExecution.prepare(client.state, writeScope, {
        operation, operationVersion: initial!.version, inputHash: digest(input, files, client.profile, initial!.version),
        recoveryBinding: deriveRecoveryBinding({ profile: client.profile.profile, binding: client.profile.binding, contextHash: client.profile.contextHash,
          operatorId: requireOaOperatorId(client.profile.connection.operatorId) }), ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(input, TrackedExecution.status(client.state, writeScope, { executionId: prepared.executionId })!, 'not-run', { profile: client.profile });
      let defaults: boolean | null = null, target: string | null = null, complete = false;
      let position: ReturnType<typeof expenseDraftPosition> | undefined;
      let summary: PublicExecutionSummary;
      try { summary = await TrackedExecution.apply(client.state, writeScope, { executionId: prepared.executionId, operation,
        operationVersion: prepared.operationVersion, inputHash: prepared.inputHash, signal: client.budget.signal }, async tracker => {
        const current = await preflight(client, input, true, activeContract); if (current.version !== prepared.operationVersion) changed();
        const { operator } = current.main, uploaded: string[] = [];
        const uploader = new OaAttachmentUploader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey });
        for (let i = 0; i < input.materials.length; i++) if (input.materials[i]!.kind === 'support') {
          uploaded.push(await tracker.step(`support.${i}`, async () => (await uploader.upload(files[i]!)).fileId));
        }
        const form = current.main.materialize(uploaded);
        target = await tracker.step('workflow-create',
          () => createOaWorkflowDraft(client, operator, requireTravelExpenseBinding(client.profile).workflowId, form.form), { primary: true });
        assertOaWorkflowWriteTarget(client.profile.connection, target);
        const createdRaw = await read(client, operator, target);
        const observed = await form.verifySaved(createdRaw, target);
        defaults = observed.serverDefaultsPresent;
        const created = observed.position ?? readExpenseTargetSnapshot(createdRaw, target, operator.operatorId, requireTravelExpenseBinding(client.profile));
        await tracker.step(`created-base.${created.revision}`, async () => target!);
        // Reserve the invoice numbers before admission so concurrent task keys cannot
        // both observe absence and upload/save the same invoice. Unknown admissions retain
        // this reservation; only proven unlinked, resolved work may release it.
        const invoiceRows = invoices(input);
        client.state.claimExpenseResources(client.scope, prepared.executionId, target,
          invoiceRows.map(({ material }) => ({ kind: 'invoice', resourceKey: hashWriteInput(['invoice', invoiceMaterialFacts(material).number]) })));
        const ids: string[] = [], provider = createInvoiceAdmission(client, operator);
        for (const { material, index } of invoiceRows) {
          const existing = await resolveInvoice(client, operator, material), facts = invoiceMaterialFacts(material);
          if (existing) { ids.push(await tracker.step(`invoice.${index}.reuse`, async () => existing));continue; }
          let upload: InvoiceUploadAck | undefined;
          await tracker.stepReceipts(`invoice.${index}.upload`, async () => { upload = await provider.upload(files[index]!);return upload.knownIds; }, { maxReceipts: 100 });
          const original = provider.validateUpload(upload!);
          let saved: InvoiceSavedAck | undefined;
          await tracker.stepReceipts(`invoice.${index}.save`, async () => { saved = await provider.save(original);return saved.knownIds; }, { maxReceipts: 100 });
          const recognized = provider.validateRecognition(saved!, facts);
          await verifyStoredInvoice(client, operator, recognized.infoId, facts);
          await tracker.step(`invoice.${index}.verified`, async () => recognized.infoId);
          ids.push(recognized.infoId);
        }
        const desired = linkInput(input, target, created.revision, ids);
        const finalPlan = await preflight(client, input, false, activeContract); if (finalPlan.version !== prepared.operationVersion) changed();
        const beforeRaw = await read(client, finalPlan.main.operator, target);
        const link = inspectInvoiceLinkTarget(beforeRaw, desired, operator.operatorId, requireTravelExpenseBinding(client.profile));
        for (const [position, invoice] of desired.invoices.entries()) {
          await ensureExpenseInvoiceVerified(client, finalPlan.main.operator, invoice, tracker, `invoice.${invoiceRows[position]!.index}.authenticity`);
        }
        await tracker.step(`link-base.${link.preservedFingerprint}`, async () => target!);
        // Recheck live facts while holding the association reservation, including metadata
        // and the complete original draft snapshot, immediately before the financial write.
        await new OaExpenseInvoiceGuard({ client, operator: finalPlan.main.operator }).check(desired.invoices);
        const lockedPlan = await preflight(client, input, false, activeContract);
        if (lockedPlan.version !== prepared.operationVersion) changed();
        const lockedOperator = lockedPlan.main.operator;
        const lockedRaw = await read(client, lockedOperator, target);
        if (readExpenseTargetSnapshot(lockedRaw, target, operator.operatorId, requireTravelExpenseBinding(client.profile)).revision !== created.revision) changed();
        inspectInvoiceLinkTarget(lockedRaw, desired, operator.operatorId, requireTravelExpenseBinding(client.profile));
        await tracker.step('workflow-link', async () => {
          await saveOaWorkflowForm(client, lockedOperator, target!, link.form);
          return target!;
        });
        const after = inspectInvoiceLinkTarget(await read(client, lockedOperator, target), desired, operator.operatorId, requireTravelExpenseBinding(client.profile), { after: true, requireEditable: false });
        if (after.preservedFingerprint !== link.preservedFingerprint) changed();
        const afterMetadata = validateInvoiceLinkMetadata(await new OaFormReader({ request: client.request, operator: lockedOperator, budget: client.budget }).fields({ formId: expenseFormId }));
        if (afterMetadata !== finalPlan.metadata) changed();
        client.state.confirmExpenseResources(client.scope, prepared.executionId, target, 'linked');
        position = expenseDraftPosition(after.snapshot);complete = true;return target;
      }); } catch (failure) {
        if (target) try {
          if (!client.state.releaseUnlinkedExpenseWorkflow(client.scope, prepared.executionId, target))
            client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, target);
        } catch { /* Original known receipts remain authoritative. */ }
        throw failure;
      }
      client.markCommitted();return result(input, summary, complete ? 'live' : 'cached', {
        complete: complete || summary.status === 'succeeded', authentic: true, defaults, profile: client.profile, ...(position && { position }),
      });
    }, { requireOperator: true });
    } catch (failure) { if (action === 'reconcile' && old) throw new RecoveryError(old);throw failure; }
  } finally { budget.dispose(); }
}

/** Existing draft command is the task entry point; structured invoices never fall back to ordinary files. */
export async function runDefaultExpense(action: Action, input: unknown, context: ExecutionContext, executionId?: string) {
  return hasWorkflowInvoices(input) ? runExpenseWorkflow(action, input, context, executionId) : runExpense(action, input, context, executionId);
}
