import { CliError, readUpstreamError, withUpstreamError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { hashWriteInput, type PublicExecutionSummary } from '../../runtime/write-execution.js';
import type { OaClient } from '../../providers/oa/session.js';
import { readOaExecutionStatus } from '../../providers/oa/execution-status.js';
import { verifyOaOperator, type VerifiedOaOperator } from '../../providers/oa/identity.js';
import { OaPersonResolver } from '../../providers/oa/person.js';
import { resolveOaApplicantOrganization } from '../../providers/oa/organization.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { validateExpenseInput, validateExpenseTextLimits, validateExpenseMetadata, buildExpenseForm, buildLegacyExpenseForm, expenseApplicantOrganizationFields,
  verifyExpenseDraft, expensePendingFacts, requireTravelExpenseBinding, type ExpenseInput } from './expense-form.js';
import { expenseWriteOperations, validateExpenseStatusLocator, type ExpenseStatusLocator } from './expense-status-input.js';
import { runOaDraft, assertDraftReference, type OaDraftAction, type OaDraftBinding, type OaDraftDefinition, type OaDraftPlan } from '../../providers/oa/draft-execution.js';
import { isOaTeamWorkflowCreatable } from '../../providers/oa/workflow.js';
import { expenseDraftResult, type ExpenseDraftObservation, type ExpenseDraftResult } from './draft-result.js';
import { readDraftPosition } from './expense-amend-form.js';

const operation = 'oa.expense.draft';
const contract = 'travel-incomplete-v3';
const previousContract = 'travel-incomplete-v2';
const legacyContract = 'travel-incomplete-v1';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
export type ExpenseResult = ExpenseDraftResult;
function missing(): never { throw new CliError('EXECUTION_NOT_FOUND', 'No expense execution exists in this configuration and operator scope.', { exitCode: 6 }); }

function explainPersonLookup(error: unknown, hint: string): never {
  if (!(error instanceof CliError) || (error.code !== 'OA_OPERATOR_NOT_FOUND' && error.code !== 'OA_OPERATOR_AMBIGUOUS')) throw error;
  throw new CliError(error.code, error.message, { exitCode: error.exitCode, retryable: error.retryable, hint });
}

async function verifyTravelBinding(client: OaClient, operator: VerifiedOaOperator, target: OaDraftBinding): Promise<void> {
  const byCreatableWorkflow = client.profile.connection.travelExpense?.bindingVerification === 'creatable-workflow';
  try {
    if (byCreatableWorkflow) {
      if (!await isOaTeamWorkflowCreatable(client, operator, target)) {
        throw new CliError('OA_EXPENSE_BINDING_MISMATCH', 'The configured travel workflow is not uniquely available to this OA operator.', {
          exitCode: 6, hint: 'Stop this draft step. Ask the configuration maintainer to verify the configured workflow and form in this OA environment.',
        });
      }
      return;
    }
    const { bindingRequestId } = target;
    if (bindingRequestId === undefined) {
      throw new CliError('OA_EXPENSE_BINDING_REQUIRED', 'The OA profile lacks a travel expense reference request.', { exitCode: 2 });
    }
    const response = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: bindingRequestId }) },
      { signal: client.budget.signal, preserveNumbers: true });
    assertDraftReference(response, { ...target, bindingRequestId }, 'OA_EXPENSE_BINDING_MISMATCH');
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== 'OA_BUSINESS_ERROR') throw error;
    const upstream = readUpstreamError(error);
    throw withUpstreamError(new CliError('OA_EXPENSE_BINDING_UNREADABLE', byCreatableWorkflow
      ? 'OA rejected reading workflows that this operator can initiate.'
      : 'OA rejected reading the configured travel expense reference request.', {
      exitCode: 6,
      hint: byCreatableWorkflow
        ? 'Stop this draft step. Ask the configuration maintainer to verify workflow initiation access for this OA application and operator.'
        : 'Stop this draft step. Ask the configuration maintainer to verify that the configured OA application and operator can read the travelExpense bindingRequestId in this environment.',
    }), upstream?.code, byCreatableWorkflow ? 'oa-business' : 'workflow-detail');
  }
}

const travelDraft: OaDraftDefinition<ExpenseInput, ExpenseDraftObservation> = {
  operation, contract, legacyContract: [legacyContract, previousContract], errorPrefix: 'OA_EXPENSE',
  previousWriteContract: previousContract,
  validateCurrentInput: validateExpenseTextLimits,
  validateWriteInput(input) {
    if (input.materials.some(material => material.kind === 'invoice')) {
      throw new CliError('OA_EXPENSE_INVOICE_ROUTE_REQUIRED', 'Invoice originals must use the dedicated invoice route, not ordinary draft attachments.', {
        exitCode: 2,
        hint: 'Use the expense workflow skill with structured invoice facts. Pass only support materials to oa expense draft when calling it as a standalone step.',
      });
    }
  },
  binding: requireTravelExpenseBinding,
  async prepare(client, input, version) {
    if (version !== contract && version !== previousContract && version !== legacyContract) {
      throw new CliError('OA_EXPENSE_PLAN_CHANGED', 'The saved draft contract is unsupported.', { exitCode: 6 });
    }
    const target = requireTravelExpenseBinding(client.profile);
    const explicitOrganization = input.fillApplicantOrganization === true;
    const operator = await verifyOaOperator(client, { includeDepartment: explicitOrganization || (version === contract ? 'if-known' : false) }).catch(error =>
      explainPersonLookup(error, 'Ask the configuration maintainer to verify the configured OA operator in this environment.'));
    await verifyTravelBinding(client, operator, target);
    const traveler = await new OaPersonResolver({ request: (request, options) => client.request(request,
      { ...options, rejectUnsafeIntegers: true }) }).resolve({ name: input.travelerName }, { signal: client.budget.signal }).catch(error =>
      explainPersonLookup(error, 'Verify the reimbursee’s exact and unique OA personnel record in this environment.'));
    const fields = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
    const canDefaultOrganization = version === contract && operator.departmentId &&
      Object.values(expenseApplicantOrganizationFields).every(expected => fields.fields.some(field =>
        field.fieldId === expected.fieldId && field.dataKey === expected.dataKey && field.deleted === false &&
        field.componentKey === expected.componentKey && field.subFormId === expected.subFormId));
    const organization = explicitOrganization || canDefaultOrganization ? await resolveOaApplicantOrganization(client, operator) ?? undefined : undefined;
    if (explicitOrganization && !organization) {
      throw new CliError('OA_EXPENSE_APPLICANT_ORG_UNRESOLVED', 'The configured OA applicant’s department and company could not be resolved.', {
        exitCode: 6, hint: 'Check the applicant’s OA organization before saving this draft.',
      });
    }
    const effectiveInput = organization ? { ...input, fillApplicantOrganization: true as const } : input;
    const metadataFingerprint = validateExpenseMetadata(fields, organization !== undefined);
    client.budget.check(); operator.query();
    return { target, operator,
      fingerprint: hashWriteInput({ contract: version, metadataFingerprint, target, travelerId: traveler.operatorId,
        ...(organization === undefined ? {} : { organization }) }),
      materialize(fileIds) {
        const identities = { operatorId: operator.operatorId, travelerId: traveler.operatorId };
        const form = version === legacyContract ? buildLegacyExpenseForm(input, identities, fileIds)
          : buildExpenseForm(effectiveInput, identities, fileIds, organization);
        return { form,
          verifySaved(raw, requestId) { return { ...verifyExpenseDraft(raw, { requestId, workflowId: target.workflowId, form,
            ...(organization === undefined ? {} : { organization }),
            ...(input.confirmedNotes === undefined ? {} : { confirmedNotes: input.confirmedNotes }) },
            { allowLegacyRepeatedNoticeTruncation: version === legacyContract }),
            position: readDraftPosition(raw, requestId, operator.operatorId, target) }; },
        };
      },
    };
  },
};

/** The default travel workflow uses the same fixed identity, metadata and base-form preparation. */
export async function prepareTravelWorkflowDraft(client: OaClient, input: unknown, usePreviousContract = false): Promise<OaDraftPlan<ExpenseDraftObservation>> {
  const value = validateExpenseInput(input);
  travelDraft.validateWriteInput?.(value);
  validateExpenseTextLimits(value);
  return travelDraft.prepare(client, value, usePreviousContract ? previousContract : contract);
}

/** Read local execution evidence without loading credentials or issuing requests. */
export async function expenseStatus(input: string | ExpenseStatusLocator, context: ExecutionContext): Promise<PublicExecutionSummary> {
  const record = await readOaExecutionStatus(validateExpenseStatusLocator(input), context);
  if (!expenseWriteOperations.includes(record.operation as typeof expenseWriteOperations[number])) missing();
  return record;
}

/** The travel adapter retains its persisted v1/v2 contracts behind the shared draft lifecycle. */
export async function runExpense(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string): Promise<ExpenseResult> {
  const input = validateExpenseInput(value);
  return expenseDraftResult(await runOaDraft(travelDraft, action, input, context, executionId), input.materials, expensePendingFacts);
}
