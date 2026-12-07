import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionScope } from '../../runtime/state.js';
import { deriveRecoveryBinding, executionSummarySchema, hashWriteInput, RecoveryError, TrackedExecution,
  type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { snapshotOaAttachments, validateOaAttachmentPaths, type OaAttachmentSnapshot } from './attachments.js';
import { oaInvoiceExtension } from './attachment-format.js';
import { verifyOaOperator } from './identity.js';
import { OaInvoiceAdmission, type AdmissionExpectedFacts, type InvoiceUploadAck } from './invoice-admission.js';
import { requireOaOperatorId } from './person.js';
import { hasOaState, loadOaProfile, OaBudget, oaWriteScope, openOaState, pinOaContext, withOaClient } from './session.js';

const uploadOperation = 'oa.invoice.upload';
const recognizeOperation = 'oa.invoice.recognize';
const uploadStep = 'invoice-upload';
const validationStep = 'invoice-upload-validated';
type UploadAction = 'direct' | 'prepare' | 'apply' | 'reconcile';
interface UploadInput { kind: 'invoice'; path: string; sha256: string }

export const invoiceUploadInputSchema = { type: 'object', additionalProperties: false, required: ['kind', 'path', 'sha256'], properties: {
  kind: { type: 'string', const: 'invoice' },
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  sha256: { type: 'string', pattern: '^[a-f0-9]{64}(?![\\s\\S])' },
} };
const fileIdSchema = { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,256}(?![\\s\\S])' };
export const invoiceRecognizeInputSchema = { type: 'object', additionalProperties: false, required: ['path'], properties: {
  path: invoiceUploadInputSchema.properties.path, sha256: invoiceUploadInputSchema.properties.sha256,
} };
export const invoiceUploadOutputSchema = { type: 'object', additionalProperties: false,
  required: ['fileId', 'execution', 'readback', 'dryRun'], properties: {
    fileId: { anyOf: [fileIdSchema, { type: 'null' }] },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    readback: { enum: ['not-run', 'acknowledged', 'cached', 'local-receipt'] },
    dryRun: { type: 'boolean' },
  } };
export const invoiceRecognizeOutputSchema = {
  ...invoiceUploadOutputSchema,
  required: [...invoiceUploadOutputSchema.required, 'sha256', 'facts', 'invoiceSaved'],
  properties: {
    ...invoiceUploadOutputSchema.properties,
    sha256: { anyOf: [invoiceRecognizeInputSchema.properties.sha256, { type: 'null' }] },
    facts: { anyOf: [{ type: 'object', additionalProperties: false, required: ['number', 'date', 'buyer', 'totalAmount'], properties: {
      number: { type: 'string', pattern: '^[0-9]{1,32}(?![\\s\\S])' },
      date: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}(?![\\s\\S])' },
      buyer: { type: 'string', minLength: 1, maxLength: 256 },
      totalAmount: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,15})\\.[0-9]{2}(?![\\s\\S])' },
    } }, { type: 'null' }] },
    invoiceSaved: { const: false },
  },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<UploadInput>(invoiceUploadInputSchema);
const validateRecognize = new Ajv({ strict: true, ownProperties: true }).compile<{ path: string; sha256?: string }>(invoiceRecognizeInputSchema);

function missing(): never {
  throw new CliError('EXECUTION_NOT_FOUND', 'No invoice upload execution exists in this application and operator scope.', { exitCode: 6 });
}

function loginRequired(): never {
  throw new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile before preparing an invoice upload.', { exitCode: 3 });
}

function result(execution: PublicExecutionSummary | null, readback: 'not-run' | 'acknowledged' | 'cached' | 'local-receipt', dryRun = false) {
  if (readback === 'not-run') return { fileId: null, execution, readback, dryRun } as const;
  if (!execution) return missing();
  const fileId = execution.objectId;
  if (!fileId || ![uploadStep, `${uploadStep}.receipt.0`, validationStep].every(stepId =>
    execution.steps.some(step => step.stepId === stepId && step.status === 'succeeded' && step.objectId === fileId))) {
    throw new RecoveryError(execution);
  }
  return { fileId, execution, readback, dryRun } as const;
}

async function snapshot(input: { path: string; sha256?: string }, context: ExecutionContext, budget: OaBudget): Promise<OaAttachmentSnapshot> {
  const [file] = await snapshotOaAttachments([input.path], { signal: budget.signal, fileReadPolicy: context.fileReadPolicy });
  if (input.sha256 !== undefined && file!.sha256 !== input.sha256) {
    throw new CliError('OA_MATERIAL_SOURCE_MISMATCH', 'The original invoice bytes do not match the supplied SHA-256.', { exitCode: 6 });
  }
  return file!;
}

/** Upload one original invoice to the invoice service. The receipt indicates only a file upload. */
export function runInvoiceUpload(action: UploadAction, raw: unknown, context: ExecutionContext, executionId?: string) {
  if (!validate(raw)) throw new CliError('OA_INVOICE_UPLOAD_INPUT_INVALID', 'Provide kind invoice, one absolute PDF or OFD path and its SHA-256.', { exitCode: 2 });
  return runInvoiceOriginal(uploadOperation, action, raw, context, executionId);
}

/** Read structured facts from one invoice original through the OA recognition service. */
export function runInvoiceRecognize(action: UploadAction, raw: unknown, context: ExecutionContext, executionId?: string) {
  if (!validateRecognize(raw)) throw new CliError('OA_INVOICE_RECOGNIZE_INPUT_INVALID', 'Provide one absolute PDF or OFD path and optionally its SHA-256.', { exitCode: 2 });
  return runInvoiceOriginal(recognizeOperation, action, raw, context, executionId);
}

async function runInvoiceOriginal(operation: typeof uploadOperation | typeof recognizeOperation, action: UploadAction,
  input: { path: string; sha256?: string }, context: ExecutionContext, executionId?: string) {
  const recognize = operation === recognizeOperation;
  let sha256 = input.sha256 ?? null;
  let facts: AdmissionExpectedFacts | null = null;
  const output = (...args: Parameters<typeof result>) => {
    const receipt = result(...args);
    return recognize ? { ...receipt, sha256, facts, invoiceSaved: false } : receipt;
  };
  validateOaAttachmentPaths([input.path]);
  // Preserve the existing version for previously recorded PDF executions.
  const operationVersion = hashWriteInput({ protocol: `xasp-invoice-original-${oaInvoiceExtension(input.path)}${recognize ? '-recognition' : ''}-v1` });
  const options = context.execution ?? {};
  if (options.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run on the original invoice command.', { exitCode: 2 });
    return output(null, 'not-run', true);
  }
  if ((action === 'direct' || action === 'apply') && options.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', recognize
      ? 'Explicitly confirm uploading the original and using OA invoice recognition.'
      : 'Explicit confirmation is required to upload an OA invoice original.', { exitCode: 10 });
  }
  if (action === 'direct' && !options.idempotencyKey) {
    throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'A stable idempotency key is required.', { exitCode: 2 });
  }
  if ((action === 'apply' || action === 'reconcile') && !executionId) return missing();

  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget);
    if (!await hasOaState(profile, budget)) return loginRequired();
    let file: OaAttachmentSnapshot | undefined;
    if (sha256 === null) {
      file = await snapshot(input, fixed, budget);
      sha256 = file.sha256;
    }
    const pinnedInput = { path: input.path, sha256 };
    const inputHash = hashWriteInput(recognize ? pinnedInput : { kind: 'invoice', ...pinnedInput });
    let scope: ExecutionScope;
    let prepared: PublicExecutionSummary;
    let created = false;
    const local = openOaState(profile, budget, action === 'apply' || action === 'reconcile');
    try {
      const application = local.getAuthBinding(profile.binding);
      if (!application) return loginRequired();
      scope = oaWriteScope(profile, application);
      const locator = executionId ? { executionId } : options.idempotencyKey ? { operation, idempotencyKey: options.idempotencyKey } : undefined;
      const existing = locator && local.getExecution(scope, locator);
      if (executionId && !existing) return missing();
      if (existing) {
        if (existing.operation !== operation) return missing();
        if (existing.inputHash !== inputHash || existing.operationVersion !== operationVersion) {
          throw new CliError('IDEMPOTENCY_CONFLICT', 'The invoice original path, digest or upload protocol differs from the execution record.', { exitCode: 6 });
        }
        prepared = TrackedExecution.status(local, scope, { executionId: existing.executionId })!;
      } else {
        file ??= await snapshot(pinnedInput, fixed, budget);
        budget.check();
        const plan = TrackedExecution.prepare(local, scope, { operation, operationVersion, inputHash,
          recoveryBinding: deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding,
            contextHash: profile.contextHash, operatorId: requireOaOperatorId(profile.connection.operatorId) }),
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        });
        prepared = plan.execution;
        created = plan.created;
      }
      if (prepared.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The original upload failed before dispatch.', { exitCode: 6 });
      if (action === 'reconcile') {
        if (prepared.status === 'prepared') throw new CliError('OA_INVOICE_UPLOAD_NOT_DISPATCHED', 'The original upload has not been dispatched.', { exitCode: 6 });
        return output(prepared, 'local-receipt');
      }
      if (prepared.status === 'succeeded') return output(prepared, 'cached');
      if (prepared.status !== 'prepared') throw new RecoveryError(prepared);
      if (action === 'prepare' || (action === 'direct' && !created)) return output(prepared, 'not-run');
    } finally { local.close(); }

    const original = file ?? await snapshot(pinnedInput, fixed, budget);
    budget.check();
    return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(scope)) {
        throw new CliError('OA_INVOICE_UPLOAD_CONTEXT_CHANGED', 'The current OA application or operator differs from the upload plan.', { exitCode: 6 });
      }
      let acknowledged = false;
      const completed = await TrackedExecution.apply(client.state, scope, { operation, executionId: prepared.executionId,
        inputHash, operationVersion, signal: client.budget.signal }, async tracker => {
        const operator = await verifyOaOperator(client);
        const admission = new OaInvoiceAdmission({ request: client.request, operator, budget: client.budget,
          tenantKey: client.profile.connection.tenantKey });
        let ack: InvoiceUploadAck | undefined;
        await tracker.stepReceipts(uploadStep, async () => {
          ack = await admission.upload(original);
          return ack.knownIds;
        }, { primary: true });
        const uploaded = admission.validateUpload(ack!);
        const { imageIndex } = uploaded;
        // Keep only the validated file ID. OCR context does not enter the ledger or public response.
        await tracker.step(validationStep, async () => imageIndex);
        if (recognize) await tracker.step('invoice-preview', async () => {
          facts = admission.readPreviewFacts(await admission.preview(uploaded));
          // Only the original upload ID goes into the ledger, never a preview ID or the recognized facts.
          return imageIndex;
        });
        acknowledged = true;
        return imageIndex;
      });
      client.markCommitted();
      return output(completed, acknowledged ? 'acknowledged' : 'cached');
    }, { requireOperator: true });
  } finally { budget.dispose(); }
}
