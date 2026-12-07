import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { expenseApplicantOrganizationFields, expenseFormId, expensePendingFacts } from './expense-form.js';
import type { ExpenseSnapshotRow } from './expense-amend-form.js';
import type { FormFieldsResult } from '../../providers/oa/form.js';
import { expensePaymentAmountSchema as moneySchema, expensePaymentTextSchema as textSchema, paymentAllocationsSchema, type ExpensePaymentAllocation } from './payment-allocation.js';

// Fixed schema IDs; component/dataKey spellings use the captured 49-field production metadata.
export const expenseCompleteFieldMappings = Object.freeze({
  applicant: {"fieldId": "1253299610586439685", "dataKey": "sqr", "componentKey": "Employee", "subFormId": "-1", "encoding": "dataOptions", "group": "main"},
  department: { ...expenseApplicantOrganizationFields.department, encoding: 'dataOptions', group: 'main' } as const,
  applicationDate: {"fieldId": "1253299610586439687", "dataKey": "sqrq", "componentKey": "DateComponent", "subFormId": "-1", "encoding": "content", "group": "main"},
  reason: {"fieldId": "1253299610586439688", "dataKey": "ccsy", "componentKey": "Text", "subFormId": "-1", "encoding": "content", "group": "main"},
  totalAmount: {"fieldId": "1253299610586439689", "dataKey": "bxze", "componentKey": "Money", "subFormId": "-1", "encoding": "content", "group": "main"},
  destination: {"fieldId": "1302769739714297858", "dataKey": "mdd", "componentKey": "Text", "subFormId": "-1", "encoding": "content", "group": "main"},
  attachments: {"fieldId": "1253299885531455490", "dataKey": "fj", "componentKey": "FileComponent", "subFormId": "-1", "encoding": "dataOptions", "group": "main"},
  subcompany: { ...expenseApplicantOrganizationFields.subcompany, encoding: 'dataOptions', group: 'main' } as const,
  projectName: {"fieldId": "1276692845840220160", "dataKey": "xmmc", "componentKey": "Text", "subFormId": "-1", "encoding": "content", "group": "main"},
  relatedRequest: {"fieldId": "1274903884402851842", "dataKey": "xglc", "componentKey": "Workflow", "subFormId": "-1", "encoding": "dataOptions", "group": "main"},
  budget: {"fieldId": "1257755944102051841", "dataKey": "yskm", "componentKey": "RelateBrowser", "subFormId": "-1", "encoding": "dataOptions", "group": "main"},
  expenseBearer: {"fieldId": "1257756446579671040", "dataKey": "fycdzt", "componentKey": "Text", "subFormId": "-1", "encoding": "content", "group": "main"},
  payee: {"fieldId": "1266384292806893592", "dataKey": "skr", "componentKey": "Text", "subFormId": "1266384292806893591", "encoding": "content", "group": "payment"},
  bank: {"fieldId": "1266384292806893593", "dataKey": "khyx", "componentKey": "Text", "subFormId": "1266384292806893591", "encoding": "content", "group": "payment"},
  account: {"fieldId": "1266384292806893594", "dataKey": "yxzh", "componentKey": "Text", "subFormId": "1266384292806893591", "encoding": "content", "group": "payment"},
  paymentAmount: {"fieldId": "1266384292806893595", "dataKey": "fkje", "componentKey": "Money", "subFormId": "1266384292806893591", "encoding": "content", "group": "payment"},
  traveler: {"fieldId": "1253299885531455493", "dataKey": "ccr", "componentKey": "Employee", "subFormId": "1253299885531455491", "encoding": "dataOptions", "group": "travel"},
  departureTime: {"fieldId": "1253300757384650752", "dataKey": "cfsj", "componentKey": "DateComponent", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  origin: {"fieldId": "1253300757384650753", "dataKey": "cfdd", "componentKey": "City", "subFormId": "1253299885531455491", "encoding": "dataOptions", "group": "travel"},
  arrivalTime: {"fieldId": "1253300757384650754", "dataKey": "ddsj", "componentKey": "DateComponent", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  arrivalPlace: {"fieldId": "1253300757384650755", "dataKey": "dddd", "componentKey": "City", "subFormId": "1253299885531455491", "encoding": "dataOptions", "group": "travel"},
  transport: {"fieldId": "1253300757384650756", "dataKey": "jtgj", "componentKey": "Text", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  documentCount: {"fieldId": "1253300877710843914", "dataKey": "djzs", "componentKey": "NumberComponent", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  transportationAmount: {"fieldId": "1253300877710843915", "dataKey": "je", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  dayCount: {"fieldId": "1253300877710843916", "dataKey": "ccts", "componentKey": "NumberComponent", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  dailySubsidy: {"fieldId": "1253300877710843917", "dataKey": "mtbt", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  subsidyAmount: {"fieldId": "1253300877710843918", "dataKey": "btje", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  lodgingAmount: {"fieldId": "1253301307157241864", "dataKey": "zsf", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  localTransportAmount: {"fieldId": "1253301307157241865", "dataKey": "snjtf", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  otherAmount: {"fieldId": "1253301307157241866", "dataKey": "qtje", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  rowTotal: {"fieldId": "1253301307157241867", "dataKey": "hj", "componentKey": "Money", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  note: {"fieldId": "1253301307157241868", "dataKey": "tssm", "componentKey": "Text", "subFormId": "1253299885531455491", "encoding": "content", "group": "travel"},
  legacyOrigin: {"fieldId": "1271135965534199813", "dataKey": "ccddx", "componentKey": "City", "subFormId": "1253299885531455491", "encoding": "dataOptions", "group": "travel"},
  legacyDestination: {"fieldId": "1271135965534199814", "dataKey": "ddddx", "componentKey": "City", "subFormId": "1253299885531455491", "encoding": "dataOptions", "group": "travel"},
  invoice: {"fieldId": "1261248478487396360", "dataKey": "scfp", "componentKey": "EinvoiceComponent", "subFormId": "1261248478487396359", "encoding": "dataOptions", "group": "invoice"},
  invoiceDate: {"fieldId": "1261248478487396361", "dataKey": "fprq", "componentKey": "DateComponent", "subFormId": "1261248478487396359", "encoding": "content", "group": "invoice"},
  invoiceAmount: {"fieldId": "1261249637910462469", "dataKey": "fpje", "componentKey": "Money", "subFormId": "1261248478487396359", "encoding": "content", "group": "invoice"},
  buyer: {"fieldId": "1297967841852219392", "dataKey": "gmf", "componentKey": "Text", "subFormId": "1261248478487396359", "encoding": "content", "group": "invoice"},
  description: {"fieldId": "1261490955110727680", "dataKey": "fysm", "componentKey": "Text", "subFormId": "1261248478487396359", "encoding": "content", "group": "invoice"},
  relatedFlow: {"fieldId": "1261490955110727681", "dataKey": "xglc", "componentKey": "Workflow", "subFormId": "1261248478487396359", "encoding": "dataOptions", "group": "invoice"},
  relatedAttachment: {"fieldId": "1261490955110727682", "dataKey": "xgfj", "componentKey": "FileComponent", "subFormId": "1261248478487396359", "encoding": "dataOptions", "group": "invoice"},
});
for (const field of Object.values(expenseCompleteFieldMappings)) Object.freeze(field);

// These optional references remain untouched by the financial renderer. Every other mapped field is controlled,
// including the invoice subform when an explicit subsidy-only intent contains no invoices.
const preservedFieldNames = new Set(['projectName', 'relatedRequest', 'budget', 'expenseBearer', 'legacyOrigin', 'legacyDestination', 'relatedFlow', 'relatedAttachment']);
export const expenseCompleteControlledFieldIds: readonly string[] = Object.freeze(Object.entries(expenseCompleteFieldMappings)
  .filter(([name]) => !preservedFieldNames.has(name)).map(([, field]) => field.fieldId));

export type ExpenseCategory = 'transportation' | 'lodging' | 'localTransport' | 'other';
export interface CompleteCity { optionId: string; content: string }
export interface ExpenseCompleteDay {
  date: string; departureTime: string; arrivalTime: string; origin: CompleteCity; destination: CompleteCity;
  transport: string; documentCount: number; transportationAmount: string; lodgingAmount: string;
  localTransportAmount: string; otherAmount: string; subsidy: { amount: string; policyBasis: string }; note: string;
}
export interface ExpenseCompleteInvoice {
  infoId: string; number: string; date: string; buyer: string; totalAmount: string; claimedAmount: string; description: string;
  allocations: { date: string; category: ExpenseCategory; amount: string }[];
}
export type ExpenseMaterialDecision =
  | { attachmentId: string; kind: 'support'; decision: 'support' }
  | { attachmentId: string; kind: 'invoice'; decision: 'include'; infoId: string }
  | { attachmentId: string; kind: 'invoice'; decision: 'exclude'; reason: string };
export interface ExpenseCompleteInput {
  targetRequestId: string; expectedRevision: string; travelerId: string; departmentId: string; subcompanyId: string;
  applicationDate: string; reason: string; destination: string;
  payments: ExpensePaymentAllocation[];
  days: ExpenseCompleteDay[]; attachmentIds: string[]; materialDecisions: ExpenseMaterialDecision[]; invoices: ExpenseCompleteInvoice[];
}
export interface ExpenseCompleteField {
  fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string; content?: string; type?: string }[];
}
export interface ExpenseCompleteForm { formId: typeof expenseFormId; module: 'workflow'; dataDetails: ExpenseCompleteField[] }
export interface ExpenseCompleteTotals {
  totalAmount: string; paymentAmount: string; includedInvoiceAmount: string; subsidyAmount: string;
  days: { date: string; totalAmount: string }[];
}
const idSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[1-9][0-9]*(?![\\s\\S])' };
const dateSchema = { type: 'string', minLength: 10, maxLength: 10, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const timeSchema = { type: 'string', minLength: 13, maxLength: 13, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}$' };
const citySchema = { type: 'object', additionalProperties: false, required: ['optionId', 'content'], properties: {
  optionId: { type: 'string', maxLength: 386, pattern: '^[1-9][0-9]{0,127},[1-9][0-9]{0,127},[1-9][0-9]{0,127}(?![\\s\\S])' }, content: textSchema,
} };
const categories = ['transportation', 'lodging', 'localTransport', 'other'] as const;
export const expenseCompleteInputSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'expectedRevision', 'travelerId', 'departmentId', 'subcompanyId', 'applicationDate', 'reason', 'destination', 'payments', 'days', 'attachmentIds', 'materialDecisions', 'invoices'],
  properties: {
    targetRequestId: idSchema, expectedRevision: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' },
    travelerId: idSchema, departmentId: idSchema, subcompanyId: idSchema,
    applicationDate: dateSchema, reason: textSchema, destination: textSchema,
    payments: paymentAllocationsSchema,
    days: { type: 'array', minItems: 1, maxItems: 366, items: { type: 'object', additionalProperties: false,
      required: ['date', 'departureTime', 'arrivalTime', 'origin', 'destination', 'transport', 'documentCount', 'transportationAmount', 'lodgingAmount', 'localTransportAmount', 'otherAmount', 'subsidy', 'note'],
      properties: { date: dateSchema, departureTime: timeSchema, arrivalTime: timeSchema, origin: citySchema, destination: citySchema,
        transport: textSchema, documentCount: { type: 'integer', minimum: 0, maximum: 1000 }, transportationAmount: moneySchema,
        lodgingAmount: moneySchema, localTransportAmount: moneySchema, otherAmount: moneySchema,
        subsidy: { type: 'object', additionalProperties: false, required: ['amount', 'policyBasis'], properties: { amount: moneySchema, policyBasis: textSchema } }, note: textSchema } } },
    attachmentIds: { type: 'array', maxItems: 10, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' } },
    materialDecisions: { type: 'array', maxItems: 10, items: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['attachmentId', 'kind', 'decision'], properties: {
        attachmentId: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' }, kind: { const: 'support' }, decision: { const: 'support' } } },
      { type: 'object', additionalProperties: false, required: ['attachmentId', 'kind', 'decision', 'infoId'], properties: {
        attachmentId: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' }, kind: { const: 'invoice' }, decision: { const: 'include' }, infoId: idSchema } },
      { type: 'object', additionalProperties: false, required: ['attachmentId', 'kind', 'decision', 'reason'], properties: {
        attachmentId: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' }, kind: { const: 'invoice' }, decision: { const: 'exclude' }, reason: textSchema } },
    ] } },
    invoices: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false,
      required: ['infoId', 'number', 'date', 'buyer', 'totalAmount', 'claimedAmount', 'description', 'allocations'], properties: {
        infoId: idSchema, number: { type: 'string', minLength: 20, maxLength: 20, pattern: '^[0-9]{20}$' }, date: dateSchema,
        buyer: textSchema, totalAmount: moneySchema, claimedAmount: moneySchema, description: textSchema,
        allocations: { type: 'array', minItems: 1, maxItems: 1464, items: { type: 'object', additionalProperties: false,
          required: ['date', 'category', 'amount'], properties: { date: dateSchema, category: { enum: categories }, amount: moneySchema } } },
      } } },
  },
};
const validate = new Ajv({ allErrors: true, strict: true }).compile<ExpenseCompleteInput>(expenseCompleteInputSchema);
const mapping = expenseCompleteFieldMappings;
const fieldById = new Map(Object.values(mapping).map(field => [field.fieldId, field]));
const categoryKeys = { transportation: 'transportationAmount', lodging: 'lodgingAmount', localTransport: 'localTransportAmount', other: 'otherAmount' } as const;
function invalid(): never { throw new CliError('OA_EXPENSE_COMPLETE_INPUT_INVALID', 'Provide explicit, consistent complete expense facts, payments, policy basis and invoice allocations.', { exitCode: 2 }); }
function mismatch(): never { throw new CliError('OA_EXPENSE_COMPLETE_READBACK_MISMATCH', 'The complete expense target does not match every planned business value.', { exitCode: 6 }); }
function metadataInvalid(): never { throw new CliError('OA_EXPENSE_COMPLETE_METADATA_INVALID', 'The live field metadata does not match the complete expense contract.', { exitCode: 6 }); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function calendar(value: string): boolean {
  if (!/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function exactText(value: string): boolean { return value.length <= 100 && Buffer.from(value).toString('utf8') === value; }
function subsidyNote(day: ExpenseCompleteDay): string { return `${day.note}；补贴依据：${day.subsidy.policyBasis}`; }
const cents = (value: string): bigint => BigInt(value.replace('.', ''));
const money = (value: bigint): string => `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
function nextDay(value: string): string { const day = new Date(value + 'T00:00:00.000Z'); day.setUTCDate(day.getUTCDate() + 1); return day.toISOString().slice(0, 10); }
function city(value: CompleteCity): boolean {
  return exactText(value.content) && value.content.split('/').length === 3 && value.content.split('/').every(part => part.trim().length > 0);
}

/** No defaults, rounding, amount inference, history recall or local-model interpretation occur here. */
export function validateExpenseCompleteInput(value: unknown): ExpenseCompleteInput {
  if (!validate(value) || !id(value.targetRequestId) || !id(value.travelerId) || !id(value.departmentId) || !id(value.subcompanyId) ||
    !calendar(value.applicationDate) || !exactText(value.reason) || !exactText(value.destination)) invalid();
  const paymentAccounts = new Set<string>();
  for (const payment of value.payments) {
    if (![payment.payee, payment.bank, payment.account].every(exactText) || cents(payment.amount) <= 0n) invalid();
    const key = hashWriteInput([payment.payee, payment.bank, payment.account]); if (paymentAccounts.has(key)) invalid(); paymentAccounts.add(key);
  }
  const expectedAllocations = new Map<string, bigint>();
  let total = 0n;
  for (let index = 0; index < value.days.length; index++) {
    const day = value.days[index]!;
    if (!calendar(day.date) || (index && day.date !== nextDay(value.days[index - 1]!.date)) ||
      day.departureTime.slice(0, 10) !== day.date || day.arrivalTime.slice(0, 10) !== day.date ||
      Number(day.departureTime.slice(-2)) > 23 || Number(day.arrivalTime.slice(-2)) > 23 || day.departureTime > day.arrivalTime ||
      !city(day.origin) || !city(day.destination) || !exactText(day.transport) || !exactText(day.subsidy.policyBasis) ||
      (!exactText(day.note) || !exactText(subsidyNote(day)) || day.note === expensePendingFacts.join('；') || day.note.includes(expensePendingFacts.at(-1)!))) invalid();
    if (cents(day.transportationAmount) > 0n && day.documentCount === 0) invalid();
    for (const category of categories) expectedAllocations.set(`${day.date}:${category}`, cents(day[categoryKeys[category]]));
    total += categories.reduce((sum, category) => sum + cents(day[categoryKeys[category]]), 0n) + cents(day.subsidy.amount);
  }
  const seenIds = new Set<string>(), seenNumbers = new Set<string>(), allocationTotals = new Map<string, bigint>();
  for (const invoice of value.invoices) {
    if (!id(invoice.infoId) || !/[1-9]/u.test(invoice.number) || !calendar(invoice.date) || !exactText(invoice.buyer) || !exactText(invoice.description) ||
      seenIds.has(invoice.infoId) || seenNumbers.has(invoice.number) || value.attachmentIds.includes(invoice.infoId) ||
      cents(invoice.claimedAmount) <= 0n || cents(invoice.claimedAmount) > cents(invoice.totalAmount)) invalid();
    seenIds.add(invoice.infoId); seenNumbers.add(invoice.number);
    let allocated = 0n; const seenRows = new Set<string>();
    for (const allocation of invoice.allocations) {
      const key = `${allocation.date}:${allocation.category}`;
      if (!expectedAllocations.has(key) || cents(allocation.amount) <= 0n || seenRows.has(key)) invalid();
      seenRows.add(key); allocated += cents(allocation.amount); allocationTotals.set(key, (allocationTotals.get(key) ?? 0n) + cents(allocation.amount));
    }
    if (allocated !== cents(invoice.claimedAmount)) invalid();
  }
  const decisions = new Set<string>();
  if (value.materialDecisions.length !== value.attachmentIds.length) invalid();
  for (const decision of value.materialDecisions) {
    if (!value.attachmentIds.includes(decision.attachmentId) || decisions.has(decision.attachmentId)) invalid();
    decisions.add(decision.attachmentId);
    if (decision.kind === 'invoice' && decision.decision === 'include') {
      if (!seenIds.has(decision.infoId)) invalid();
    } else if (decision.kind === 'invoice' && decision.decision === 'exclude' && !exactText(decision.reason)) invalid();
  }
  // Dedicated invoice entities need not also be duplicated as ordinary attachments.
  // Any explicitly declared legacy attachment-to-invoice association is still checked above.
  for (const [key, expected] of expectedAllocations) if ((allocationTotals.get(key) ?? 0n) !== expected) invalid();
  if (value.payments.reduce((sum, payment) => sum + cents(payment.amount), 0n) !== total || total <= 0n || total >= 1_000_000_000_000_00n) invalid();
  // The fixed read/write projection is bounded to 1000 field rows, including all independent subforms.
  const count = 7 + (value.attachmentIds.length ? 1 : 0) + value.payments.length * 4 + value.days.length * 16 + value.invoices.length * 5;
  if (count > 1000) invalid();
  return structuredClone(value);
}
export function calculateExpenseCompleteTotals(raw: unknown): ExpenseCompleteTotals {
  const value = validateExpenseCompleteInput(raw);
  const days = value.days.map(day => ({ date: day.date, totalAmount: money(categories.reduce((sum, c) => sum + cents(day[categoryKeys[c]]), cents(day.subsidy.amount))) }));
  return { totalAmount: money(days.reduce((sum, day) => sum + cents(day.totalAmount), 0n)),
    paymentAmount: money(value.payments.reduce((sum, payment) => sum + cents(payment.amount), 0n)),
    includedInvoiceAmount: money(value.invoices.reduce((sum, invoice) => sum + cents(invoice.claimedAmount), 0n)),
    subsidyAmount: money(value.days.reduce((sum, day) => sum + cents(day.subsidy.amount), 0n)), days };
}

/** Only selected OA identities enter the renderer; the executor validates ownership/options live. */
export function buildExpenseCompleteForm(raw: unknown, context: { operatorId: string }): ExpenseCompleteForm {
  const value = validateExpenseCompleteInput(raw), totals = calculateExpenseCompleteTotals(value);
  if (!object(context) || Object.keys(context).length !== 1 || !id(context.operatorId)) invalid();
  const dataDetails: ExpenseCompleteField[] = [];
  const content = (key: keyof typeof mapping, text: string, dataIndex?: number) => dataDetails.push({ fieldId: mapping[key].fieldId, ...(dataIndex === undefined ? {} : { dataIndex }), content: text });
  const options = (key: keyof typeof mapping, dataOptions: NonNullable<ExpenseCompleteField['dataOptions']>, dataIndex?: number) => dataDetails.push({ fieldId: mapping[key].fieldId, ...(dataIndex === undefined ? {} : { dataIndex }), dataOptions });
  options('applicant', [{ optionId: context.operatorId, type: 'user' }]);
  options('department', [{ optionId: value.departmentId, type: 'department' }]);
  options('subcompany', [{ optionId: value.subcompanyId, type: 'subcompany' }]);
  content('applicationDate', value.applicationDate); content('reason', value.reason);
  content('totalAmount', totals.totalAmount); content('destination', value.destination);
  if (value.attachmentIds.length) options('attachments', value.attachmentIds.map(optionId => ({ optionId })));
  value.payments.forEach((payment, i) => {
    content('payee', payment.payee, i + 1); content('bank', payment.bank, i + 1);
    content('account', payment.account, i + 1); content('paymentAmount', payment.amount, i + 1);
  });
  value.days.forEach((day, i) => {
    const index = i + 1;
    options('traveler', [{ optionId: value.travelerId, type: 'user' }], index);
    content('departureTime', day.departureTime, index); options('origin', [{ ...day.origin }], index);
    content('arrivalTime', day.arrivalTime, index); options('arrivalPlace', [{ ...day.destination }], index);
    content('transport', day.transport, index); content('documentCount', String(day.documentCount), index);
    content('transportationAmount', day.transportationAmount, index); content('dayCount', '1', index);
    content('dailySubsidy', day.subsidy.amount, index); content('subsidyAmount', day.subsidy.amount, index);
    content('lodgingAmount', day.lodgingAmount, index); content('localTransportAmount', day.localTransportAmount, index);
    content('otherAmount', day.otherAmount, index); content('rowTotal', totals.days[i]!.totalAmount, index);
    content('note', subsidyNote(day), index);
  });
  value.invoices.forEach((invoice, i) => {
    options('invoice', [{ optionId: invoice.infoId }], i + 1); content('invoiceDate', invoice.date, i + 1);
    content('invoiceAmount', invoice.claimedAmount, i + 1); content('buyer', invoice.buyer, i + 1); content('description', invoice.description, i + 1);
  });
  if (dataDetails.length > 1000) invalid();
  return { formId: expenseFormId, module: 'workflow', dataDetails };
}

/** Structural metadata gate; callers may provide the rendered target to check additional required fields. */
export function validateExpenseCompleteMetadata(value: FormFieldsResult, form?: ExpenseCompleteForm): string {
  if (!object(value) || value.formId !== expenseFormId || !Array.isArray(value.fields) || value.fields.length < fieldById.size || value.fields.length > 1000) metadataInvalid();
  const fields = value.fields.map(field => {
    if (!object(field) || !id(field.fieldId) || typeof field.required !== 'boolean' || field.deleted !== false ||
      (field.subFormId !== null && field.subFormId !== '-1' && !id(field.subFormId)) ||
      (field.dataKey !== null && typeof field.dataKey !== 'string') || (field.componentKey !== null && typeof field.componentKey !== 'string')) metadataInvalid();
    return { fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, subFormId: field.subFormId, required: field.required, deleted: false };
  });
  const byId = new Map(fields.map(field => [field.fieldId, field])); if (byId.size !== fields.length) metadataInvalid();
  for (const expected of Object.values(mapping)) {
    const found = byId.get(expected.fieldId);
    if (!found || found.dataKey !== expected.dataKey || found.componentKey !== expected.componentKey || found.subFormId !== expected.subFormId) metadataInvalid();
  }
  const written = new Set(form?.dataDetails.map(field => field.fieldId) ?? []);
  for (const field of fields) if (field.required && !written.has(field.fieldId)) metadataInvalid();
  fields.sort((a, b) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0);
  return hashWriteInput({ contract: 'travel-expense-complete-metadata-v1', formId: expenseFormId, fields });
}
function rowKey(field: { fieldId: string; dataIndex?: number | null }): string { return `${field.fieldId}:${field.dataIndex ?? 'main'}`; }
function scalarText(value: unknown): string | null {
  return typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}
function amountEquivalent(actual: unknown, expected: string): boolean {
  const text = scalarText(actual);
  if (text === null || text.length > 128 || /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.exec(text)?.[0] !== text) return false;
  const [whole, fraction = ''] = text.split('.');
  if (/[1-9]/u.test(fraction.slice(2))) return false;
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2)) === cents(expected);
}
function contentEquivalent(actual: unknown, expected: string, component: string, key: string): boolean {
  if (component === 'Money') return amountEquivalent(actual, expected);
  if (component === 'NumberComponent') {
    const text = scalarText(actual);
    return text !== null && /^(?:0|[1-9][0-9]*)(?:\.0+)?$/u.exec(text)?.[0] === text && BigInt(text.split('.')[0]!) === BigInt(expected);
  }
  if (component === 'DateComponent') {
    if (key === mapping.departureTime.fieldId || key === mapping.arrivalTime.fieldId) return actual === expected || actual === expected + ':00' || actual === expected + ':00:00';
    return actual === expected || actual === expected + ' 00:00:00' || actual === expected + 'T00:00:00';
  }
  return actual === expected;
}

/** Compare all desired values and reject unplanned active rows in their controlled field IDs.
 * Unmodified/unknown row preservation is independently bound by the executor's full snapshot hash.
 */
export function verifyExpenseCompleteRows(rows: readonly ExpenseSnapshotRow[], desired: ExpenseCompleteForm): void {
  if (!Array.isArray(rows) || rows.length > 1000 || !object(desired) || desired.formId !== expenseFormId || desired.module !== 'workflow' || !Array.isArray(desired.dataDetails)) mismatch();
  const actual = new Map<string, ExpenseSnapshotRow>();
  for (const row of rows) { const key = rowKey(row); if (actual.has(key)) mismatch(); actual.set(key, row); }
  const expectedKeys = new Set<string>(), controlledFields = new Set(expenseCompleteControlledFieldIds);
  for (const field of desired.dataDetails) {
    const key = rowKey(field), definition = fieldById.get(field.fieldId);
    if (!definition || expectedKeys.has(key)) mismatch(); expectedKeys.add(key);
    const found = actual.get(key);
    if (!found || found.subFormId !== definition.subFormId) mismatch();
    if (field.content !== undefined) {
      if (field.dataOptions !== undefined || found.dataOptions.length || !contentEquivalent(found.content, field.content, definition.componentKey, field.fieldId)) mismatch();
    } else if (field.dataOptions !== undefined) {
      if (found.content !== null && found.content !== '') mismatch();
      if (found.dataOptions.length !== field.dataOptions.length) mismatch();
      field.dataOptions.forEach((option, i) => {
        const matched = found.dataOptions[i];
        if (!object(matched) || matched.optionId !== option.optionId || (option.content !== undefined && matched.content !== option.content) ||
          (option.type !== undefined && matched.type !== undefined && matched.type !== option.type)) mismatch();
      });
    } else mismatch();
  }
  for (const [key, row] of actual) if (controlledFields.has(row.fieldId) && !expectedKeys.has(key) &&
    (row.dataOptions.length || (row.content !== null && row.content !== ''))) mismatch();
}
