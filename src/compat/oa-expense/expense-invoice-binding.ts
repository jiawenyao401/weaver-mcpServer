import type { OaProfile } from './session.js';
import { requireTravelExpenseBinding } from './expense-form.js';
import { requireHomeExpenseBinding } from './home-expense.js';
import { receptionExpenseFormId, receptionExpenseWorkflowId } from './reception-expense-fields.js';

export const invoiceExpenseTypes = ['home-travel', 'business-reception'] as const;
export type InvoiceExpenseType = typeof invoiceExpenseTypes[number];
export const invoiceExpenseTypeSchema = { enum: invoiceExpenseTypes };

/** The existing travel input is untagged. The other templates require explicit selection. */
export function requireExpenseInvoiceBinding(profile: Pick<OaProfile, 'connection'>, expenseType?: InvoiceExpenseType) {
  if (expenseType === 'business-reception') {
    return { formId: receptionExpenseFormId, workflowId: receptionExpenseWorkflowId };
  }
  return expenseType === 'home-travel' ? requireHomeExpenseBinding(profile) : requireTravelExpenseBinding(profile);
}
