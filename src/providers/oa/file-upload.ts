import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import type { ExecutionScope } from '../../runtime/state.js';
import { deriveRecoveryBinding, executionSummarySchema, hashWriteInput, RecoveryError, TrackedExecution,
  type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaAttachmentUploader, snapshotOaDocuments, validateOaDocumentPaths } from './attachments.js';
import { verifyOaOperator } from './identity.js';
import { requireOaOperatorId } from './person.js';
import { hasOaState, loadOaProfile, OaBudget, oaWriteScope, openOaState, pinOaContext, withOaClient } from './session.js';

const operation = 'oa.file.upload';
const operationVersion = hashWriteInput({ protocol: 'oa-common-document-upload-v1' });
const stepId = 'upload-file';
type UploadAction = 'direct' | 'prepare' | 'apply' | 'reconcile';
interface UploadInput { path: string; sha256?: string }

export const oaFileUploadInputSchema = { type: 'object', additionalProperties: false, required: ['path'], properties: {
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  sha256: { type: 'string', pattern: '^[a-f0-9]{64}(?![\\s\\S])' },
} };
const fileIdSchema = { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,256}(?![\\s\\S])' };
export const oaFileUploadOutputSchema = { type: 'object', additionalProperties: false,
  required: ['uploaded', 'fileId', 'receipt', 'execution', 'dryRun'], properties: {
    uploaded: { type: 'boolean' },
    fileId: { anyOf: [fileIdSchema, { type: 'null' }] },
    receipt: { enum: ['not-run', 'acknowledged', 'cached'] },
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    dryRun: { type: 'boolean' },
  } };
const validate = new Ajv({ strict: true, ownProperties: true }).compile<UploadInput>(oaFileUploadInputSchema);

function missing(): never {
  throw new CliError('EXECUTION_NOT_FOUND', 'No ordinary file upload execution exists in this application and operator scope.', { exitCode: 6 });
}

function result(execution: PublicExecutionSummary | null, receipt: 'not-run' | 'acknowledged' | 'cached', dryRun = false) {
  if (receipt === 'not-run') return { uploaded: false, fileId: null, receipt, execution, dryRun } as const;
  if (!execution) return missing();
  const fileId = execution.steps.find(step => step.stepId === stepId && step.status === 'succeeded')?.objectId;
  // An interrupted finalization may leave only the successful step's receipt.
  if (!fileId || (execution.objectId !== null && execution.objectId !== fileId)) throw new RecoveryError(execution);
  return { uploaded: true, fileId, receipt, execution, dryRun } as const;
}

/** Upload one ordinary attachment. The resulting file ID is a receipt for a separate form operation. */
export async function runOaFileUpload(action: UploadAction, raw: unknown, context: ExecutionContext, executionId?: string) {
  if (!validate(raw)) throw new CliError('OA_FILE_UPLOAD_INPUT_INVALID', 'Provide one absolute PDF or Word path and its optional SHA-256.', { exitCode: 2 });
  const input = { path: raw.path, sha256: raw.sha256 };
  const execution = context.execution ?? {};
  if (execution.dryRun) {
    if (action !== 'direct') throw new CliError('INVALID_INPUT', 'Use dry-run only with oa.file.upload.', { exitCode: 2 });
    validateOaDocumentPaths([input.path]);
    return result(null, 'not-run', true);
  }
  if ((action === 'direct' || action === 'apply') && execution.confirm !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Explicit confirmation is required to upload an OA file.', { exitCode: 10 });
  }
  if (action === 'direct' && !execution.idempotencyKey) {
    throw new CliError('IDEMPOTENCY_KEY_REQUIRED', 'A stable idempotency key is required.', { exitCode: 2 });
  }
  if ((action === 'apply' || action === 'reconcile') && !executionId) return missing();

  const budget = new OaBudget(context.timeoutMs ?? 30000, context.signal);
  try {
    const snapshot = (await snapshotOaDocuments([input.path], { signal: budget.signal, fileReadPolicy: context.fileReadPolicy }))[0]!;
    if (input.sha256 !== undefined && input.sha256 !== snapshot.sha256) {
      throw new CliError('OA_MATERIAL_SOURCE_MISMATCH', 'The original file bytes do not match the supplied SHA-256.', { exitCode: 6 });
    }
    const inputHash = hashWriteInput({ path: snapshot.path, name: snapshot.name, byteLength: snapshot.byteLength, sha256: snapshot.sha256 });
    const fixed = await pinOaContext(context, budget);
    const profile = await loadOaProfile(fixed, budget);
    if (!await hasOaState(profile, budget)) throw loginRequired();
    let scope: ExecutionScope;
    let prepared: PublicExecutionSummary;
    const local = openOaState(profile, budget, action === 'apply' || action === 'reconcile');
    try {
      const application = local.getAuthBinding(profile.binding);
      if (!application) throw loginRequired();
      scope = oaWriteScope(profile, application);
      const locator = executionId ? { executionId } : execution.idempotencyKey ? { operation, idempotencyKey: execution.idempotencyKey } : undefined;
      const existing = locator && local.getExecution(scope, locator);
      if (executionId && !existing) return missing();
      if (existing) {
        if (existing.operation !== operation) return missing();
        if (existing.inputHash !== inputHash || existing.operationVersion !== operationVersion) {
          throw new CliError('IDEMPOTENCY_CONFLICT', 'The original file or upload contract differs from the execution record.', { exitCode: 6 });
        }
        prepared = TrackedExecution.status(local, scope, { executionId: existing.executionId })!;
      } else {
        prepared = TrackedExecution.prepare(local, scope, { operation, operationVersion, inputHash,
          recoveryBinding: deriveRecoveryBinding({ profile: profile.profile, binding: profile.binding,
            contextHash: profile.contextHash, operatorId: requireOaOperatorId(profile.connection.operatorId) }),
          ...(execution.idempotencyKey ? { idempotencyKey: execution.idempotencyKey } : {}),
        }).execution;
      }
      if (prepared.status === 'succeeded') return result(prepared, 'cached');
      if (prepared.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', 'The original upload failed before dispatch.', { exitCode: 6 });
      if (action === 'reconcile') {
        if (prepared.status === 'prepared') throw new CliError('OA_FILE_UPLOAD_NOT_DISPATCHED', 'The original upload has not been dispatched.', { exitCode: 6 });
        return result(prepared, 'cached');
      }
      if (prepared.status !== 'prepared') throw new RecoveryError(prepared);
      if (action === 'prepare') return result(prepared, 'not-run');
    } finally { local.close(); }

    budget.check();
    return await withOaClient({ ...fixed, timeoutMs: Math.max(1, Math.floor(budget.at - performance.now())) }, async client => {
      if (hashWriteInput(oaWriteScope(client.profile, client.scope)) !== hashWriteInput(scope)) {
        throw new CliError('OA_FILE_UPLOAD_CONTEXT_CHANGED', 'The current OA application or operator differs from the upload plan.', { exitCode: 6 });
      }
      let acknowledged = false;
      const completed = await TrackedExecution.apply(client.state, scope, { operation, executionId: prepared.executionId,
        inputHash, operationVersion, signal: client.budget.signal }, async tracker => {
        const operator = await verifyOaOperator(client);
        const uploader = new OaAttachmentUploader({ request: client.request, operator, budget: client.budget, tenantKey: client.profile.connection.tenantKey });
        const uploaded = await tracker.step(stepId, async () => (await uploader.upload(snapshot)).fileId, { primary: true });
        acknowledged = true;
        return uploaded;
      });
      client.markCommitted();
      return result(completed, acknowledged ? 'acknowledged' : 'cached');
    }, { requireOperator: true });
  } finally { budget.dispose(); }
}

function loginRequired(): CliError {
  return new CliError('OA_LOGIN_REQUIRED', 'Log in to the selected OA profile before preparing an upload.', { exitCode: 3 });
}
