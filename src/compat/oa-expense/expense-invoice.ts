import { Ajv } from 'ajv';
import { isAbsolute } from 'node:path';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionRecord, ExecutionScope } from '../../runtime/state.js';
import { TrackedExecution, RecoveryError, deriveRecoveryBinding, hashWriteInput, executionSummarySchema,
  type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaBudget, pinOaContext, loadOaProfile, hasOaState, openOaState, oaWriteScope, withOaClient, type OaClient, type OaProfile } from './session.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { requireOaOperatorId } from '../../providers/oa/person.js';
import { snapshotOaAttachments, type OaAttachmentSnapshot } from '../../providers/oa/attachments.js';
import { oaInvoiceExtension } from '../../providers/oa/attachment-format.js';
import { invoiceMaterialsInputSchema, invoiceOriginalPathSchema, checkInvoiceMaterials, invoiceMaterialIssues, type InvoiceMaterialsInput } from '../../providers/oa/invoice-materials.js';
import { invoiceExpenseTypeSchema, requireExpenseInvoiceBinding, type InvoiceExpenseType } from './expense-invoice-binding.js';
import { OaInvoiceReader } from '../../providers/oa/invoice.js';
import { invoiceMatchInputSchema, OaExpenseInvoiceGuard } from '../../providers/oa/invoice-eligibility.js';
import { OaInvoiceAdmission, type AdmissionExpectedFacts, type InvoiceUploadAck, type InvoiceSavedAck } from '../../providers/oa/invoice-admission.js';
import { assertOaWorkflowWriteTarget } from '../../providers/oa/workflow.js';

export const invoiceSaveOperation = 'oa.expense.invoice.save';
const contract = 'travel-invoice-personal-file-v2';
const legacyContract = 'travel-invoice-personal-file-v1';
// Frozen v1 hash is needed only to recognize historical inputs; v1 can never dispatch again.
const legacyProtocolHash = 'de698a1fda47d6fda3dcd0cd28c2e48a3be367cd17bb7852c7205940a56b22c3';
// Fixed protocol provenance, not a runtime dependency on either reference implementation.
export const invoiceAdmissionProtocolHash = hashWriteInput({
  sdk: 'cc86d25436d11de4f48b98161b5ef7bc5277d9756f29ecfbeb2a8ba2b57b2942',
  personalFile: '909fe20aeedbef2212358df8afc3aa444727cceeb2e8feeb704402305afe4a30',
  source: 'personal-file', uploadPath: '/api/inc/file/v1/uploadFileSpilit',
  recognitionPath: '/api/inc/biz/v1/ocr',
  body: { fileTypeStr: 'pdf', operate_type: 0, is_save: 0, flag: 13 },
});
const targetPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
export const ofdAdmissionProtocolHash = hashWriteInput({ base: invoiceAdmissionProtocolHash, additionalFileType: 'ofd' });
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Profile = Omit<OaProfile, 'env'>;
type Material = InvoiceMaterialsInput['materials'][number];
export interface ExpenseInvoiceInput { expenseType?: InvoiceExpenseType; targetRequestId: string; material: Material }
interface OcrOriginal { kind: 'invoice'; source: 'oa-ocr'; path: string; sha256: string }
type AdmissionInput = Omit<ExpenseInvoiceInput, 'material'> & { material: Material | OcrOriginal };
export interface ExpenseInvoiceResult {
  targetRequestId: string; infoId: string | null; execution: PublicExecutionSummary | null;
  invoiceSaved: boolean; linkedToDraft: false; readback: 'not-run' | 'live' | 'cached';
  factsMatched: boolean | null; eligibility: 'unknown'; authenticityVerified: false; dryRun: boolean;
  source?: 'oa-ocr'; facts?: AdmissionExpectedFacts | null; reusedExisting?: boolean;
}
const decimalId = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*$' };
const structuredMaterial = invoiceMaterialsInputSchema.properties.materials.items.oneOf[0]!;
const materialSchema = { ...structuredMaterial, properties: { ...structuredMaterial.properties, path: invoiceOriginalPathSchema } };
const originalSchema = { type: 'object', additionalProperties: false, required: ['kind', 'source', 'path', 'sha256'],
  properties: { kind: { const: 'invoice' }, source: { const: 'oa-ocr' }, path: materialSchema.properties.path, sha256: materialSchema.properties.sha256 } };
export const expenseInvoiceInputSchema = {
  type: 'object', additionalProperties: false, required: ['targetRequestId', 'material'],
  properties: { expenseType: invoiceExpenseTypeSchema, targetRequestId: decimalId, material: { oneOf: [materialSchema, originalSchema] } },
  if: { properties: { material: originalSchema } }, then: { anyOf: [
    { properties: { expenseType: invoiceExpenseTypeSchema }, required: ['expenseType'] },
    { properties: { material: { type: 'object', properties: { path: { type: 'string', pattern: '\\.[oO][fF][dD](?![\\s\\S])' } } } } },
  ] },
};
export const expenseInvoiceResultSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'infoId', 'execution', 'invoiceSaved', 'linkedToDraft', 'readback', 'factsMatched', 'eligibility', 'authenticityVerified', 'dryRun'],
  properties: { targetRequestId: decimalId, infoId: { anyOf: [decimalId, { type: 'null' }] },
    source: { const: 'oa-ocr' }, facts: { anyOf: [invoiceMatchInputSchema, { type: 'null' }] }, reusedExisting: { type: 'boolean' },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, invoiceSaved: { type: 'boolean' }, linkedToDraft: { const: false },
    readback: { enum: ['not-run', 'live', 'cached'] }, factsMatched: { type: ['boolean', 'null'] },
    eligibility: { const: 'unknown' }, authenticityVerified: { const: false }, dryRun: { type: 'boolean' } },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<AdmissionInput>(expenseInvoiceInputSchema);
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function input(value: unknown): AdmissionInput {
  if (!validate(value) || !isAbsolute(value.material.path)) {
    throw new CliError('OA_EXPENSE_INVOICE_INPUT_INVALID', 'Provide one PDF or OFD invoice and the explicit target expense draft.', { exitCode: 2 });
  }
  return structuredClone(value);
}
function notFound(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No invoice-save execution exists in this application and operator scope.', { exitCode: 6 }); }
function targetInvalid(): never { throw new CliError('OA_EXPENSE_INVOICE_TARGET_INVALID', 'Select an editable draft owned by this operator in the configured expense template.', { exitCode: 6 }); }
function planChanged(): never { throw new CliError('OA_EXPENSE_INVOICE_PLAN_CHANGED', 'The target draft or invoice plan changed after preparation.', { exitCode: 6 }); }
function recoveryBinding(profile: Profile): string {
  return deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding, contextHash: profile.contextHash,
    operatorId: requireOaOperatorId(profile.connection.operatorId) });
}
function digest(value: AdmissionInput, file: OaAttachmentSnapshot, target: ReturnType<typeof requireExpenseInvoiceBinding>, fingerprint: string, legacy = false): string {
  const { path, name, byteLength, sha256 } = file;
  const protocolHash = oaInvoiceExtension(path) === 'ofd' ? ofdAdmissionProtocolHash : invoiceAdmissionProtocolHash;
  if ('source' in value.material) return hashWriteInput({ contract: value.expenseType === 'home-travel' ? 'home-invoice-personal-file-ocr-v1'
    : value.expenseType === 'business-reception' ? 'reception-invoice-personal-file-ocr-v1' : 'travel-invoice-personal-file-ocr-v1', protocolHash,
    sourceFlag: 13, value, file: { path, name, byteLength, sha256 }, target, fingerprint });
  return hashWriteInput({ contract: legacy ? legacyContract : contract, protocolHash: legacy ? legacyProtocolHash : protocolHash,
    sourceFlag: 13, value, facts: invoiceMaterialFacts(value.material),
    file: { path, name, byteLength, sha256 }, target, fingerprint });
}
function infoIdOf(summary: PublicExecutionSummary): string | null {
  if (summary.objectId === null) return null;
  if (!id(summary.objectId)) throw new RecoveryError(summary);
  return summary.objectId;
}
function result(value: AdmissionInput, execution: PublicExecutionSummary | null, readback: ExpenseInvoiceResult['readback'], dryRun = false,
  facts?: AdmissionExpectedFacts): ExpenseInvoiceResult {
  return { targetRequestId: value.targetRequestId, infoId: execution ? infoIdOf(execution) : null, execution,
    ...('source' in value.material ? { source: 'oa-ocr' as const, facts: readback === 'live' ? facts ?? null : null,
      reusedExisting: !!execution?.steps.some(step => step.stepId === 'invoice-reuse' && step.status === 'succeeded') } : {}),
    invoiceSaved: readback !== 'not-run', linkedToDraft: false, readback,
    factsMatched: readback === 'live' ? true : null, eligibility: 'unknown', authenticityVerified: false, dryRun };
}
export function invoiceMaterialFacts(material: Material): AdmissionExpectedFacts {
  const invoice = material.invoice;
  if (!invoice?.number || !invoice.date || !invoice.buyer || !invoice.totalAmount) {
    throw new CliError('OA_EXPENSE_INVOICE_FACTS_UNRESOLVED', 'Resolve all required invoice facts and evidence before admission.', { exitCode: 6 });
  }
  const clean = (text: string) => text.normalize('NFC').trim();
  return { number: clean(invoice.number.value), date: clean(invoice.date.value), buyer: clean(invoice.buyer.value), totalAmount: clean(invoice.totalAmount.value) };
}
async function targetProof(client: OaClient, value: AdmissionInput, operator: VerifiedOaOperator, requireEditable = true): Promise<string> {
  const target = requireExpenseInvoiceBinding(client.profile, value.expenseType);
  const raw = await client.request({ method: 'GET', path: targetPath, query: operator.query({ requestId: value.targetRequestId }) },
    { preserveNumbers: true, signal: client.budget.signal });
  const data = object(raw.data) ? raw.data : {};
  const base = object(data.workflowBaseInfo) ? data.workflowBaseInfo : {};
  const form = object(data.formData) ? data.formData : {};
  const nested = object(form.form) ? form.form : {};
  const requestIds = [base.requestId, data.requestId].filter(part => part !== undefined && part !== null);
  const formIds = [form.formId, nested.id].filter(part => part !== undefined && part !== null);
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  const label = typeof status === 'string' ? status.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
  const logs = data.workflowRequestLogs;
  const statusCode = object(base.flowStatus) ? base.flowStatus.code : undefined;
  if (!requestIds.length || requestIds.some(part => part !== value.targetRequestId) || base.workflowId !== target.workflowId ||
    (data.workflowId != null && data.workflowId !== target.workflowId) || (form.module != null && form.module !== 'workflow') ||
    !formIds.length || formIds.some(part => part !== target.formId) || base.userId !== operator.operatorId) targetInvalid();
  if (requireEditable && ((statusCode != null && statusCode !== 0 && statusCode !== 6 && statusCode !== '0' && statusCode !== '6') || base.canEdit !== true ||
    !['待提交', '草稿', 'draft', 'pending', 'pending submission'].includes(label) ||
    !Array.isArray(logs) || logs.length > 1000 || logs.some(log => !object(log) ||
      typeof log.logType !== 'string' || !log.logType.trim() || log.logType.trim().toUpperCase() === 'SUBMIT'))) targetInvalid();
  // Admission does not patch this form. Bind stable ownership and template identity,
  // while the fresh pending/editability checks remain mandatory before new writes.
  const protocolHash = oaInvoiceExtension(value.material.path) === 'ofd' ? ofdAdmissionProtocolHash : invoiceAdmissionProtocolHash;
  const fingerprint = hashWriteInput({ contract, protocolHash, sourceFlag: 13, target, targetRequestId: value.targetRequestId,
    operatorId: operator.operatorId });
  client.budget.check(); operator.query();
  return fingerprint;
}
export function createInvoiceReader(client: OaClient, operator: VerifiedOaOperator): OaInvoiceReader {
  return new OaInvoiceReader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey });
}
export function createInvoiceAdmission(client: OaClient, operator: VerifiedOaOperator): OaInvoiceAdmission {
  return new OaInvoiceAdmission({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey });
}
async function requireAbsent(client: OaClient, operator: VerifiedOaOperator, number: string): Promise<void> {
  const found = await createInvoiceReader(client, operator).query({ number });
  if (!found.coverage.complete) throw new CliError('OA_EXPENSE_INVOICE_QUERY_INCOMPLETE', 'Complete visible-pool coverage is required before creating an invoice entity.', { exitCode: 6 });
  if (found.items.length !== 0) throw new CliError('OA_EXPENSE_INVOICE_ALREADY_EXISTS', 'A matching invoice entity is already visible. Inspect it rather than creating another one.', { exitCode: 6 });
}
export async function verifyStoredInvoice(client: OaClient, operator: VerifiedOaOperator, infoId: string, facts: AdmissionExpectedFacts): Promise<void> {
  await createInvoiceAdmission(client, operator).verifyStored(infoId, facts);
  await requireUniqueStoredId(client, operator, infoId, facts.number);
}
async function requireUniqueStoredId(client: OaClient, operator: VerifiedOaOperator, infoId: string, number: string): Promise<void> {
  const found = await createInvoiceReader(client, operator).query({ number });
  if (!found.coverage.complete || found.items.length !== 1 || found.items[0]?.id !== infoId) {
    throw new CliError('OA_EXPENSE_INVOICE_READBACK_MISMATCH', 'The saved invoice is not the unique visible matching entity.', { exitCode: 6 });
  }
}

/** One invoice-material admission, bound to an existing draft. Never patches or submits that draft. */
export async function runExpenseInvoice(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseInvoiceResult> {
  const value = input(raw);
  const options = context.execution ?? {};
  if (options.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.expense.invoice.save.', { exitCode: 2 });
    return result(value, null, 'not-run', true);
  }
  if ((action === 'direct' || action === 'apply') && options.confirm !== true) throw new CliError('CONFIRMATION_REQUIRED', 'Confirm the upload and personal-file invoice admission explicitly.', { exitCode: 10 });
  const original = 'source' in value.material;
  if ((action === 'direct' || original && action === 'prepare') && !options.idempotencyKey) throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'Use a stable idempotency key for invoice admission.', { exitCode: 2 });
  if ((action === 'apply' || action === 'reconcile') && !executionId) notFound();
  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    let facts: AdmissionExpectedFacts | undefined;
    if (!('source' in value.material)) {
      const checked = await checkInvoiceMaterials({ materials: [value.material] }, { signal: budget.signal, fileReadPolicy: context.fileReadPolicy });
      if (checked.status !== 'consistent') throw new CliError('OA_EXPENSE_INVOICE_FACTS_UNRESOLVED', 'Resolve invoice material issues with oa.expense.materials.check before admission.',
        { exitCode: 6, details: invoiceMaterialIssues(checked) });
      facts = invoiceMaterialFacts(value.material);
    }
    const file = (await snapshotOaAttachments([value.material.path], { signal: budget.signal, fileReadPolicy: context.fileReadPolicy }))[0]!;
    if (file.sha256 !== value.material.sha256) throw new CliError('OA_MATERIAL_SOURCE_MISMATCH', 'The invoice original changed after its facts were collected.', { exitCode: 6 });
    const invoiceKey = facts ? hashWriteInput(['invoice', facts.number]) : hashWriteInput(['invoice-original', file.sha256]);
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget), target = requireExpenseInvoiceBinding(profile, value.expenseType);
    if (!await hasOaState(profile, budget)) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to this OA profile before preparing invoice admission.', { exitCode: 3 });
    const local = openOaState(profile, budget, true);
    let prior: ExecutionRecord | undefined, priorSummary: PublicExecutionSummary | undefined;
    let scope: ExecutionScope;
    try {
      const applicationScope = local.getAuthBinding(profile.binding);
      if (!applicationScope) throw new CliError('OA_LOGIN_REQUIRED', 'Log in to this OA profile before preparing invoice admission.', { exitCode: 3 });
      scope = oaWriteScope(profile, applicationScope);
      const locator = executionId ? { executionId } : options.idempotencyKey ? { operation: invoiceSaveOperation, idempotencyKey: options.idempotencyKey } : null;
      prior = locator ? local.getExecution(scope, locator) : undefined;
      if (original && options.idempotencyKey && !executionId) {
        const known = local.getExecutionForRecoveryByKey(recoveryBinding(profile), invoiceSaveOperation, options.idempotencyKey);
        if (known?.executionId !== prior?.executionId) throw new CliError('IDEMPOTENCY_CONFLICT', 'This task key belongs to another application session. Inspect its original execution.', { exitCode: 6 });
      }
      if (executionId && !prior) notFound();
      if (prior) {
        if (prior.operation !== invoiceSaveOperation) notFound();
        const legacy = prior.inputHash !== digest(value, file, target, prior.operationVersion) &&
          prior.inputHash === digest(value, file, target, prior.operationVersion, true);
        if (!legacy && prior.inputHash !== digest(value, file, target, prior.operationVersion)) throw new CliError('IDEMPOTENCY_CONFLICT', 'Invoice facts, source bytes or target binding differ from the original plan.', { exitCode: 6 });
        priorSummary = TrackedExecution.status(local, scope, { executionId: prior.executionId })!;
        if (action !== 'reconcile') {
          if (prior.status === 'succeeded') return result(value, priorSummary, 'cached');
          if (prior.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The invoice-save execution failed before dispatch; inspect status before preparing a new one.', { exitCode: 6 });
          if (prior.status !== 'prepared') throw new RecoveryError(priorSummary);
          if (legacy) planChanged();
        } else if (!infoIdOf(priorSummary)) throw new RecoveryError(priorSummary);
      }
      if (action !== 'reconcile') {
        assertOaWorkflowWriteTarget(profile.connection, value.targetRequestId);
        local.assertInvoiceAdmissionAvailable(applicationScope, value.targetRequestId, invoiceKey, prior?.executionId);
        if (prior && action === 'prepare') return result(value, priorSummary!, 'not-run');
      }
    } finally { local.close(); }
    budget.check();
    try { return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(scope)) throw new CliError('OA_EXPENSE_CONTEXT_CHANGED', 'The fixed invoice-save application context changed.', { exitCode: 6 });
      if (action === 'reconcile') {
        const summary = TrackedExecution.status(client.state, scope, { executionId: prior!.executionId })!;
        const infoId = infoIdOf(summary);
        if (!infoId) throw new RecoveryError(summary);
        const operator = await verifyOaOperator(client);
        if (original) {
          const previouslyVerified = summary.steps.some(step => step.stepId === 'invoice-verified' && step.status === 'succeeded' && step.objectId === infoId);
          if (await targetProof(client, value, operator, !previouslyVerified) !== prior!.operationVersion) planChanged();
          facts = await createInvoiceAdmission(client, operator).readStoredFacts(infoId);
          if (!summary.steps.some(step => step.stepId === 'invoice-preview' && step.status === 'succeeded' &&
            step.objectId === hashWriteInput(facts))) throw new RecoveryError(summary);
          if (previouslyVerified) await requireUniqueStoredId(client, operator, infoId, facts.number);
          else await new OaExpenseInvoiceGuard({ client, operator }).check([{ infoId, ...facts }], { requireAuthenticity: false });
        } else await verifyStoredInvoice(client, operator, infoId, facts!);
        client.state.confirmInvoiceAdmissionResources(client.scope, prior!.executionId, value.targetRequestId, infoId);
        return result(value, TrackedExecution.status(client.state, scope, { executionId: prior!.executionId })!, 'live', false, facts);
      }
      let operator = prior ? undefined : await verifyOaOperator(client);
      let fingerprint: string | undefined;
      if (!prior) {
        fingerprint = await targetProof(client, value, operator!);
        if (facts) await requireAbsent(client, operator!, facts.number);
      }
      const prepared = prior ?? client.state.getExecution(scope, { executionId: TrackedExecution.prepare(client.state, scope, {
        operation: invoiceSaveOperation, recoveryBinding: recoveryBinding(client.profile), operationVersion: fingerprint!,
        inputHash: digest(value, file, target, fingerprint!), ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }).execution.executionId })!;
      if (action === 'prepare') return result(value, TrackedExecution.status(client.state, scope, { executionId: prepared.executionId })!, 'not-run');
      let verified = false;
      let summary: PublicExecutionSummary;
      try { summary = await TrackedExecution.apply(client.state, scope, { executionId: prepared.executionId,
        operation: invoiceSaveOperation, inputHash: digest(value, file, target, prepared.operationVersion), operationVersion: prepared.operationVersion, signal: client.budget.signal }, async tracker => {
        client.state.claimExpenseResources(client.scope, prepared.executionId, value.targetRequestId, [{ kind: 'invoice', resourceKey: invoiceKey }]);
        operator ??= await verifyOaOperator(client);
        const current = await targetProof(client, value, operator);
        if (current !== prepared.operationVersion) planChanged();
        if (facts) await requireAbsent(client, operator, facts.number);
        const provider = createInvoiceAdmission(client, operator);
        let uploadAck: InvoiceUploadAck | undefined;
        await tracker.stepReceipts(original ? 'invoice-original-upload' : 'invoice-upload', async () => { uploadAck = await provider.upload(file); return uploadAck.knownIds; }, { maxReceipts: 100 });
        const uploaded = provider.validateUpload(uploadAck!);
        let existingId: string | null = null;
        if (original) {
          await tracker.step('invoice-preview', async () => {
            const preview = await provider.preview(uploaded);
            facts = provider.readPreviewFacts(preview);
            return hashWriteInput(facts);
          });
          const reservedId = client.state.reserveRecognizedInvoice(client.scope, prepared.executionId, value.targetRequestId, invoiceKey,
            hashWriteInput(['invoice', facts!.number]));
          existingId = await new OaExpenseInvoiceGuard({ client, operator }).match(facts!);
          if (reservedId !== null && reservedId !== existingId) throw new CliError('OA_EXPENSE_INVOICE_READBACK_MISMATCH',
            'The visible entity does not match the existing admission reservation.', { exitCode: 6 });
        }
        let infoId: string;
        if (existingId) {
          infoId = await tracker.step('invoice-reuse', async () => existingId, { primary: true });
        } else {
          let savedAck: InvoiceSavedAck | undefined;
          await tracker.stepReceipts('invoice-save', async () => { savedAck = await provider.save(uploaded); return savedAck.knownIds; }, { primary: true, maxReceipts: 100 });
          infoId = provider.validateRecognition(savedAck!, facts!).infoId;
        }
        if (original) await new OaExpenseInvoiceGuard({ client, operator }).check([{ infoId, ...facts! }], { requireAuthenticity: false });
        else await verifyStoredInvoice(client, operator, infoId, facts!);
        await tracker.step('invoice-verified', async () => infoId);
        verified = true;
        return infoId;
      }); } catch (failure) {
        try {
          if (!client.state.releaseInvoiceAdmissionResources(client.scope, prepared.executionId, value.targetRequestId, original ? invoiceKey : undefined))
            client.state.markExpenseResourcesUncertain(client.scope, prepared.executionId, value.targetRequestId);
        } catch { /* Keep conservative ownership and the original acknowledged IDs. */ }
        throw failure;
      }
      client.markCommitted();
      return result(value, summary, verified ? 'live' : 'cached', false, facts);
    }, { requireOperator: true });
    } catch (failure) {
      if (action === 'reconcile' && priorSummary) throw new RecoveryError(priorSummary);
      throw failure;
    }
  } finally { budget.dispose(); }
}
