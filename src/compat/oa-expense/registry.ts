import type { OperationDefinition } from '../../catalog/operations.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { defaultExpenseInputSchema as expenseInputSchema } from './expense-workflow-input.js';
import { oaDraftContextSchema } from '../../providers/oa/draft-execution.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema } from '../../providers/oa/form-url.js';
import { homeExpenseInputSchema } from './home-expense-form.js';
import { invoiceMaterialsInputSchema, invoiceMaterialsOutputSchema } from '../../providers/oa/invoice-materials.js';
import { expenseInvoiceInputSchema, expenseInvoiceResultSchema } from './expense-invoice.js';
import { invoiceLinkInputSchema, invoiceLinkOutputSchema, invoiceLinkPreflightOutputSchema } from './expense-invoice-link.js';
import { expenseAmendInputSchema, expenseAmendOutputSchema } from './expense-amend-form.js';
import { executionSummarySchema } from '../../runtime/write-execution.js';
import { expenseCompleteInputSchema, expenseCompleteOutputSchema, expenseInspectInputSchema, expenseInspectOutputSchema } from './expense-complete.js';
import { expenseInvoiceVerifyInputSchema, expenseInvoiceVerifyOutputSchema } from './expense-invoice-verify.js';
import { expenseSubmitInputSchema, expenseSubmitOutputSchema } from './expense-submit.js';
import { paymentFillOperation, expensePaymentFillInputSchema, expensePaymentFillOutputSchema } from './payment-fill.js';
import { itineraryFillOperation, expenseItineraryFillInputSchema, expenseItineraryFillOutputSchema } from './itinerary-fill.js';
import { homeFillInputSchema, homeFillOutputSchema } from './home-fill.js';
import { invoiceExpenseTypeSchema, type InvoiceExpenseType } from './expense-invoice-binding.js';
export { oaWriteHandlers as legacyExpenseWriteHandlers } from './write-operations.js';

const expenseResultSchema = {
  type: 'object', additionalProperties: false,
  required: ['mode', 'businessComplete', 'draftSaved', 'execution', 'requestId', 'formUrl', 'receipt', 'readback', 'revision', 'travelRowIndices', 'serverDefaultsPresent', 'repeatedNoticeTruncated', 'materialCount', 'invoiceMaterialCount', 'invoicesLinkedToDraft', 'missingFacts', 'dryRun'],
  properties: {
    mode: { const: 'incomplete' }, businessComplete: { const: false }, draftSaved: { type: 'boolean' },
    oaContext: { anyOf: [oaDraftContextSchema, { type: 'null' }] },
    formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] },
    requestId: { anyOf: [{ type: 'string', pattern: '^[1-9][0-9]{0,127}$' }, { type: 'null' }] },
    readback: { enum: ['not-run', 'live', 'cached'] }, serverDefaultsPresent: { type: ['boolean', 'null'] },
    repeatedNoticeTruncated: { type: ['boolean', 'null'] },
    revision: { type: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
    travelRowIndices: { type: 'array', maxItems: 1000, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
    materialCount: { type: 'integer', minimum: 0, maximum: 10 }, invoiceMaterialCount: { type: 'integer', minimum: 0, maximum: 10 },
    invoicesLinkedToDraft: { type: 'boolean' },
    workflowComplete: { type: 'boolean' }, invoiceInfoIds: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[1-9][0-9]{0,127}$' } },
    pendingClaimCount: { type: 'integer', minimum: 0, maximum: 10 }, claimAmountsConfirmed: { type: 'boolean' },
    missingFacts: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 256 } }, dryRun: { type: 'boolean' },
  },
};
const invoiceTemplateInput = { type: 'object', properties: { expenseType: invoiceExpenseTypeSchema }, additionalProperties: false };

/** Existing expense contracts kept together at the composition point for CLI and MCP callers. */
export const legacyExpenseOperations: readonly OperationDefinition[] = [
  { id: 'oa.expense.materials.check', providers: ['oa'], mcp: { requires: 'none', files: 'read' }, command: ['oa', 'expense', 'materials', 'check'],
    description: 'Check invoice facts against local PDF, OFD or image digests, evidence and exact amounts offline. Supports PDF and Word supporting documents.',
    effects: ['read'], inputSchema: invoiceMaterialsInputSchema, outputSchema: invoiceMaterialsOutputSchema },
  { id: 'oa.expense.draft', aliases: ['+draft'], providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'expense', 'draft'], description: 'Create and read back a travel draft. Set fillApplicantOrganization to true for new tasks. With confirmed facts from original PDF or OFD invoices and authorization to verify and link, pass structured invoices and support PDF/DOC/DOCX together to match, save, verify and link them in this execution. Verification may consume quota. Pass [] for no materials. Live full readback returns the revision and traveler row indexes for continuation.',
    effects: ['remote-write'], inputSchema: expenseInputSchema, outputSchema: expenseResultSchema },
  { id: 'oa.expense.home.draft', providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'expense', 'home-travel', 'draft'],
    description: 'Create one home-travel draft with verified applicant organization, distinct residence and itinerary facts, optional supporting documents and a form URL. Continue invoices and confirmed finances on the same request.',
    effects: ['remote-write'], inputSchema: homeExpenseInputSchema, outputSchema: expenseResultSchema },
  { id: 'oa.expense.home.fill', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'home-travel', 'fill'],
    description: 'Update the same editable home-travel draft with confirmed itinerary, organization, invoice claims, expense totals or up to 20 explicit payment allocations. Use oa.expense.inspect with expenseType home-travel for its current revision.',
    effects: ['remote-write'], inputSchema: homeFillInputSchema, outputSchema: homeFillOutputSchema },
  { id: 'oa.expense.invoice.save', providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'expense', 'invoice', 'save'], description: 'Save a PDF or OFD invoice on an explicit expense draft. Use expenseType "business-reception" for 业务接待报销, or "home-travel" for 往返居住地. Use material.source="oa-ocr" for travel OFDs and for PDFs or OFDs in the two explicitly tagged templates.',
    effects: ['remote-write'], inputSchema: expenseInvoiceInputSchema, outputSchema: expenseInvoiceResultSchema },
  { id: 'oa.expense.invoice.preflight', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'invoice', 'preflight'],
    description: 'Verify the dedicated invoice fields of a travel, home-travel or business-reception reimbursement template.',
    effects: ['read'], inputSchema: invoiceTemplateInput, outputSchema: invoiceLinkPreflightOutputSchema },
  { id: 'oa.expense.invoice.link', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'invoice', 'link'],
    description: 'Link verified invoice entities to an editable reimbursement draft. For 业务接待报销 use expenseType "business-reception" and supply each existing fee row’s dataIndex. Use "home-travel" to record face and claimed amounts separately in 往返居住地.',
    effects: ['remote-write'], inputSchema: invoiceLinkInputSchema, outputSchema: invoiceLinkOutputSchema },
  { id: 'oa.expense.amend', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'amend'], description: 'Amend explicit main text fields of an existing draft and verify all preserved form values.',
    effects: ['remote-write'], inputSchema: expenseAmendInputSchema, outputSchema: expenseAmendOutputSchema },
  { id: paymentFillOperation, providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'payment', 'fill'],
    description: 'Fill up to 20 confirmed payment allocations on one existing travel draft. Explicit payees may differ from the traveler. Archived account lookup uses the same traveler. Requires the current revision and returns readback evidence without account values.',
    effects: ['remote-write'], inputSchema: expensePaymentFillInputSchema, outputSchema: expensePaymentFillOutputSchema },
  { id: itineraryFillOperation, providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'itinerary', 'fill'],
    description: 'Fill confirmed blank itinerary fields on existing traveler rows in an editable travel draft. Requires the current draft revision and exact row indexes.',
    effects: ['remote-write'], inputSchema: expenseItineraryFillInputSchema, outputSchema: expenseItineraryFillOutputSchema },
  { id: 'oa.expense.inspect', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'inspect'], description: 'Read an expense draft revision and references. For 业务接待报销 use expenseType "business-reception" to obtain existing expenseRowIndices for invoice linking.',
    effects: ['read'], inputSchema: expenseInspectInputSchema, outputSchema: expenseInspectOutputSchema },
  { id: 'oa.expense.complete', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'complete'], description: 'Fill an existing travel draft with explicit financial facts and verify preserved data.',
    effects: ['remote-write'], inputSchema: expenseCompleteInputSchema, outputSchema: expenseCompleteOutputSchema },
  { id: 'oa.expense.invoice.verify', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'expense', 'invoice', 'verify'], description: 'Verify one saved invoice on an editable reimbursement draft. Use the matching expenseType for home-travel or business-reception. Reuses current OA proof or requests a verification that may consume quota.',
    effects: ['remote-write'], inputSchema: expenseInvoiceVerifyInputSchema, outputSchema: expenseInvoiceVerifyOutputSchema },
  { id: 'oa.workflow.submit', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'workflow', 'submit'], description: 'First submission of the configured travel reimbursement draft only. Requires complete expense data, current revision and invoice checks.',
    effects: ['remote-write'], inputSchema: expenseSubmitInputSchema, outputSchema: expenseSubmitOutputSchema },
];

type ReadHandler = (input: Record<string, unknown>, context: ExecutionContext) => Promise<unknown>;

export const legacyExpenseReadHandlers = {
  'oa.expense.invoice.preflight': async (input, context) => {
    const { runExpenseInvoicePreflight } = await import('./expense-invoice-link.js');
    return runExpenseInvoicePreflight(context, input.expenseType as InvoiceExpenseType | undefined);
  },
  'oa.expense.materials.check': async (input, context) => {
    const { checkInvoiceMaterials } = await import('../../providers/oa/invoice-materials.js');
    return checkInvoiceMaterials(input, { signal: context.signal, fileReadPolicy: context.fileReadPolicy });
  },
  'oa.expense.inspect': async (input, context) => {
    const { inspectExpenseTarget } = await import('./expense-complete.js');
    return inspectExpenseTarget(input as { targetRequestId: string; expenseType?: InvoiceExpenseType; includeFillStatus?: boolean }, context);
  },
} satisfies Record<string, ReadHandler>;
