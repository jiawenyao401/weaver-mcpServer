import { Ajv } from 'ajv';
import type { SchemaObject } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { executionSummarySchema } from '../../runtime/write-execution.js';
import { oaWriteOperations } from './write-operations.js';

export const expenseWriteOperations = oaWriteOperations;
export type ExpenseWriteOperation = typeof expenseWriteOperations[number];
export type ExpenseStatusLocator = { executionId: string } | { operation: ExpenseWriteOperation; idempotencyKey: string };
const executionIdSchema = (executionSummarySchema.properties as Record<string, SchemaObject>).executionId!;
export const statusInputSchema = { oneOf: [
  { type: 'object', additionalProperties: false, required: ['executionId'], properties: { executionId: executionIdSchema } },
  { type: 'object', additionalProperties: false, required: ['operation', 'idempotencyKey'], properties: {
    operation: { enum: expenseWriteOperations },
    idempotencyKey: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\u0000-\\u001f\\u007f]+(?![\\s\\S])' },
  } },
] };
const validate = new Ajv({ strict: true, ownProperties: true }).compile(statusInputSchema);
export function validateExpenseStatusLocator(raw: unknown): ExpenseStatusLocator {
  const value = typeof raw === 'string' ? { executionId: raw } : raw;
  if (!validate(value) || value === null || typeof value !== 'object' || Array.isArray(value) ||
      ('idempotencyKey' in value && Buffer.byteLength(value.idempotencyKey as string) > 256)) {
    throw new CliError('EXECUTION_STATUS_INPUT_INVALID', 'Supply either one exact execution ID or one supported operation and its idempotency key.', { exitCode: 2 });
  }
  return value as ExpenseStatusLocator;
}
