export { receptionExpenseWorkflowId, receptionExpenseFormId } from '../../providers/oa/specialized-templates.js';
export const receptionExpenseAttachmentFieldId = '1253312392526553091';

const subFormId = '1258624704292749324';
export const receptionInvoiceFields = {
  invoice: { fieldId: '1258626495377997824', dataKey: 'xgfp', componentKey: 'EinvoiceComponent', subFormId },
  invoiceDate: { fieldId: '1258624704292749325', dataKey: 'fprq', componentKey: 'DateComponent', subFormId },
  invoiceAmount: { fieldId: '1258626495377997826', dataKey: 'bxje', componentKey: 'Money', subFormId },
  buyer: { fieldId: '1297920996585201667', dataKey: 'gmf', componentKey: 'Text', subFormId },
  description: { fieldId: '1258624704292749327', dataKey: 'fysm', componentKey: 'Text', subFormId },
  defaults: [
    { fieldId: '1258624704292749326', dataKey: 'fykm', componentKey: 'RelateBrowser', subFormId },
    { fieldId: '1258626495377997825', dataKey: 'xglc', componentKey: 'Workflow', subFormId },
    { fieldId: '1271119502856052737', dataKey: 'fplx', componentKey: 'Text', subFormId },
    { fieldId: '1271119502856052738', dataKey: 'bhsje', componentKey: 'Money', subFormId },
  ],
} as const;
