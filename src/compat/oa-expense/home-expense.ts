import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { verifyOaOperator } from '../../providers/oa/identity.js';
import { resolveOaApplicantOrganization } from '../../providers/oa/organization.js';
import { OaPersonResolver } from '../../providers/oa/person.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { isOaTeamWorkflowCreatable } from '../../providers/oa/workflow.js';
import type { OaProfile } from '../../providers/oa/session.js';
import { runOaDraft, assertDraftReference, type OaDraftDefinition, type OaDraftAction } from '../../providers/oa/draft-execution.js';
import { expenseDraftResult, type ExpenseDraftObservation } from './draft-result.js';
import { readDraftPosition } from './expense-amend-form.js';
import { homeExpenseFormId, homeExpenseWorkflowId, homeExpenseMissingFacts, validateHomeExpenseInput, validateHomeExpenseTextLimits,
  validateHomeExpenseMetadata, buildHomeExpenseForm, verifyHomeExpenseDraft, type HomeExpenseInput } from './home-expense-form.js';

export { homeExpenseWorkflowId } from './home-expense-form.js';
export function requireHomeExpenseBinding({ connection }: Pick<OaProfile, 'connection'>) {
  const target = connection.homeTravelExpense;
  if (!target || target.workflowId !== homeExpenseWorkflowId || target.formId !== homeExpenseFormId) {
    throw new CliError('OA_HOME_EXPENSE_BINDING_REQUIRED', 'Configure the verified home-travel workflow, form and an applicable binding verification method for this operator.', { exitCode: 2 });
  }
  return target;
}

const contract = 'home-travel-incomplete-v3';
const definition: OaDraftDefinition<HomeExpenseInput, ExpenseDraftObservation & { organizationSaved: boolean }> = {
  operation: 'oa.expense.home.draft', contract, legacyContract: ['home-travel-incomplete-v2', 'home-travel-incomplete-v1'], errorPrefix: 'OA_EXPENSE',
  validateCurrentInput: validateHomeExpenseTextLimits,
  validateWriteInput(input) {
    if (input.materials.some(material => material.kind === 'invoice')) {
      throw new CliError('OA_HOME_EXPENSE_INVOICE_ROUTE_REQUIRED', 'Invoice originals require the dedicated home-travel invoice route before they can be linked to this draft.', {
        exitCode: 2, hint: 'Keep each invoice original for this task. Save the home draft with support materials, then use oa.expense.invoice.save, oa.expense.invoice.verify and oa.expense.invoice.link with expenseType home-travel and this draft’s requestId.',
      });
    }
  },
  binding: requireHomeExpenseBinding,
  async prepare(client, input, contractVersion) {
    const target = requireHomeExpenseBinding(client.profile);
    const current = contractVersion === contract;
    const operator = await verifyOaOperator(client, { includeDepartment: current });
    const reimbursee = await new OaPersonResolver({ request: (request, options) => client.request(request,
      { ...options, rejectUnsafeIntegers: true }) }).resolve({ name: input.reimburseeName }, { signal: client.budget.signal });
    const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
    const metadataFingerprint = validateHomeExpenseMetadata(metadata);
    if (target.bindingVerification === 'creatable-workflow') {
      if (!await isOaTeamWorkflowCreatable(client, operator, target)) {
        throw new CliError('OA_HOME_EXPENSE_BINDING_MISMATCH', 'The configured home-travel workflow is not uniquely available to this OA operator.', {
          exitCode: 6, hint: 'Verify this home-travel workflow and form pairing and the configured OA operator’s initiation access.',
        });
      }
    } else {
      const reference = await client.request({ method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
        query: operator.query({ requestId: target.bindingRequestId }) }, { signal: client.budget.signal, preserveNumbers: true });
      assertDraftReference(reference, target, 'OA_EXPENSE_BINDING_MISMATCH');
    }
    const organization = current ? await resolveOaApplicantOrganization(client, operator) : null;
    client.budget.check(); operator.query();
    return { target, operator,
      fingerprint: hashWriteInput({ contract: contractVersion, metadataFingerprint, target, reimburseeId: reimbursee.operatorId,
        ...(current ? { organization } : {}) }),
      materialize(fileIds) {
        const form = buildHomeExpenseForm(input, { operatorId: operator.operatorId, travelerId: reimbursee.operatorId }, fileIds, organization ?? undefined);
        return { form, ...(contractVersion === 'home-travel-incomplete-v1' ? {} : { verifyCreatePermission: true as const }),
          verifySaved: (raw, requestId) => ({ ...verifyHomeExpenseDraft(raw, { requestId, workflowId: target.workflowId, form }, { currentDates: current }),
            position: readDraftPosition(raw, requestId, operator.operatorId, target), organizationSaved: organization !== null }) };
      } };
  },
};

/** The home template has its own schema and binding while sharing the tracked draft lifecycle. */
export async function runHomeExpense(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string) {
  const input = validateHomeExpenseInput(value);
  const draft = await runOaDraft(definition, action, input, context, executionId);
  const missingFacts = draft.readback === 'cached' ? ['本次复用了创建回执，请按原单号读取草稿当前待补项']
    : homeExpenseMissingFacts(input, draft.observation?.organizationSaved);
  return expenseDraftResult(draft, input.materials, missingFacts);
}
