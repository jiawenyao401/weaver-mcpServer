import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import type { OaApplicantOrganization } from '../../providers/oa/organization.js';
import { validateHomeCityOption } from '../../providers/oa/home-city.js';
import { homeExpenseFieldMappings as fields, homeExpenseFormId, homeExpenseInputSchema, homeDateMatches, pendingMarker, tripLabels, type HomeExpenseTrip } from './home-expense-form.js';
import type { ExpenseSnapshotRow, ExpenseTargetSnapshot } from './expense-amend-form.js';
import { paymentAllocationIndexes, paymentAllocationsSchema, paymentAllocationTotal, validExplicitPayment,
  validPaymentAllocations, type ExpensePaymentAccount, type ExpensePaymentAllocation } from './payment-allocation.js';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
const index = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const money = { type: 'string', pattern: '^(0|[1-9][0-9]{0,11})\\.[0-9]{2}(?![\\s\\S])' };
const text = homeExpenseInputSchema.properties.reason;
const tripProps = homeExpenseInputSchema.properties.trips.items.properties;
const financeAmounts = { transportAmount: fields.transportationAmount, lodgingAmount: fields.lodgingAmount, otherAmount: fields.otherAmount };
const knownFields = new Map<string, Field>(Object.values(fields).map(f => [f.fieldId, f]));
type FinanceName = keyof typeof financeAmounts;
type FinanceRow = Partial<Record<FinanceName, string>> & { dataIndex: number; total: string; authorizedUnreceiptedAmount?: string;
  invoiceClaims: { infoId: string; amount: string }[] };
type FareInvoice = { infoId: string; amount?: string };
type FareRow = { dataIndex: number; ticket: FareInvoice; associatedFees?: FareInvoice[] };
type Finance = { policyConfirmed: true; rows: FinanceRow[]; total: string } | { basis: 'eligible-rail' | 'eligible-flight'; rows: FareRow[] };
const fareInvoice = { type: 'object', additionalProperties: false, required: ['infoId'], properties: { infoId: id, amount: money } };
export interface HomeFillInput {
  targetRequestId: string; expectedRevision: string; fillApplicantOrganization?: true; reason?: string; applicationDate?: string;
  rows?: (HomeExpenseTrip & { dataIndex: number })[];
  finance?: Finance;
  payment?: ExpensePaymentAccount; payments?: ExpensePaymentAllocation[]; sourceRequestId?: string; paymentFromHistory?: true;
}
export const homeFillInputSchema = {
  type: 'object', additionalProperties: false, minProperties: 3, required: ['targetRequestId', 'expectedRevision'],
  properties: {
    targetRequestId: id, expectedRevision: { type: 'string', pattern: '^[a-f0-9]{64}(?![\\s\\S])' },
    fillApplicantOrganization: { const: true }, applicationDate: homeExpenseInputSchema.properties.applicationDate, reason: text,
    rows: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false, minProperties: 2,
      required: ['dataIndex'], properties: { dataIndex: index, ...tripProps } } },
    finance: { oneOf: [{ type: 'object', additionalProperties: false, required: ['policyConfirmed', 'rows', 'total'],
      description: 'Use only confirmed eligible charges, classifications and totals. Assign each linked invoice to one trip. Keep unknown costs pending.',
      properties: { policyConfirmed: { const: true }, total: money, rows: { type: 'array', minItems: 1, maxItems: 100,
        items: { type: 'object', additionalProperties: false, required: ['dataIndex', 'total', 'invoiceClaims'],
          properties: { dataIndex: index, transportAmount: money, lodgingAmount: money, otherAmount: money,
            total: money, authorizedUnreceiptedAmount: money, invoiceClaims: { type: 'array', maxItems: 100, items: {
              type: 'object', additionalProperties: false, required: ['infoId', 'amount'], properties: { infoId: id, amount: money },
            } } } } } } }, { type: 'object', additionalProperties: false, required: ['basis', 'rows'],
      description: 'Use eligible-rail or eligible-flight only after verifying the passenger, journey and applicable fare/cabin class or approved exception. Assign one fare and any reliably associated eligible fees per trip.',
      properties: { basis: { enum: ['eligible-rail', 'eligible-flight'] }, rows: { type: 'array', minItems: 1, maxItems: 100, items: {
        type: 'object', additionalProperties: false, required: ['dataIndex','ticket'], properties: {
          dataIndex: index, ticket: fareInvoice, associatedFees: { type: 'array', maxItems: 99, items: fareInvoice },
        },
      } } } }] },
    payment: { type: 'object', additionalProperties: false, required: ['payee', 'bank', 'account'],
      properties: { payee: text, bank: text, account: text } },
    payments: { ...paymentAllocationsSchema,
      description: 'Confirmed recipient accounts and allocated amounts. Their sum must match the verified reimbursement total.' },
    paymentFromHistory: { const: true, description: 'Authorize bounded lookup of a unique complete account on the same reimbursee’s archived home reimbursements.' },
    sourceRequestId: { ...id, description: 'An authorized archived home reimbursement of the same reimbursee with one verified payment account.' },
  },
  not: { properties: { payment: {}, sourceRequestId: {} }, required: ['payment', 'sourceRequestId'] },
  if: { properties: { payments: {} }, required: ['payments'] },
  then: { properties: { payment: false, sourceRequestId: false, paymentFromHistory: false } },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<HomeFillInput>(homeFillInputSchema);
type Field = typeof fields[keyof typeof fields];
type Option = { optionId: string; content?: string; type?: string };
type Cell = { fieldId: string; dataIndex?: number; content?: string; dataOptions?: Option[] };
function invalid(): never { throw new CliError('OA_HOME_FILL_INPUT_INVALID', 'Provide confirmed home draft changes, unique existing rows and exact financial allocations.', { exitCode: 2 }); }
function conflict(): never { throw new CliError('OA_HOME_FILL_TARGET_CONFLICT', 'The home draft rows, traveler, linked invoices or existing amounts conflict with the requested update.', { exitCode: 6 }); }
function mismatch(): never { throw new CliError('OA_HOME_FILL_READBACK_MISMATCH', 'The home draft fields did not match the confirmed update.', { exitCode: 6 }); }
function cents(value: string): bigint { return BigInt(value.replace('.', '')); }
function readCents(value: unknown): bigint | null {
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof s !== 'string' || s.length > 64) return null;
  if (/^-?0(?:\.0+)?(?:[eE][+-]?[0-9]+)?$/u.test(s)) return 0n;
  if (!/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2}0*)?$/u.test(s)) return null;
  const [whole, fraction = ''] = s.split('.');
  return BigInt(whole!) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0'));
}
function validHour(value: string): boolean {
  const date = value.slice(0, 10), d = new Date(date + 'T00:00:00Z');
  return /^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3])$/u.test(value) && !date.startsWith('0000') &&
    Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === date;
}
function recordedHour(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'string') conflict();
  const hour = value.replace(/:00(?::00)?$/u, '');
  if (!validHour(hour)) conflict();
  return hour;
}
function uniqueRows(rows: { dataIndex: number }[]): boolean { return new Set(rows.map(r => r.dataIndex)).size === rows.length; }
export function parseHomeFill(raw: unknown): HomeFillInput {
  try { hashWriteInput(raw); } catch { return invalid(); }
  if (!validate(raw) || raw.sourceRequestId === raw.targetRequestId || raw.paymentFromHistory && (raw.sourceRequestId || raw.payment) ||
      raw.payment && !validExplicitPayment(raw.payment) || raw.payments && !validPaymentAllocations(raw.payments)) invalid();
  if (raw.applicationDate && !validHour(raw.applicationDate + ' 00')) invalid();
  if (raw.rows && !uniqueRows(raw.rows)) invalid();
  for (const r of raw.rows ?? []) {
    for (const name of ['origin', 'destination', 'residence'] as const) if (r[name]) validateHomeCityOption(r[name]);
    if (r.departureTime && !validHour(r.departureTime) || r.arrivalTime && !validHour(r.arrivalTime) ||
        r.departureTime && r.arrivalTime && r.departureTime > r.arrivalTime) invalid();
  }
  if (raw.finance && 'basis' in raw.finance) {
    const ids = raw.finance.rows.flatMap(r => [r.ticket, ...(r.associatedFees ?? [])]).map(t => t.infoId);
    if (!uniqueRows(raw.finance.rows) || new Set(ids).size !== ids.length) invalid();
  } else if (raw.finance) {
    const { rows, total } = raw.finance;
    const grandTotal = cents(total);
    if (!uniqueRows(rows) || rows.reduce((sum, r) => sum + cents(r.total), 0n) !== grandTotal ||
        raw.payments && paymentAllocationTotal(raw.payments) !== grandTotal) invalid();
    const seen = new Set<string>();
    for (const r of rows) {
      if (!Object.keys(financeAmounts).some(k => r[k as FinanceName] !== undefined) ||
          r.invoiceClaims.length === 0 && r.authorizedUnreceiptedAmount === undefined) invalid();
      let sum = cents(r.authorizedUnreceiptedAmount ?? '0.00');
      for (const claim of r.invoiceClaims) {
        if (seen.has(claim.infoId)) invalid();
        seen.add(claim.infoId);
        sum += cents(claim.amount);
      }
      if (sum !== cents(r.total)) invalid();
      // The legacy formula covers travel and other costs. A nonzero lodging component requires
      // an explicitly confirmed total because the current form's lodging formula is a tenant rule.
      const nonLodging = cents(r.transportAmount ?? '0.00') + cents(r.otherAmount ?? '0.00');
      if (cents(r.total) !== nonLodging && cents(r.total) !== nonLodging + cents(r.lodgingAmount ?? '0.00')) invalid();
    }
  }
  return structuredClone(raw);
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function selected(row?: ExpenseSnapshotRow): string | undefined {
  const o = row?.dataOptions[0];
  return row?.dataOptions.length === 1 && object(o) && typeof o.optionId === 'string' ? o.optionId : undefined;
}
function hasBusinessValue(row: ExpenseSnapshotRow): boolean {
  if (row.dataOptions.length) return true;
  if (row.content == null || typeof row.content === 'string' && !row.content.trim()) return false;
  const component = knownFields.get(row.fieldId)?.componentKey;
  return (component !== 'Money' && component !== 'NumberComponent') || readCents(row.content) !== 0n;
}
export function homeReimbursee(snapshot: ExpenseTargetSnapshot): string {
  const travelers = snapshot.rows.filter(row => row.fieldId === fields.reimbursee.fieldId && hasBusinessValue(row));
  const ids = new Set(travelers.map(row => selected(row)));
  const only = selected(travelers[0]);
  if (!only || !/^[1-9]\d{0,127}$/u.test(only) || ids.size !== 1 || travelers.some(row => row.subFormId !== fields.reimbursee.subFormId || !row.dataIndex)) conflict();
  return only;
}
type Facts = { organization?: OaApplicantOrganization; payment?: ExpensePaymentAccount };
function amountString(c: bigint): string { return (c / 100n).toString() + '.' + String(c % 100n).padStart(2, '0'); }

function fareFinance(rows: FareRow[], invoices: ReadonlyMap<string, number>, at: (f: Field, idx: number) => ExpenseSnapshotRow | undefined) {
  let grandTotal = 0n;
  const charges = rows.map(r => {
    function claim(ticket: FareInvoice) {
      const idx = invoices.get(ticket.infoId);
      if (idx === undefined) conflict();
      const face = readCents(at(fields.invoiceAmount, idx)?.content);
      const current = at(fields.claimedInvoiceAmount, idx)?.content;
      if (ticket.amount === undefined && readCents(current) === 0n) throw new CliError('OA_HOME_FILL_CLAIM_AMOUNT_REQUIRED',
        'The invoice claim is zero in OA and may be a form default. Provide the confirmed amount explicitly for this fare or fee.',
        { exitCode: 6, hint: 'Use a confirmed zero, the full eligible fare, or the confirmed reduced amount.' });
      const value = ticket.amount === undefined
        ? current == null || current === '' ? face : readCents(current)
        : cents(ticket.amount);
      if (face === null || face <= 0n || value === null || value > face) conflict();
      return { infoId: ticket.infoId, amount: amountString(value) };
    }
    const ticket = claim(r.ticket), fees = (r.associatedFees ?? []).map(claim);
    const extra = fees.reduce((sum, fee) => sum + cents(fee.amount), 0n);
    const total = cents(ticket.amount) + extra;
    grandTotal += total;
    return { dataIndex: r.dataIndex, transportAmount: ticket.amount, ...(fees.length ? { otherAmount: amountString(extra) } : {}),
      invoiceClaims: [ticket, ...fees], total: amountString(total) };
  });
  return { rows: charges, total: amountString(grandTotal) };
}

function cellKey(id: string, index: number | null): string { return id + ':' + (index ?? 'main'); }

/** Apply confirmed business changes to existing trip rows, keeping the snapshot of every unrelated cell intact. */
export function inspectHomeFill(snapshot: ExpenseTargetSnapshot, input: HomeFillInput, facts: Facts, after: boolean) {
  if (snapshot.formId !== homeExpenseFormId) conflict();
  const cells = new Map(snapshot.rows.map(r => [cellKey(r.fieldId, r.dataIndex), r]));
  const at = (field: Field, index: number | null) => cells.get(cellKey(field.fieldId, index));
  if (snapshot.rows.some(r => knownFields.has(r.fieldId) && knownFields.get(r.fieldId)!.subFormId !== r.subFormId) ||
      selected(at(fields.applicant, null)) !== snapshot.operatorId) conflict();
  homeReimbursee(snapshot);
  const controlled = new Map<string, string | Option>();
  const dataDetails: Cell[] = [];
  function put(field: Field, index: number | null, value: string | Option) {
    const key = cellKey(field.fieldId, index), row = cells.get(key);
    controlled.set(key, value);
    const cell = { fieldId: field.fieldId, ...(index === null ? {} : { dataIndex: index }) };
    if (typeof value === 'string') {
      if (row?.dataOptions.length) conflict();
      if (row && (row.content === value ||
          field.componentKey === 'DateComponent' && homeDateMatches(field.fieldId, row.content, value) || ['Money', 'NumberComponent'].includes(field.componentKey) &&
          readCents(row.content) !== null && readCents(row.content) === readCents(value))) return;
      if (after) mismatch();
      dataDetails.push({ ...cell, content: value });
    } else {
      const opt = row?.dataOptions[0];
      if (row && (row.content === null || row.content === '') && selected(row) === value.optionId && object(opt) &&
          (value.content === undefined || value.content === opt.content) && (value.type === undefined || opt.type == null || opt.type === value.type)) return;
      if (after) mismatch();
      dataDetails.push({ ...cell, dataOptions: [value] });
    }
  }
  if (facts.organization) {
    put(fields.department, null, { optionId: facts.organization.departmentId, type: 'department' });
    put(fields.subcompany, null, { optionId: facts.organization.subcompanyId, type: 'subcompany' });
  }
  if (input.reason) put(fields.reason, null, input.reason);
  if (input.applicationDate) put(fields.applicationDate, null, input.applicationDate);
  const tripIndexes = new Set(snapshot.rows.filter(r => r.fieldId === fields.reimbursee.fieldId && selected(r)).map(r => r.dataIndex!));
  if (snapshot.rows.some(r => r.subFormId === fields.reimbursee.subFormId && !tripIndexes.has(r.dataIndex!) &&
      hasBusinessValue(r))) conflict();
  for (const trip of input.rows ?? []) {
    if (!tripIndexes.has(trip.dataIndex)) conflict();
    if (trip.arrivalTime || trip.departureTime) {
      const dep = trip.departureTime ?? recordedHour(at(fields.departureTime, trip.dataIndex)?.content);
      const arr = trip.arrivalTime ?? recordedHour(at(fields.arrivalTime, trip.dataIndex)?.content);
      if (dep && arr && dep > arr) conflict();
    }
    for (const name of Object.keys(tripProps) as (keyof HomeExpenseTrip)[]) {
      const value = trip[name];
      if (value !== undefined) put(name === 'note' ? fields.pending : fields[name], trip.dataIndex, typeof value === 'number' ? String(value) : value);
    }
  }
  const paymentRows = new Set(snapshot.rows.filter(r => r.subFormId === fields.payee.subFormId).map(r => r.dataIndex));
  const paymentIndex = paymentRows.values().next().value ?? 1;
  if ((input.finance || facts.payment || input.payments) && paymentRows.has(null) || facts.payment && paymentRows.size > 1) conflict();
  let financeTotal: bigint | undefined;
  if (input.finance) {
    if (tripIndexes.size !== input.finance.rows.length) conflict();
    const invoiceRows = new Map<string, number>();
    for (const r of snapshot.rows.filter(r => r.fieldId === fields.invoice.fieldId && hasBusinessValue(r))) {
      const infoId = selected(r);
      if (!infoId || invoiceRows.has(infoId) || !r.dataIndex) conflict();
      invoiceRows.set(infoId, r.dataIndex);
    }
    const invoiceIndexes = new Set(invoiceRows.values());
    if (snapshot.rows.some(r => r.subFormId === fields.invoice.subFormId && !invoiceIndexes.has(r.dataIndex!) && hasBusinessValue(r))) conflict();
    const fareBasis = 'basis' in input.finance ? input.finance.basis : undefined;
    const { rows, total } = 'basis' in input.finance ? fareFinance(input.finance.rows, invoiceRows, at) : input.finance;
    if (!new RegExp(money.pattern, 'u').test(total)) conflict();
    for (const r of rows as FinanceRow[]) {
      if (!tripIndexes.has(r.dataIndex)) conflict();
      if (fareBasis) {
        const trip = input.rows?.find(v => v.dataIndex === r.dataIndex);
        const current = at(fields.transport, r.dataIndex)?.content;
        const transport = trip?.transport ?? (current == null || current === '' ? fareBasis === 'eligible-rail' ? '铁路' : '飞机' : current);
        // OA stores the verified mode, train number and seat together in one free-text field.
        const validTransport = fareBasis === 'eligible-rail' ? /^(?:铁路|火车|高铁|动车)(?:\s*[GDCZTKYS]?\d{1,5}次?(?:\s*(?:硬座|硬卧|软座|软卧|二等座|一等座|商务座|无座))?)?\s*(?:[（(][^()（）]+[)）])?$/iu
          : /^(?:航空|飞机|民航|航班)(?:[（(][^()（）]+[)）])?$/u;
        if (typeof transport !== 'string' || !validTransport.test(transport)) throw new CliError('OA_HOME_FILL_TARGET_CONFLICT',
          `行程第 ${r.dataIndex} 行的交通工具与所选票价核算方式不匹配。`, { exitCode: 6,
            hint: '请核对本行的实际交通工具与票据归属，未核实的金额保留待补。' });
        if (trip?.transport === undefined) put(fields.transport, r.dataIndex, transport);
        const explicitCount = input.rows?.find(v => v.dataIndex === r.dataIndex)?.documentCount;
        if (explicitCount !== undefined && explicitCount !== r.invoiceClaims.length) conflict();
        if (explicitCount === undefined) put(fields.documentCount, r.dataIndex, String(r.invoiceClaims.length));
      }
      for (const name of Object.keys(financeAmounts) as FinanceName[]) {
        const amount = r[name], current = at(financeAmounts[name], r.dataIndex)?.content;
        if (amount !== undefined) put(financeAmounts[name], r.dataIndex, amount);
        else if (current != null && current !== '' && readCents(current) !== 0n) conflict();
      }
      for (const claim of r.invoiceClaims) {
        const index = invoiceRows.get(claim.infoId);
        if (index === undefined) conflict();
        invoiceRows.delete(claim.infoId);
        const face = readCents(at(fields.invoiceAmount, index)?.content);
        if (face === null || cents(claim.amount) > face) conflict();
        put(fields.claimedInvoiceAmount, index, claim.amount);
      }
      put(fields.rowTotal, r.dataIndex, r.total);
    }
    if (invoiceRows.size) conflict();
    put(fields.totalAmount, null, total);
    financeTotal = cents(total);
    if (facts.payment) put(fields.paymentAmount, paymentIndex, total);
    else if (!input.payments) {
      let existingPaid = 0n;
      for (const index of paymentRows) {
        const row = at(fields.paymentAmount, index), paid = row?.content;
        if (row?.dataOptions.length) conflict();
        if (paid == null || paid === '') continue;
        const value = readCents(paid);
        if (value === null) conflict();
        existingPaid += value;
      }
      if (existingPaid > 0n && existingPaid !== financeTotal) conflict();
    }
  }
  function recordedTotal() {
    const total = readCents(at(fields.totalAmount, null)?.content);
    const totals = Array.from(tripIndexes, idx => readCents(at(fields.rowTotal, idx)?.content));
    return total !== null && total > 0n && totals.every(v => v !== null) &&
      totals.reduce<bigint>((sum, value) => sum + value!, 0n) === total ? total : null;
  }
  function putPaymentAccount(index: number, payment: ExpensePaymentAccount) {
    for (const name of ['payee', 'bank', 'account'] as const) {
      const current = at(fields[name], index)?.content;
      if (current != null && current !== '' && current !== payment[name]) conflict();
      put(fields[name], index, payment[name]);
    }
  }
  function putPaymentAmount(index: number, amount: string) {
    const paid = at(fields.paymentAmount, index)?.content;
    if (paid != null && paid !== '' && readCents(paid) !== 0n && readCents(paid) !== cents(amount)) conflict();
    put(fields.paymentAmount, index, amount);
  }
  if (input.payments) {
    const indexes = paymentAllocationIndexes(paymentRows, input.payments.length);
    if (!indexes || paymentAllocationTotal(input.payments) !== (financeTotal ?? recordedTotal())) conflict();
    input.payments.forEach((payment, i) => {
      const index = indexes[i]!;
      putPaymentAccount(index, payment);
      putPaymentAmount(index, payment.amount);
    });
  } else if (facts.payment) {
    putPaymentAccount(paymentIndex, facts.payment);
    if (!input.finance) {
      const total = recordedTotal();
      if (total !== null) putPaymentAmount(paymentIndex, amountString(total));
      else {
        const paid = at(fields.paymentAmount, paymentIndex)?.content;
        if (paid != null && paid !== '' && readCents(paid) !== 0n) conflict();
      }
    }
  }
  // Only the generated status suffix belongs to the CLI. Preserve free text, including similar prose.
  const review = '草稿进度以本单回执为准';
  const labels = new Set<string>(Object.values(tripLabels));
  for (const idx of tripIndexes) {
    if (controlled.has(cellKey(fields.pending.fieldId, idx))) continue;
    const value = at(fields.pending, idx)?.content;
    if (typeof value !== 'string') continue;
    if (value === review || value.endsWith('；' + review)) { put(fields.pending, idx, value); continue; }
    if (value !== pendingMarker && !value.endsWith('；' + pendingMarker)) continue;
    const prefix = value.slice(0, -pendingMarker.length).replace(/；$/u, '');
    const parts = prefix ? prefix.split('；') : [];
    const last = parts.at(-1);
    if (last?.startsWith('待补：') && last.slice(3).split('、').every(label => labels.has(label))) parts.pop();
    put(fields.pending, idx, [...parts, review].join('；'));
  }
  if (snapshot.rows.length + dataDetails.filter(c => !cells.has(cellKey(c.fieldId, c.dataIndex ?? null))).length > 1000) conflict();
  const untouched = snapshot.rows.filter(r => !controlled.has(cellKey(r.fieldId, r.dataIndex)));
  const extras = snapshot.rows.filter(r => controlled.has(cellKey(r.fieldId, r.dataIndex)) && Object.keys(r.extra).length)
    .map(r => [r.fieldId, r.dataIndex, r.extra]);
  return { patch: { formId: homeExpenseFormId, module: 'workflow' as const, dataDetails },
    preserved: hashWriteInput({ requestId: snapshot.targetRequestId, formDataId: snapshot.formDataId, untouched, extras, desired: [...controlled.entries()] }) };
}

/** Report observed itinerary and money gaps. OA initializes blank money cells to zero. */
export function homeFillMissingFields(snapshot: ExpenseTargetSnapshot, input: HomeFillInput): string[] {
  const missing: string[] = [];
  const byKey = new Map(snapshot.rows.map(r => [cellKey(r.fieldId, r.dataIndex), r]));
  const amount = (field: Field, index: number | null) => readCents(byKey.get(cellKey(field.fieldId, index))?.content);
  const present = (field: Field, idx: number | null) => {
    const r = byKey.get(cellKey(field.fieldId, idx));
    return !!r && (r.dataOptions.length > 0 || r.content != null && r.content !== '');
  };
  for (const [field, label] of [[fields.subcompany, '申请单位'], [fields.department, '申请部门'],
    [fields.applicationDate, '申请日期'], [fields.reason, '报销事由']] as const) if (!present(field,null)) missing.push(label);
  const zeroInvoices = new Set<string>(), zeroTrips = new Set<number>();
  for (const r of input.finance?.rows ?? []) {
    const claims = 'ticket' in r ? [r.ticket, ...(r.associatedFees ?? [])] : r.invoiceClaims;
    for (const claim of claims) if (claim.amount === '0.00') zeroInvoices.add(claim.infoId);
    if ('total' in r ? r.total === '0.00' : claims.every(claim => claim.amount === '0.00')) zeroTrips.add(r.dataIndex);
  }
  const trips = snapshot.rows.filter(row => row.fieldId === fields.reimbursee.fieldId && selected(row));
  let rowSum = 0n, allRowsKnown = trips.length > 0;
  for (const r of trips) {
    const labels = Object.entries(tripLabels).filter(([name]) => !present(fields[name as keyof typeof tripLabels], r.dataIndex)).map(([,label]) => label);
    if (labels.length) missing.push('第 ' + r.dataIndex + ' 段行程待补' + labels.join('、'));
    const value = amount(fields.rowTotal, r.dataIndex);
    if (value === null || value === 0n && !zeroTrips.has(r.dataIndex!)) {
      allRowsKnown = false;
      missing.push('第 ' + r.dataIndex + ' 段行程合计');
    } else rowSum += value;
  }
  const invoices = snapshot.rows.filter(r => r.fieldId === fields.invoice.fieldId && selected(r));
  if (!invoices.length && (!input.finance || 'basis' in input.finance || input.finance.rows.some(r => r.authorizedUnreceiptedAmount === undefined))) {
    missing.push('发票专栏关联或已获准的无票费用依据');
  }
  if (invoices.some(r => {
    const claim = amount(fields.claimedInvoiceAmount, r.dataIndex), face = amount(fields.invoiceAmount, r.dataIndex);
    return claim === null || face === null || claim > face || claim === 0n && !zeroInvoices.has(selected(r)!);
  })) missing.push('发票实报金额');
  const total = amount(fields.totalAmount, null);
  const totalReconciles = allRowsKnown && total === rowSum;
  if (!totalReconciles) missing.push('报销总额');
  const accounts = snapshot.rows.filter(r => r.fieldId === fields.payee.fieldId && present(fields.payee,r.dataIndex));
  if (!accounts.length || accounts.some(r => !present(fields.bank,r.dataIndex) || !present(fields.account,r.dataIndex))) missing.push('收款账户');
  const payouts = accounts.map(r => amount(fields.paymentAmount, r.dataIndex));
  if (!totalReconciles || !payouts.length || payouts.some(v => v === null || v === 0n && total !== 0n) ||
      payouts.reduce<bigint>((sum, v) => sum + (v ?? 0n), 0n) !== total) missing.push('付款金额');
  return missing;
}
