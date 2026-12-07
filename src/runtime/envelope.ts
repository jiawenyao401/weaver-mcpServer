import type { AnySchema, SchemaObject } from 'ajv';
import { publicError, readUpstreamError, upstreamErrorSchema, type UpstreamError } from './errors.js';
import { readInputIssues, inputIssueDetailsSchema, type InputIssueDetails } from './input-issues.js';
import { recoverySummary, recoverySchemaForOperation, type PublicExecutionSummary } from './write-execution.js';
import { trackedOaWriteIds } from '../catalog/operations.js';

export type SuccessEnvelope = {
  schemaVersion: 1; ok: true; operation: string; data: unknown; error: null;
  meta: { requestId: string; status: 'complete' }; warnings: unknown[];
};
export type FailureEnvelope = {
  schemaVersion: 1; ok: false; operation: string; data: PublicExecutionSummary | null;
  error: { code: string; message: string; retryable: boolean; hint?: string; upstreamError?: UpstreamError; details?: InputIssueDetails };
  meta: { requestId: string; status: 'failed' | 'uncertain' }; warnings: unknown[];
};
export type Envelope = SuccessEnvelope | FailureEnvelope;

const expenseRevisionHint = '用 oa.expense.inspect（includeFillStatus 为 true）读取同一报销草稿的当前版本、行号及待填字段，并核对本次修改。原版本的写入到此结束。';
const formValueHint = '用 oa.workflow.form.context 读取同一流程和草稿的当前字段、行号与原值。核对变更是否仍适用，再决定是否需要新的写入。';
// Operation-specific recovery receipts take precedence, especially after a write may have been dispatched.
const terminalHints: ReadonlyMap<string, string> = new Map([
  ['OA_AUTH_FAILED', '暂停该 profile 的 OA 业务调用。由已授权操作者恢复应用会话；恢复前停止相同请求。'],
  ['OA_EXPENSE_PAYMENT_REVISION_CHANGED', expenseRevisionHint],
  ['OA_EXPENSE_ITINERARY_REVISION_CHANGED', expenseRevisionHint],
  ['OA_HOME_FILL_REVISION_CHANGED', '用 oa.expense.inspect 读取同一草稿（expenseType 为 home-travel）的当前版本和相关行，核对本次修改。原版本的写入到此结束。'],
  ['OA_EXPENSE_INVOICE_LINK_REVISION_MISMATCH', '用 oa.expense.inspect 按原 expenseType 读取同一草稿的当前版本和已关联票据 ID，核对原挂票意图后再决定是否需要写入。'],
  ['OA_WORKFLOW_FORM_FILL_VALUE_MISMATCH', formValueHint],
  ['OA_WORKFLOW_FORM_FILL_PLAN_CHANGED', formValueHint],
  ['OA_WORKFLOW_DETAIL_ROW_CHANGED', formValueHint],
]);

function recoveryOperations(operation: string, allowedOaWrites: readonly string[] = trackedOaWriteIds): readonly string[] {
  return ['operations.apply', 'operations.prepare', 'operations.reconcile'].includes(operation) ? allowedOaWrites : [operation];
}

export function successEnvelope(operation: string, data: unknown, requestId: string): SuccessEnvelope {
  return { schemaVersion: 1, ok: true, operation, data, error: null, meta: { requestId, status: 'complete' }, warnings: [] };
}

export function failureEnvelope(operation: string, error: unknown, requestId: string,
  allowedOaWrites?: readonly string[]): { envelope: FailureEnvelope; exitCode: number } {
  const failure = publicError(error);
  const uncertain = failure.exitCode === 11;
  const hint = failure.hint ?? (uncertain ? undefined : terminalHints.get(failure.code));
  const upstreamError = readUpstreamError(failure);
  let details: InputIssueDetails | undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(failure, 'details');
    if (descriptor && 'value' in descriptor) details = readInputIssues(descriptor.value);
  } catch { /* Arbitrary details and accessors are never public diagnostic data. */ }
  return { exitCode: failure.exitCode, envelope: {
    schemaVersion: 1, ok: false, operation, data: recoverySummary(error, recoveryOperations(operation, allowedOaWrites)),
    error: { code: failure.code, message: failure.message, retryable: !uncertain && failure.retryable,
      ...(hint ? { hint } : {}), ...(upstreamError ? { upstreamError } : {}), ...(details ? { details } : {}) },
    meta: { requestId, status: uncertain ? 'uncertain' : 'failed' }, warnings: [],
  } };
}

/** MCP structuredContent contains the common envelope around the authoritative operation data schema. */
export function envelopeSchema(operation: string, dataSchema: AnySchema, allowedOaWrites?: readonly string[]): SchemaObject {
  const common = { schemaVersion: { const: 1 }, operation: { const: operation }, warnings: { type: 'array' } };
  const meta = (status: object) => ({ type: 'object', additionalProperties: false, required: ['requestId', 'status'],
    properties: { requestId: { type: 'string', minLength: 1 }, status } });
  const required = ['schemaVersion', 'ok', 'operation', 'data', 'error', 'meta', 'warnings'];
  const errorSchema = { type: 'object', additionalProperties: false, required: ['code', 'message', 'retryable'],
    properties: { code: { type: 'string' }, message: { type: 'string' }, retryable: { type: 'boolean' }, hint: { type: 'string' },
      upstreamError: upstreamErrorSchema, details: inputIssueDetailsSchema } };
  return { type: 'object', oneOf: [
    { type: 'object', additionalProperties: false, required, properties: { ...common, ok: { const: true }, data: dataSchema,
      error: { type: 'null' }, meta: meta({ const: 'complete' }) } },
    { type: 'object', additionalProperties: false, required, properties: { ...common, ok: { const: false }, data: { type: 'null' },
      error: errorSchema,
      meta: meta({ enum: ['failed', 'uncertain'] }) } },
    { type: 'object', additionalProperties: false, required, properties: { ...common, ok: { const: false }, data: recoverySchemaForOperation(recoveryOperations(operation, allowedOaWrites)),
      error: { ...errorSchema, properties: { ...errorSchema.properties, retryable: { const: false } } },
      meta: meta({ const: 'uncertain' }) } },
  ] };
}
