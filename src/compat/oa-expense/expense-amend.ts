import { saveOaWorkflowFormPath as savePath } from '../../providers/oa/workflow.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { OaFormReader } from '../../providers/oa/form.js';
import type { OaClient } from './session.js';
import { requireTravelExpenseBinding, validateExpenseMetadata } from './expense-form.js';
import { amendOperation, validateAmendInput, inspectAmendTarget, type ExpenseAmendInput, type ExpenseAmendResult } from './expense-amend-form.js';
import { runExpenseDraftPatch } from './expense-draft-patch.js';

export { amendOperation, expenseAmendInputSchema, expenseAmendOutputSchema } from './expense-amend-form.js';
export type { ExpenseAmendResult } from './expense-amend-form.js';

const contract = 'travel-main-text-amend-v1';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
// Reference code fixes the wire protocol; it is not an installed runtime dependency.
const protocolHash = hashWriteInput({
  sdk: 'b2f44db2ed8fabbdabf2fb6c12f111ad57e7980d99817ff14706e205919bb105',
  cli: '5ef3e4095e242d3bd9e86847b1c89c5f7c5e00aec252cf8877f057284d085b3b',
  draftPatch: '83c9bbf5c6fba78d660a22b0210e312ca0976d887c8ca3dc4940208a969311e4',
  method: 'POST', path: savePath, userid: 'exact-json-integer', requestId: 'exact-json-integer',
  token: 'runtime-query', fields: ['reason', 'destination'], fullFormReplay: false, submit: false,
});
type Action = 'direct' | 'prepare' | 'apply' | 'reconcile';
type Target = ReturnType<typeof requireTravelExpenseBinding>;
type Inspection = ReturnType<typeof inspectAmendTarget>;

function fingerprint(target: Target, metadataFingerprint: string, beforeFingerprint: string): string {
  return hashWriteInput({ contract, protocolHash, target, metadataFingerprint, beforeFingerprint });
}
function digest(input: ExpenseAmendInput, target: Target, planFingerprint: string): string {
  return hashWriteInput({ contract, protocolHash, input, target, planFingerprint });
}
function changedFields(input: ExpenseAmendInput): ('reason' | 'destination')[] {
  return (['reason', 'destination'] as const).filter(field => input.updates[field] !== undefined);
}
function result(input: ExpenseAmendInput, execution: PublicExecutionSummary | null,
  readback: ExpenseAmendResult['readback'], dryRun = false): Omit<ExpenseAmendResult, 'formUrl' | 'receipt'> {
  return { targetRequestId: input.targetRequestId, execution, changedFields: changedFields(input),
    amendmentObserved: readback !== 'not-run', preservedFieldsMatched: readback === 'live' ? true : null,
    readback, businessComplete: false, dryRun };
}
async function inspect(client: OaClient, input: ExpenseAmendInput, operator: VerifiedOaOperator,
  options: { after?: boolean; requireEditable?: boolean } = {}): Promise<Inspection> {
  const raw = await client.request({ method: 'GET', path: detailPath,
    query: operator.query({ requestId: input.targetRequestId }) }, { signal: client.budget.signal, preserveNumbers: true });
  const checked = inspectAmendTarget(raw, input, operator.operatorId, requireTravelExpenseBinding(client.profile), options);
  client.budget.check(); operator.query();
  return checked;
}
async function preflight(client: OaClient, input: ExpenseAmendInput,
  options: { after?: boolean; requireEditable?: boolean } = {}) {
  const operator = await verifyOaOperator(client), target = requireTravelExpenseBinding(client.profile);
  const fields = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
  const metadataFingerprint = validateExpenseMetadata(fields);
  const inspected = await inspect(client, input, operator, options);
  return { operator, metadataFingerprint, inspected,
    fingerprint: fingerprint(target, metadataFingerprint, inspected.beforeFingerprint) };
}

/** Amend the two existing main Text fields through their original write contract. */
export function runExpenseAmend(action: Action, raw: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseAmendResult> {
  return runExpenseDraftPatch({
    operation: amendOperation, errorPrefix: 'OA_EXPENSE_AMEND', parse: validateAmendInput, digest, result,
    async preflight(client, input, reconcile) {
      const target = requireTravelExpenseBinding(client.profile);
      const checked = await preflight(client, input, reconcile ? { after: true, requireEditable: false } : {});
      return { operator: checked.operator, fingerprint: checked.fingerprint, patch: checked.inspected.patch, data: null,
        async observe() {
          const observed = await inspect(client, input, checked.operator, { after: true, requireEditable: true });
          return { fingerprint: fingerprint(target, checked.metadataFingerprint, observed.beforeFingerprint), data: null };
        } };
    },
  }, action, raw, context, executionId);
}
