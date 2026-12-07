import { createHash } from 'node:crypto';
import type { SchemaObject } from 'ajv';
import { CliError, copyUpstreamError, readUpstreamError, withUpstreamError, upstreamErrorSchema, type UpstreamError } from './errors.js';
import { maxExecutionSteps, type ExecutionClaim, type ExecutionRecord, type ExecutionScope, type LocalState, type PrepareExecution } from './state.js';

// The absolute end assertion also rejects the final newline allowed by JavaScript's `$`.
const hashPattern = /^[a-f0-9]{64}(?![\s\S])/;
const operationPattern = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+(?![\s\S])/;
const versionPattern = /^[A-Za-z0-9._-]{1,64}(?![\s\S])/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/;
export const executionIdSchema = { type: 'string', pattern: uuidPattern.source };
const objectPattern = /^[A-Za-z0-9._:-]{1,256}(?![\s\S])/;
const stepPattern = /^[A-Za-z0-9._:-]{1,128}(?![\s\S])/;
const errorPattern = /^[A-Z][A-Z0-9_]{0,63}(?![\s\S])/;
const statuses = ['prepared', 'succeeded', 'failed', 'uncertain'] as const;
type PublicStatus = typeof statuses[number];
// Fixed local classifications remain separate from bounded, branded upstream diagnostic codes.
const failureCodes = ['WRITE_EXECUTION_UNCERTAIN', 'CANCELLED', 'OA_TIMEOUT', 'OA_HTTP_ERROR', 'OA_PROTOCOL_ERROR',
  'OA_AUTH_FAILED', 'OA_PERMISSION_DENIED', 'OA_RATE_LIMITED', 'OA_BUSINESS_ERROR', 'OA_INVOICE_DUPLICATE', 'OA_INVOICE_ALREADY_ADDED',
  'OA_INVOICE_POLICY_REJECTED', 'OA_INVOICE_ADMISSION_REJECTED', 'OA_INVOICE_FACT_MISMATCH',
  'OA_EXPENSE_INVOICE_READBACK_MISMATCH', 'OA_EXPENSE_AMEND_READBACK_MISMATCH', 'OA_EXPENSE_COMPLETE_CONFLICT',
  'OA_EXPENSE_COMPLETE_READBACK_MISMATCH', 'OA_EXPENSE_SUBMIT_STATE_UNKNOWN', 'OA_EXPENSE_SUBMIT_REVISION_MISMATCH',
  'OA_INVOICE_VERIFICATION_NOT_APPLICABLE', 'OA_INVOICE_VERIFICATION_QUOTA', 'OA_INVOICE_VERIFICATION_REJECTED',
  'OA_EXPENSE_RESOURCE_CONFLICT', 'OA_OPERATOR_VERIFICATION_STALE', 'STATE_UNAVAILABLE', 'WRITE_EXECUTION_INVALID'] as const;
type FailureCode = typeof failureCodes[number];
const failureAliases: Readonly<Record<string, FailureCode>> = Object.freeze({
  OA_INVOICE_UPLOAD_RESPONSE_INVALID: 'OA_PROTOCOL_ERROR', OA_INVOICE_ADMISSION_RESPONSE_INVALID: 'OA_PROTOCOL_ERROR',
  OA_INVOICE_RESPONSE_INVALID: 'OA_PROTOCOL_ERROR', OA_INVOICE_PAGINATION_INCONSISTENT: 'OA_PROTOCOL_ERROR',
  OA_INVOICE_BUSINESS_ERROR: 'OA_BUSINESS_ERROR',
  OA_EXPENSE_AMEND_TEXT_MISMATCH: 'OA_EXPENSE_AMEND_READBACK_MISMATCH',
  OA_EXPENSE_AMEND_TARGET_INVALID: 'OA_EXPENSE_AMEND_READBACK_MISMATCH',
  OA_EXPENSE_COMPLETE_ATTACHMENTS_CHANGED: 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH',
  OA_EXPENSE_COMPLETE_VALUES_MISMATCH: 'OA_EXPENSE_COMPLETE_READBACK_MISMATCH',
  OA_INVOICE_VERIFICATION_RESPONSE_INVALID: 'OA_PROTOCOL_ERROR',
  STATE_TRANSITION_INVALID: 'STATE_UNAVAILABLE',
});
function knownFailureCode(value: unknown): value is FailureCode {
  return typeof value === 'string' && failureCodes.includes(value as FailureCode);
}
function failureCode(error: unknown): FailureCode {
  try {
    if (!(error instanceof CliError)) return 'WRITE_EXECUTION_UNCERTAIN';
    const code = Object.getOwnPropertyDescriptor(error, 'code');
    if (!code || !('value' in code) || typeof code.value !== 'string') return 'WRITE_EXECUTION_UNCERTAIN';
    return knownFailureCode(code.value) ? code.value : Object.hasOwn(failureAliases, code.value)
      ? failureAliases[code.value]! : 'WRITE_EXECUTION_UNCERTAIN';
  } catch { return 'WRITE_EXECUTION_UNCERTAIN'; }
}

function storedFailure(code: FailureCode, upstream?: UpstreamError): string {
  return upstream ? `OAUP1|${code}|${upstream.stage}|${upstream.code}` : code;
}
function restoredFailure(value: string): { failureCode: FailureCode; upstreamError?: UpstreamError } {
  if (knownFailureCode(value)) return { failureCode: value };
  const parts = value.split('|');
  if (parts.length === 4 && parts[0] === 'OAUP1' && knownFailureCode(parts[1])) {
    const upstreamError = copyUpstreamError({ stage: parts[2], code: parts[3] });
    if (upstreamError) return { failureCode: parts[1], upstreamError };
  }
  return { failureCode: 'WRITE_EXECUTION_UNCERTAIN' };
}

export interface PublicExecutionStep {
  readonly stepId: string;
  readonly status: Exclude<PublicStatus, 'prepared'>;
  readonly objectId: string | null;
  readonly errorCode: string | null;
}
export interface PublicExecutionSummary {
  readonly executionId: string;
  readonly operation: string;
  readonly operationVersion: string;
  readonly status: PublicStatus;
  readonly expiresAt: number;
  readonly objectId: string | null;
  readonly steps: readonly PublicExecutionStep[];
  readonly failureCode?: FailureCode;
  readonly upstreamError?: UpstreamError;
}

const nullableId = { anyOf: [{ type: 'string', pattern: objectPattern.source }, { type: 'null' }] };
/** The same closed projection describes status output and typed recovery data. */
export const executionSummarySchema: SchemaObject = {
  type: 'object', additionalProperties: false,
  required: ['executionId', 'operation', 'operationVersion', 'status', 'expiresAt', 'objectId', 'steps'],
  properties: {
    executionId: executionIdSchema,
    operation: { type: 'string', maxLength: 128, pattern: operationPattern.source },
    operationVersion: { type: 'string', pattern: versionPattern.source },
    status: { enum: statuses }, expiresAt: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    objectId: nullableId, failureCode: { enum: failureCodes }, upstreamError: upstreamErrorSchema,
    steps: { type: 'array', maxItems: maxExecutionSteps, items: {
      type: 'object', additionalProperties: false, required: ['stepId', 'status', 'objectId', 'errorCode'],
      properties: {
        stepId: { type: 'string', pattern: stepPattern.source }, status: { enum: ['succeeded', 'failed', 'uncertain'] },
        objectId: nullableId, errorCode: { anyOf: [{ type: 'string', pattern: errorPattern.source }, { type: 'null' }] },
      },
    } },
  },
};
export const recoverySummarySchema: SchemaObject = {
  ...executionSummarySchema,
  properties: { ...executionSummarySchema.properties, status: { const: 'uncertain' } },
};

function invalid(): CliError {
  return new CliError('WRITE_EXECUTION_INVALID', '写入执行的标识、摘要或状态无效。', { exitCode: 2 });
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}
function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && keys.every(key => Object.getOwnPropertyDescriptor(value, key)?.get === undefined
    && Object.hasOwn(value, key)) && own.every(key => typeof key === 'string' && keys.includes(key));
}

/** Reject non-JSON values rather than silently dropping fields from an idempotency digest. */
export function hashWriteInput(value: unknown): string {
  const seen = new Set<object>();
  function canonical(item: unknown, depth: number): string {
    if (depth > 64) throw invalid();
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item))) return JSON.stringify(item);
    if (typeof item !== 'object' || item === null || seen.has(item)) throw invalid();
    seen.add(item);
    let result: string;
    if (Array.isArray(item)) {
      if (Reflect.ownKeys(item).length !== item.length + 1) throw invalid();
      const entries: string[] = [];
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor || !('value' in descriptor)) throw invalid();
        entries.push(canonical(descriptor.value, depth + 1));
      }
      result = `[${entries.join(',')}]`;
    } else {
      if (!plain(item) || Reflect.ownKeys(item).length !== Object.keys(item).length
        || Reflect.ownKeys(item).some(key => typeof key !== 'string')) throw invalid();
      result = `{${Object.keys(item).sort().map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw invalid();
        return `${JSON.stringify(key)}:${canonical(descriptor.value, depth + 1)}`;
      }).join(',')}}`;
    }
    seen.delete(item);
    return result;
  }
  return createHash('sha256').update(canonical(value, 0)).digest('hex');
}

export interface RecoveryContext {
  profile: string; binding: string; contextHash: string; operatorId: string;
}
function validateRecoveryContext(input: RecoveryContext): void {
  if (typeof input.profile !== 'string' || !input.profile || Buffer.byteLength(input.profile) > 256 || /[\x00-\x1f\x7f]/.test(input.profile)
    || !matches(input.binding, hashPattern) || !matches(input.contextHash, hashPattern)
    || !matches(input.operatorId, /^[1-9][0-9]{0,127}(?![\s\S])/)) throw invalid();
}
export function deriveRecoveryBinding(input: RecoveryContext): string {
  validateRecoveryContext(input);
  return hashWriteInput(['oa:execution-recovery:v1', input.profile, input.binding, input.contextHash, input.operatorId]);
}

export function deriveWriteScope(input: RecoveryContext & { applicationScope: string }): ExecutionScope {
  validateRecoveryContext(input);
  if (!matches(input.applicationScope, hashPattern)) throw invalid();
  return Object.freeze({ profile: input.profile, provider: 'oa', operatorId: input.operatorId,
    connection: hashWriteInput([input.binding, input.contextHash, input.applicationScope, input.operatorId]) });
}

function projectSummary(value: unknown): PublicExecutionSummary {
  if (!plain(value) || !exact(value, ['executionId', 'operation', 'operationVersion', 'status', 'expiresAt', 'objectId', 'steps',
    ...(Object.hasOwn(value, 'failureCode') ? ['failureCode'] : []), ...(Object.hasOwn(value, 'upstreamError') ? ['upstreamError'] : [])])
    || !matches(value.executionId, uuidPattern) || !matches(value.operation, operationPattern) || value.operation.length > 128
    || !matches(value.operationVersion, versionPattern) || !statuses.includes(value.status as PublicStatus)
    || !Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) < 0
    || (value.objectId !== null && !matches(value.objectId, objectPattern)) || !Array.isArray(value.steps) || value.steps.length > maxExecutionSteps
    || (Object.hasOwn(value, 'failureCode') && !knownFailureCode(value.failureCode))
    || (Object.hasOwn(value, 'upstreamError') && !copyUpstreamError(value.upstreamError))) throw invalid();
  const ids = new Set<string>();
  const steps = value.steps.map((step: unknown): PublicExecutionStep => {
    if (!plain(step) || !exact(step, ['stepId', 'status', 'objectId', 'errorCode'])
      || !matches(step.stepId, stepPattern) || ids.has(step.stepId)
      || !['succeeded', 'failed', 'uncertain'].includes(step.status as string)
      || (step.objectId !== null && !matches(step.objectId, objectPattern))
      || (step.errorCode !== null && !matches(step.errorCode, errorPattern))) throw invalid();
    ids.add(step.stepId);
    return Object.freeze({ stepId: step.stepId, status: step.status as PublicExecutionStep['status'],
      objectId: step.objectId as string | null, errorCode: step.errorCode as string | null });
  });
  return Object.freeze({ executionId: value.executionId, operation: value.operation, operationVersion: value.operationVersion,
    status: value.status as PublicStatus, expiresAt: value.expiresAt as number, objectId: value.objectId as string | null,
    steps: Object.freeze(steps), ...(knownFailureCode(value.failureCode) ? { failureCode: value.failureCode } : {}),
    ...(Object.hasOwn(value, 'upstreamError') ? { upstreamError: copyUpstreamError(value.upstreamError)! } : {}) });
}

/** Only this error class can contribute execution recovery data to a failure envelope. */
export class RecoveryError extends CliError {
  readonly summary: PublicExecutionSummary;
  constructor(summary: PublicExecutionSummary) {
    const projected = projectSummary(summary);
    let hint = '按 executionId 查询执行状态；已有业务对象 ID 时执行只读回查。不要换幂等键重试。';
    if (projected.objectId === null) {
      if (projected.steps.some(step => ['create-draft', 'workflow-create'].includes(step.stepId))) {
        hint = '保留原执行。请从 OA 草稿页选择候选单号，用 oa workflow draft inspect 核对归属、模板及原字段。候选不能证明建单结果，不要再次建单。';
      } else if (projected.operation === 'oa.expense.invoice.save' && projected.upstreamError?.stage === 'invoice-save') {
        hint = '先用 operations status 查询原执行。当前没有可信票据实体 ID，可用 oa invoice +match 按原票面事实只读核对。不要重传、换幂等键或关联文件 ID。';
      }
    }
    super('WRITE_EXECUTION_UNCERTAIN', '写入可能已产生结果，不能自动重复执行。', {
      exitCode: 11, retryable: false, hint,
    });
    this.name = 'RecoveryError';
    this.summary = projectSummary({ ...projected, status: 'uncertain' });
    if (this.summary.upstreamError) withUpstreamError(this, this.summary.upstreamError.code, this.summary.upstreamError.stage);
  }
}

export function recoverySummary(error: unknown, allowedOperations: readonly string[]): PublicExecutionSummary | null {
  if (!(error instanceof RecoveryError) || error.exitCode !== 11) return null;
  try {
    const summary = projectSummary(error.summary);
    return summary.status === 'uncertain' && allowedOperations.includes(summary.operation) ? summary : null;
  } catch { return null; }
}

export function recoverySchemaForOperation(allowed: readonly string[]): SchemaObject {
  return { ...recoverySummarySchema, properties: { ...recoverySummarySchema.properties,
    operation: allowed.length === 1 ? { const: allowed[0] } : { enum: allowed } } };
}

function summarize(record: ExecutionRecord): PublicExecutionSummary {
  return projectSummary({ executionId: record.executionId, operation: record.operation, operationVersion: record.operationVersion,
    status: record.status === 'dispatching' ? 'uncertain' : record.status,
    expiresAt: record.expiresAt, objectId: record.objectId,
    ...(['failed', 'uncertain'].includes(record.status) && record.errorCode !== null && record.errorCode !== 'WRITE_NOT_DISPATCHED'
      ? restoredFailure(record.errorCode) : {}),
    steps: record.steps.map(step => ({ stepId: step.stepId, status: step.status === 'dispatching' ? 'uncertain' : step.status,
      objectId: step.objectId, errorCode: step.errorCode })) });
}

export type ExecutionLocator = { executionId: string } | { operation: string; idempotencyKey: string };
export type WritePreparation = Omit<PrepareExecution, 'scope'>;
export interface WriteApplication {
  readonly operation: string;
  readonly executionId: string;
  readonly inputHash: string;
  readonly operationVersion: string;
  readonly signal?: AbortSignal;
}

/** A claim is never resumed. A caller may only inspect or reconcile a dispatched execution. */
export class TrackedExecution {
  private readonly steps: PublicExecutionStep[] = [];
  private objectId: string | null = null;
  private dispatched = false;
  private active = true;
  private runningStep = false;
  private failureCode: FailureCode | undefined;
  private upstreamError: UpstreamError | undefined;
  private constructor(private readonly state: LocalState, private readonly claim: ExecutionClaim,
    private readonly prepared: PublicExecutionSummary, private readonly signal?: AbortSignal) {}

  static prepare(state: LocalState, scope: ExecutionScope, spec: WritePreparation): { created: boolean; execution: PublicExecutionSummary } {
    if (!matches(spec.operation, operationPattern) || spec.operation.length > 128 || !matches(spec.operationVersion, versionPattern)
      || !matches(spec.inputHash, hashPattern)) throw invalid();
    const result = state.prepareExecution({ ...spec, scope });
    return { created: result.created, execution: summarize(result.execution) };
  }

  static status(state: LocalState, scope: ExecutionScope, locator: ExecutionLocator): PublicExecutionSummary | undefined {
    const record = state.getExecution(scope, locator);
    return record ? summarize(record) : undefined;
  }

  static statusForRecovery(state: LocalState, binding: string, executionId: string): PublicExecutionSummary | undefined {
    if (!matches(binding, hashPattern) || !matches(executionId, uuidPattern)) throw invalid();
    const record = state.getExecutionForRecovery(binding, executionId);
    return record ? summarize(record) : undefined;
  }

  static async apply(state: LocalState, scope: ExecutionScope, input: WriteApplication,
    run: (execution: TrackedExecution) => Promise<string>): Promise<PublicExecutionSummary> {
    if (!matches(input.operation, operationPattern) || input.operation.length > 128 || !matches(input.executionId, uuidPattern)
      || !matches(input.inputHash, hashPattern) || !matches(input.operationVersion, versionPattern)) throw invalid();
    const record = state.getExecution(scope, { executionId: input.executionId });
    if (!record) throw new CliError('EXECUTION_NOT_FOUND', '当前连接与操作者下没有该执行记录。', { exitCode: 6 });
    if (record.operation !== input.operation || record.inputHash !== input.inputHash || record.operationVersion !== input.operationVersion) {
      throw new CliError('IDEMPOTENCY_CONFLICT', '执行记录与当前输入或操作版本不一致。', { exitCode: 6 });
    }
    const initial = summarize(record);
    if (record.status === 'succeeded') return initial;
    if (record.status === 'failed') {
      throw new CliError('EXECUTION_ALREADY_FAILED', '该执行记录已失败，不能继续执行。', { exitCode: 6,
        hint: '先查询执行状态，确认没有远端写入后再重新 prepare。' });
    }
    if (record.status !== 'prepared') throw new RecoveryError(initial);
    if (input.signal?.aborted) throw new CliError('CANCELLED', '写入执行已取消。', { exitCode: 130 });
    const claim = state.claimExecution(scope, input.executionId, input.inputHash, input.operationVersion);
    if (!claim) {
      const current = TrackedExecution.status(state, scope, { executionId: input.executionId });
      if (current?.status === 'succeeded') return current;
      if (current?.status === 'failed') throw new CliError('EXECUTION_ALREADY_FAILED', '该执行记录已失败，不能继续执行。', { exitCode: 6 });
      if (current && current.status !== 'prepared') throw new RecoveryError(current);
      throw new CliError('EXECUTION_EXPIRED', '准备记录已过期，不能发送写入请求。', { exitCode: 6, hint: '确认原执行未派发后重新 prepare。' });
    }
    const tracked = new TrackedExecution(state, claim, initial, input.signal);
    try {
      const objectId = await run(tracked);
      tracked.assertActive();
      if (!matches(objectId, objectPattern)) throw invalid();
      tracked.objectId = objectId;
      state.finishExecution(claim, { status: 'succeeded', objectId });
      tracked.active = false;
      return tracked.summary('succeeded');
    } catch (error) {
      tracked.active = false;
      if (!tracked.dispatched) {
        try { state.finishExecution(claim, { status: 'failed', errorCode: 'WRITE_NOT_DISPATCHED' }); } catch { /* No action was invoked. The original failure remains authoritative. */ }
        throw error;
      }
      tracked.failureCode = failureCode(error);
      if (tracked.failureCode !== 'WRITE_EXECUTION_UNCERTAIN') tracked.upstreamError = readUpstreamError(error);
      tracked.steps.forEach((step, index) => {
        if (step.status === 'uncertain') tracked.steps[index] = { ...step, errorCode: 'WRITE_EXECUTION_UNCERTAIN' };
      });
      try {
        state.finishExecution(claim, { status: 'uncertain', errorCode: storedFailure(tracked.failureCode, tracked.upstreamError),
          ...(tracked.objectId === null ? {} : { objectId: tracked.objectId }) });
      } catch { /* The in-memory projection still preserves known IDs when persistence is unavailable. */ }
      throw new RecoveryError(tracked.summary('uncertain'));
    }
  }

  assertActive(): void {
    if (!this.active) throw new CliError('STATE_TRANSITION_INVALID', '执行记录当前状态不允许此操作。', { exitCode: 6 });
    if (this.signal?.aborted) throw new CliError('CANCELLED', '写入执行已取消。', { exitCode: 130 });
  }

  async step(stepId: string, action: () => Promise<string>, options: { primary?: boolean } = {}): Promise<string> {
    this.assertActive();
    if (!matches(stepId, stepPattern) || this.steps.length >= maxExecutionSteps || this.runningStep || this.steps.some(step => step.stepId === stepId)) throw invalid();
    this.state.startStep(this.claim, stepId);
    const index = this.steps.length;
    this.steps.push({ stepId, status: 'uncertain', objectId: null, errorCode: null });
    this.runningStep = true;
    let dispatched = false;
    try {
      this.assertActive();
      this.dispatched = true;
      dispatched = true;
      const objectId = await action();
      if (!matches(objectId, objectPattern)) throw invalid();
      this.steps[index] = { stepId, status: 'uncertain', objectId, errorCode: null };
      if (options.primary) this.objectId = objectId;
      // Preserve a known remote ID before checking a cancellation received during the request.
      this.state.finishStep(this.claim, stepId, { status: 'succeeded', objectId });
      this.steps[index] = { stepId, status: 'succeeded', objectId, errorCode: null };
      this.assertActive();
      return objectId;
    } catch (error) {
      const step = this.steps[index]!;
      if (step.status !== 'succeeded') {
        const status = dispatched ? 'uncertain' : 'failed';
        const errorCode = dispatched ? 'WRITE_EXECUTION_UNCERTAIN' : 'WRITE_NOT_DISPATCHED';
        this.steps[index] = { ...step, status, errorCode };
        try {
          this.state.finishStep(this.claim, stepId, { status, errorCode,
            ...(step.objectId === null ? {} : { objectId: step.objectId }) });
        } catch { /* An acknowledged ID remains in the recovery envelope even if the state disk is unavailable. */ }
      }
      throw error;
    } finally { this.runningStep = false; }
  }

  /** Bounded receipt IDs describe one response, not independent remote actions or successful admission. */
  async stepReceipts(stepId: string, action: () => Promise<readonly string[]>,
    options: { primary?: boolean; maxReceipts?: number } = {}): Promise<readonly string[]> {
    this.assertActive();
    const maximum = options.maxReceipts ?? 100;
    if (!matches(stepId, stepPattern) || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100 ||
        this.runningStep || this.steps.length + 1 + maximum > maxExecutionSteps || this.steps.some(step => step.stepId === stepId)) throw invalid();
    const reserved = Array.from({ length: maximum }, (_, index) => `${stepId}.receipt.${index}`);
    if (reserved.some(id => !matches(id, stepPattern) || this.steps.some(step => step.stepId === id))) throw invalid();
    this.state.startStep(this.claim, stepId);
    const parentIndex = this.steps.length;
    this.steps.push({ stepId, status: 'uncertain', objectId: null, errorCode: null });
    this.runningStep = true;
    let dispatched = false;
    let receipts: readonly string[] | undefined;
    try {
      this.assertActive();
      this.dispatched = true;
      dispatched = true;
      const result = await action();
      const copied = Array.isArray(result) ? [...result] : [];
      if (!Array.isArray(result) || copied.length > maximum || new Set(copied).size !== copied.length ||
          copied.some(id => !matches(id, objectPattern))) throw invalid();
      receipts = Object.freeze(copied);
      this.steps[parentIndex] = { stepId, status: 'uncertain',
        objectId: receipts.length === 1 ? receipts[0]! : null, errorCode: null };
      receipts.forEach((objectId, index) => this.steps.push({ stepId: reserved[index]!, status: 'uncertain', objectId, errorCode: null }));
      if (options.primary) this.objectId = receipts.length === 1 ? receipts[0]! : null;
      // Keep every known ID in memory before the single durable commit or a late cancellation.
      this.state.finishStepWithReceipts(this.claim, stepId, receipts);
      for (let index = parentIndex; index < this.steps.length; index++) {
        this.steps[index] = { ...this.steps[index]!, status: 'succeeded' };
      }
      this.assertActive();
      return receipts;
    } catch (error) {
      if (this.steps[parentIndex]!.status !== 'succeeded') {
        const status = dispatched ? 'uncertain' : 'failed';
        const errorCode = dispatched ? 'WRITE_EXECUTION_UNCERTAIN' : 'WRITE_NOT_DISPATCHED';
        for (let index = parentIndex; index < this.steps.length; index++) this.steps[index] = { ...this.steps[index]!, status, errorCode };
        try {
          if (receipts) this.state.finishStepWithReceipts(this.claim, stepId, receipts);
          else this.state.finishStep(this.claim, stepId, { status, errorCode });
        } catch { /* The controlled in-memory summary retains known receipts if durable state is unavailable. */ }
      }
      throw error;
    } finally { this.runningStep = false; }
  }

  private summary(status: PublicStatus): PublicExecutionSummary {
    return projectSummary({ ...this.prepared, status, objectId: this.objectId, steps: this.steps,
      ...(this.failureCode === undefined ? {} : { failureCode: this.failureCode }),
      ...(this.upstreamError === undefined ? {} : { upstreamError: this.upstreamError }) });
  }
}
