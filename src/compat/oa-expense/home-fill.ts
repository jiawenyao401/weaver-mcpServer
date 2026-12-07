import type { ExecutionContext } from '../../runtime/execute.js';
import { CliError } from '../../runtime/errors.js';
import { executionSummarySchema, hashWriteInput } from '../../runtime/write-execution.js';
import { OaFormReader } from '../../providers/oa/form.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema } from '../../providers/oa/form-url.js';
import { verifyOaOperator } from '../../providers/oa/identity.js';
import { resolveOaApplicantOrganization } from '../../providers/oa/organization.js';
import { OaPersonResolver } from '../../providers/oa/person.js';
import { readExpenseTargetSnapshot } from './expense-amend-form.js';
import { runExpenseDraftPatch } from './expense-draft-patch.js';
import { requireHomeExpenseBinding } from './home-expense.js';
import { homeExpenseFieldMappings as fields, validateHomeExpenseMetadata } from './home-expense-form.js';
import { homeFillInputSchema, homeFillMissingFields, homeReimbursee, inspectHomeFill, parseHomeFill } from './home-fill-form.js';
import { resolveExpensePaymentSource } from './payment-source.js';

export { homeFillInputSchema };
const contract = 'home-travel-fill-v1';
export const homeFillOutputSchema = { type: 'object', additionalProperties: false,
  required: ['targetRequestId','execution','formUrl','receipt','draftSaved','revision','readback','preservedFieldsMatched','missingFields','dryRun'],
  properties: { targetRequestId: homeFillInputSchema.properties.targetRequestId, execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema, draftSaved: { type: 'boolean' },
    missingFields: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
    revision: { type: ['string','null'] }, readback: { enum: ['cached','live','not-run'] },
    preservedFieldsMatched: { type: ['boolean','null'] }, dryRun: { type: 'boolean' } } };

export function runHomeFill(action: 'direct' | 'prepare' | 'apply' | 'reconcile', raw: unknown,
  context: ExecutionContext, executionId?: string) {
  return runExpenseDraftPatch({
    operation: 'oa.expense.home.fill', errorPrefix: 'OA_HOME_FILL', parse: parseHomeFill, binding: requireHomeExpenseBinding,
    digest(input,target,version) { return hashWriteInput({ contract, input, target, version }); },
    result(input, execution, readback, dryRun, observation?: { revision: string; missingFields: string[] }) {
      return { targetRequestId: input.targetRequestId, execution, draftSaved: readback !== 'not-run', readback, dryRun,
        missingFields: observation?.missingFields ?? null, revision: observation?.revision ?? null, preservedFieldsMatched: readback === 'live' ? true : null };
    },
    async preflight(client,input,reconcile) {
      const target = requireHomeExpenseBinding(client.profile);
      const operator = await verifyOaOperator(client, { includeDepartment: !!input.fillApplicantOrganization });
      const read = async () => readExpenseTargetSnapshot(await client.request({ method: 'GET',
        path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest', query: operator.query({ requestId: input.targetRequestId }),
      }, { signal: client.budget.signal, preserveNumbers: true }), input.targetRequestId, operator.operatorId, target);
      const snapshot = await read();
      if (!reconcile && snapshot.revision !== input.expectedRevision) throw new CliError('OA_HOME_FILL_REVISION_CHANGED',
        'Read the current home draft and confirm the changes against its latest revision.', { exitCode: 6 });
      const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
      const metadataFingerprint = validateHomeExpenseMetadata(metadata);
      const organization = input.fillApplicantOrganization ? await resolveOaApplicantOrganization(client, operator) : undefined;
      if (organization === null) throw new CliError('OA_HOME_FILL_ORGANIZATION_UNRESOLVED',
        'OA did not establish one applicant department and company.', { exitCode: 6 });
      const travelerId = homeReimbursee(snapshot);
      let payment = input.payment;
      if (payment || input.sourceRequestId || input.paymentFromHistory) {
        const traveler = await new OaPersonResolver({ request: (req, opts) => client.request(req, { ...opts, rejectUnsafeIntegers: true }) })
          .resolve({ id: travelerId }, { signal: client.budget.signal });
        if (input.sourceRequestId || input.paymentFromHistory) payment = await resolveExpensePaymentSource(client, operator,
          { targetRequestId: input.targetRequestId, ...(input.sourceRequestId ? { sourceRequestId: input.sourceRequestId } : {}), travelerId, travelerName: traveler.name },
          { target, mapping: { traveler: fields.reimbursee, payee: fields.payee, bank: fields.bank, account: fields.account } });
        if (payment?.payee !== traveler.name) throw new CliError('OA_HOME_FILL_PAYEE_MISMATCH',
          'The account payee does not match the exact OA reimbursee on this draft.', { exitCode: 6 });
      }
      const facts = { ...(organization ? { organization } : {}), ...(payment ? { payment } : {}) };
      function inspect(current: typeof snapshot, after: boolean) {
        const result = inspectHomeFill(current, input, facts, after);
        return { patch: result.patch, fingerprint: hashWriteInput({ contract, target, travelerId, metadataFingerprint,
          facts, preserved: result.preserved, input }), data: { revision: current.revision, missingFields: homeFillMissingFields(current,input) } };
      }
      const plan = inspect(snapshot,reconcile);
      if (!reconcile && !plan.patch.dataDetails.length) throw new CliError('OA_HOME_FILL_ALREADY_FILLED',
        'The home draft already contains every requested value.', { exitCode: 6 });
      return { ...plan, operator, async observe() { return inspect(await read(), true); } };
    },
  }, action, raw, context, executionId);
}
