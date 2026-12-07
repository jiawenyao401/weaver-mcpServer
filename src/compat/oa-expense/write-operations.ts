import type { ExecutionContext } from '../../runtime/execute.js';

type WriteAction = 'direct' | 'prepare' | 'apply' | 'reconcile';
type WriteHandler = (action: WriteAction, input: unknown, context: ExecutionContext, executionId?: string) => Promise<unknown>;

// Each shortcut owns its form validation, confirmed write and exact readback.
export const oaWriteHandlers = {
  'oa.expense.draft': async (...args) => (await import('./expense-workflow.js')).runDefaultExpense(...args),
  'oa.expense.home.draft': async (...args) => (await import('./home-expense.js')).runHomeExpense(...args),
  'oa.expense.home.fill': async (...args) => (await import('./home-fill.js')).runHomeFill(...args),
  'oa.expense.invoice.link': async (...args) => (await import('./expense-invoice-link.js')).runExpenseInvoiceLink(...args),
  'oa.expense.invoice.save': async (...args) => (await import('./expense-invoice.js')).runExpenseInvoice(...args),
  'oa.expense.amend': async (...args) => (await import('./expense-amend.js')).runExpenseAmend(...args),
  'oa.expense.payment.fill': async (...args) => (await import('./payment-fill.js')).runExpensePaymentFill(...args),
  'oa.expense.itinerary.fill': async (...args) => (await import('./itinerary-fill.js')).runExpenseItineraryFill(...args),
  'oa.expense.complete': async (...args) => (await import('./expense-complete.js')).runExpenseComplete(...args),
  'oa.expense.invoice.verify': async (...args) => (await import('./expense-invoice-verify.js')).runExpenseInvoiceVerify(...args),
  'oa.workflow.submit': async (...args) => (await import('./expense-submit.js')).runExpenseSubmit(...args),
} satisfies Record<string, WriteHandler>;

type OaWriteOperation = keyof typeof oaWriteHandlers;
export const oaWriteOperations = Object.keys(oaWriteHandlers) as OaWriteOperation[];
