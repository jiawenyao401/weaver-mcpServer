import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { verifyOaOperator } from '../../providers/oa/identity.js';
import { OaPersonResolver } from '../../providers/oa/person.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema } from '../../providers/oa/form-url.js';
import { runExpenseDraftPatch } from './expense-draft-patch.js';
import { readExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteFieldMappings } from './expense-complete-form.js';
import { requireTravelExpenseBinding } from './expense-form.js';
import { inspectExpensePaymentFill, readExpensePaymentSubject } from './payment-fill-form.js';
import { paymentAllocationsSchema, validExplicitPayment, validPaymentAllocations,
  type ExpensePaymentAccount, type ExpensePaymentAllocation } from './payment-allocation.js';
import { resolveExpensePaymentSource } from './payment-source.js';

export const paymentFillOperation = 'oa.expense.payment.fill';
const contract = 'travel-expense-payment-fill-v1';
const idPattern = '^[1-9][0-9]{0,127}(?![\\s\\S])';
const revisionPattern = '^[a-f0-9]{64}(?![\\s\\S])';
const idSchema = { type: 'string', pattern: idPattern };
const paymentTextSchema = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' };
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const paymentFields = (['payee', 'bank', 'account', 'paymentAmount'] as const).map(name => expenseCompleteFieldMappings[name]);

interface PaymentFillInput {
  targetRequestId: string;
  expectedRevision: string;
  sourceRequestId?: string;
  payment?: ExpensePaymentAccount;
  payments?: ExpensePaymentAllocation[];
}
interface PaymentFillObservation {
  sourceRequestId: string | null;
  paymentAmountFilled: boolean;
}

export const expensePaymentFillInputSchema = {
  type: 'object', additionalProperties: false, required: ['targetRequestId', 'expectedRevision'],
  properties: {
    targetRequestId: idSchema,
    expectedRevision: { type: 'string', pattern: revisionPattern },
    sourceRequestId: { ...idSchema, description: 'An authorized archived travel reimbursement for the same traveler. Omit all payment source fields for bounded history lookup.' },
    payment: { type: 'object', additionalProperties: false, required: ['payee', 'bank', 'account'],
      description: 'One confirmed payment account. The payee can differ from the traveler. Omit when using payments or sourceRequestId.',
      properties: { payee: paymentTextSchema, bank: paymentTextSchema, account: paymentTextSchema } },
    payments: { ...paymentAllocationsSchema,
      description: '1–20 confirmed payment allocations. Each row has an explicit amount. The sum must match the verified draft total. Omit payment and sourceRequestId.' },
  },
  not: { anyOf: [
    { properties: { sourceRequestId: {}, payment: {} }, required: ['sourceRequestId', 'payment'] },
    { properties: { sourceRequestId: {}, payments: {} }, required: ['sourceRequestId', 'payments'] },
    { properties: { payment: {}, payments: {} }, required: ['payment', 'payments'] },
  ] },
};
export const expensePaymentFillOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'sourceRequestId', 'execution', 'paymentSaved', 'paymentAmountFilled', 'readback', 'preservedFieldsMatched', 'businessComplete', 'dryRun'],
  properties: {
    targetRequestId: idSchema, sourceRequestId: { anyOf: [idSchema, { type: 'null' }] },
    formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    paymentSaved: { type: 'boolean' }, paymentAmountFilled: { type: ['boolean', 'null'] },
    readback: { enum: ['not-run', 'live', 'cached'] }, preservedFieldsMatched: { type: ['boolean', 'null'] },
    businessComplete: { const: false }, dryRun: { type: 'boolean' },
  },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<PaymentFillInput>(expensePaymentFillInputSchema);

export function runExpensePaymentFill(action: 'direct' | 'prepare' | 'apply' | 'reconcile', raw: unknown,
  context: ExecutionContext, executionId?: string) {
  return runExpenseDraftPatch({
    operation: paymentFillOperation, errorPrefix: 'OA_EXPENSE_PAYMENT',
    parse(value) {
      if (!validate(value) || value.sourceRequestId === value.targetRequestId || (value.payment && !validExplicitPayment(value.payment)) ||
          (value.payments && !validPaymentAllocations(value.payments))) {
        throw new CliError('OA_EXPENSE_PAYMENT_INPUT_INVALID', 'Provide the draft ID, its exact revision and at most one valid payment source.', { exitCode: 2 });
      }
      return structuredClone(value);
    },
    digest(input, target, version) { return hashWriteInput({ contract, input, target, version }); },
    result(input: PaymentFillInput, execution: PublicExecutionSummary | null, readback, dryRun, observation?: PaymentFillObservation) {
      return { targetRequestId: input.targetRequestId, sourceRequestId: observation?.sourceRequestId ?? null, execution,
        paymentSaved: readback !== 'not-run', paymentAmountFilled: observation?.paymentAmountFilled ?? null, readback,
        preservedFieldsMatched: readback === 'live' ? true : null, businessComplete: false, dryRun };
    },
    async preflight(client, input, reconcile) {
      const target = requireTravelExpenseBinding(client.profile);
      const operator = await verifyOaOperator(client);
      const read = async (requireEditable: boolean) => readExpenseTargetSnapshot(await client.request({
        method: 'GET', path: detailPath, query: operator.query({ requestId: input.targetRequestId }),
      }, { preserveNumbers: true, signal: client.budget.signal }), input.targetRequestId, operator.operatorId, target, { requireEditable });
      const snapshot = await read(!reconcile);
      if (!reconcile && snapshot.revision !== input.expectedRevision) {
        throw new CliError('OA_EXPENSE_PAYMENT_REVISION_CHANGED', 'Read the current draft revision before preparing the payment update.', { exitCode: 6 });
      }
      // Keep the legacy fingerprint for a historical or single-account execution.
      let travelerId: string | null = null;
      let account: ExpensePaymentAllocation[] | (ExpensePaymentAccount & { sourceRequestId: string | null });
      if (input.payments) {
        account = input.payments;
      } else {
        travelerId = readExpensePaymentSubject(snapshot);
        if (input.payment) {
          account = { ...input.payment, sourceRequestId: null };
        } else {
          const traveler = await new OaPersonResolver({ request: (request, options) =>
            client.request(request, { ...options, rejectUnsafeIntegers: true }) }).resolve({ id: travelerId }, { signal: client.budget.signal });
          account = await resolveExpensePaymentSource(client, operator, { ...input, travelerId, travelerName: traveler.name });
        }
      }
      const sourceRequestId = Array.isArray(account) ? null : account.sourceRequestId;
      const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
      const mappedFields = paymentFields.map(expected => metadata.fields.find(field => field.fieldId === expected.fieldId));
      if (metadata.formId !== target.formId || mappedFields.some((field, i) => {
        const expected = paymentFields[i]!;
        return field?.deleted !== false || field.dataKey !== expected.dataKey || field.componentKey !== expected.componentKey ||
          field.subFormId !== expected.subFormId;
      })) throw new CliError('OA_EXPENSE_PAYMENT_METADATA_INVALID', 'The live payment subform differs from the configured travel template.', { exitCode: 6 });
      const inspection = inspectExpensePaymentFill(snapshot, account, { after: reconcile });
      if (!reconcile && inspection.patch.dataDetails.length === 0) {
        throw new CliError('OA_EXPENSE_PAYMENT_ALREADY_FILLED', 'The existing draft already contains the verified payment fields.', { exitCode: 6 });
      }
      function observe(value: typeof inspection) {
        return {
          fingerprint: hashWriteInput({ contract, target, account, travelerId, mappedFields, before: value.beforeFingerprint }),
          data: { sourceRequestId, paymentAmountFilled: value.paymentAmountFilled },
        };
      }
      return { ...observe(inspection), operator, patch: inspection.patch,
        async observe() { return observe(inspectExpensePaymentFill(await read(true), account, { after: true })); } };
    },
  }, action, raw, context, executionId);
}
