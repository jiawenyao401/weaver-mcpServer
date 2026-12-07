import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import type { FormFieldsResult } from '../../providers/oa/form.js';
import type { OaApplicantOrganization } from '../../providers/oa/organization.js';
import { homeCityCatalogFingerprint, homeCityCatalogSha256, validateHomeCityOption } from '../../providers/oa/home-city.js';

import { homeExpenseTemplate } from '../../providers/oa/specialized-templates.js';

export const { formId: homeExpenseFormId, workflowId: homeExpenseWorkflowId } = homeExpenseTemplate;
export const pendingMarker = '金额、票据资格及收款信息待核实；不完整草稿，不得提交';
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } });
const dateSchema = { type: 'string', minLength: 10, maxLength: 10, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const timeSchema = { type: 'string', minLength: 13, maxLength: 13, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}$' };
const cityIdPattern = '^[1-9][0-9]{0,127},[1-9][0-9]{0,127},[1-9][0-9]{0,127}(?![\\s\\S])';
const citySchema = { type: 'object', additionalProperties: false, required: ['optionId', 'content'], properties: {
  optionId: { type: 'string', minLength: 5, maxLength: 386, pattern: cityIdPattern }, content: text(100),
} };
export const homeExpenseInputSchema = { type: 'object', additionalProperties: false,
  required: ['expenseType', 'mode', 'reimburseeName', 'applicationDate', 'reason', 'trips', 'materials'], properties: {
    expenseType: { const: 'home-travel' }, mode: { const: 'incomplete' }, reimburseeName: text(256), applicationDate: dateSchema,
    reason: text(100), trips: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true,
      items: { type: 'object', additionalProperties: false, properties: {
        origin: citySchema, destination: citySchema, residence: citySchema, departureTime: timeSchema, arrivalTime: timeSchema,
        transport: text(100), documentCount: { type: 'integer', minimum: 0, maximum: 1000 }, note: text(100),
      } } },
    materials: { type: 'array', maxItems: 10, uniqueItems: true,
      items: { type: 'object', additionalProperties: false, required: ['path', 'kind'], properties: {
        path: text(4096), kind: { enum: ['invoice', 'support'] },
      } } },
  } };

export interface HomeExpenseCity { optionId: string; content: string }
export interface HomeExpenseTrip {
  origin?: HomeExpenseCity; destination?: HomeExpenseCity; residence?: HomeExpenseCity; departureTime?: string; arrivalTime?: string;
  transport?: string; documentCount?: number; note?: string;
}
export interface HomeExpenseInput {
  expenseType: 'home-travel'; mode: 'incomplete'; reimburseeName: string; applicationDate: string; reason: string;
  trips: HomeExpenseTrip[]; materials: { path: string; kind: 'invoice' | 'support' }[];
}
export interface HomeExpenseField {
  fieldId: string; dataIndex?: number; content?: string; dataOptions?: { optionId: string; content?: string; type?: 'department' | 'subcompany' }[];
}
export interface HomeExpenseForm { formId: typeof homeExpenseFormId; module: 'workflow'; dataDetails: HomeExpenseField[] }

export const homeExpenseFieldMappings = Object.freeze({
  applicant: { fieldId: '1253331513746121564', dataKey: 'sqr', componentKey: 'Employee', subFormId: '-1' },
  subcompany: { fieldId: '1261546892588630022', dataKey: 'sqdw', componentKey: 'Subcompany', subFormId: '-1' },
  department: { fieldId: '1253331513746121565', dataKey: 'sqbm', componentKey: 'Department', subFormId: '-1' },
  applicationDate: { fieldId: '1253331513746121566', dataKey: 'sqrq', componentKey: 'DateComponent', subFormId: '-1' },
  reason: { fieldId: '1253331513746121567', dataKey: 'ccsy', componentKey: 'Text', subFormId: '-1' },
  totalAmount: { fieldId: '1253331513746121570', dataKey: 'bxze', componentKey: 'Money', subFormId: '-1' },
  attachments: { fieldId: '1253331513746121569', dataKey: 'fj', componentKey: 'FileComponent', subFormId: '-1' },
  reimbursee: { fieldId: '1253331513746121586', dataKey: 'ccr', componentKey: 'Employee', subFormId: '1253331513746121563' },
  departureTime: { fieldId: '1253331513746121571', dataKey: 'cfsj', componentKey: 'DateComponent', subFormId: '1253331513746121563' },
  origin: { fieldId: '1253331513746121572', dataKey: 'cfdd', componentKey: 'City', subFormId: '1253331513746121563' },
  arrivalTime: { fieldId: '1253331513746121574', dataKey: 'ddsj', componentKey: 'DateComponent', subFormId: '1253331513746121563' },
  residence: { fieldId: '1290510429809958913', dataKey: 'jzd', componentKey: 'City', subFormId: '1253331513746121563' },
  transport: { fieldId: '1253331513746121575', dataKey: 'jtgj', componentKey: 'Text', subFormId: '1253331513746121563' },
  documentCount: { fieldId: '1253331513746121578', dataKey: 'djzs', componentKey: 'NumberComponent', subFormId: '1253331513746121563' },
  transportationAmount: { fieldId: '1253331513746121579', dataKey: 'je', componentKey: 'Money', subFormId: '1253331513746121563' },
  otherAmount: { fieldId: '1253331513746121583', dataKey: 'qtje', componentKey: 'Money', subFormId: '1253331513746121563' },
  rowTotal: { fieldId: '1253331513746121584', dataKey: 'hj', componentKey: 'Money', subFormId: '1253331513746121563' },
  tripAttachments: { fieldId: '1273440683525996545', dataKey: 'fj', componentKey: 'FileComponent', subFormId: '1253331513746121563' },
  pending: { fieldId: '1253331513746121585', dataKey: 'tssm', componentKey: 'Text', subFormId: '1253331513746121563' },
  invoice: { fieldId: '1261538251147984899', dataKey: 'scfp', componentKey: 'EinvoiceComponent', subFormId: '1261538251147984898' },
  buyer: { fieldId: '1298216086608240642', dataKey: 'gmf', componentKey: 'Text', subFormId: '1261538251147984898' },
  invoiceDate: { fieldId: '1261538251147984900', dataKey: 'fprq', componentKey: 'DateComponent', subFormId: '1261538251147984898' },
  invoiceAmount: { fieldId: '1261538251147984901', dataKey: 'fpje', componentKey: 'Money', subFormId: '1261538251147984898' },
  claimedInvoiceAmount: { fieldId: '1271869477153382401', dataKey: 'sbje', componentKey: 'Money', subFormId: '1261538251147984898' },
  invoiceDescription: { fieldId: '1261538324246315034', dataKey: 'fysm', componentKey: 'Text', subFormId: '1261538251147984898' },
  payee: { fieldId: '1266387299376275466', dataKey: 'skr', componentKey: 'Text', subFormId: '1266387299376275465' },
  bank: { fieldId: '1266387299376275467', dataKey: 'khyx', componentKey: 'Text', subFormId: '1266387299376275465' },
  account: { fieldId: '1266387299376275468', dataKey: 'yxzh', componentKey: 'Text', subFormId: '1266387299376275465' },
  paymentAmount: { fieldId: '1266387299376275469', dataKey: 'fkje', componentKey: 'Money', subFormId: '1266387299376275465' },
  legacyBank: { fieldId: '1253332209522434053', dataKey: 'khyx', componentKey: 'Text', subFormId: '-1' },
  legacyAccount: { fieldId: '1253332209522434054', dataKey: 'yxzh', componentKey: 'Text', subFormId: '-1' },
  legacyPaymentSummary: { fieldId: '1253331513746121568', dataKey: 'skzhxx', componentKey: 'Text', subFormId: '-1' },
  expenseBearer: { fieldId: '1257760286414651393', dataKey: 'yscdzt', componentKey: 'Text', subFormId: '-1' },
  budget: { fieldId: '1257760286414651394', dataKey: 'yskm', componentKey: 'RelateBrowser', subFormId: '-1' },
  lodgingAmount: { fieldId: '1253331513746121582', dataKey: 'zsf', componentKey: 'Money', subFormId: '1253331513746121563' },
  attachmentCatalog: { fieldId: '1310208958164459525', dataKey: 'fjml', componentKey: 'Select', subFormId: '-1' },
  destination: { fieldId: '1253331513746121573', dataKey: 'dddd', componentKey: 'City', subFormId: '1253331513746121563' },
} as const);
for (const item of Object.values(homeExpenseFieldMappings)) Object.freeze(item);
const fields = homeExpenseFieldMappings;
const tripNames = ['origin', 'destination', 'residence', 'departureTime', 'arrivalTime', 'transport', 'documentCount'] as const;
export const tripLabels = { origin: '出发地点', destination: '到达地点', residence: '居住地', departureTime: '出发时间', arrivalTime: '到达时间', transport: '交通工具', documentCount: '单据张数' };

/** Each itinerary fact is collected once across the rows where it is still missing. */
export function homeExpenseMissingFacts(input: HomeExpenseInput, organizationSaved: boolean | undefined): string[] {
  const missing: string[] = [];
  if (organizationSaved === false) missing.push('申请单位和申请部门待补齐');
  for (const name of tripNames) {
    const rows = input.trips.flatMap((trip, index) => trip[name] === undefined ? [index + 1] : []);
    if (!rows.length) continue;
    const ranges: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const start = rows[i]!;
      while (i + 1 < rows.length && rows[i + 1] === rows[i]! + 1) i++;
      ranges.push(start === rows[i] ? String(start) : `${start}–${rows[i]}`);
    }
    missing.push(`行程第 ${ranges.join('、')} 行待补${tripLabels[name]}`);
  }
  missing.push('交通、住宿及其他费用的资格、实报金额和总额待核实',
    '本材料草稿尚未关联发票，有发票时须完成入库、验真和同单关联',
    '收款人、开户行、账号及付款金额待补齐');
  return missing;
}
const validate = new Ajv({ allErrors: true, strict: true }).compile<HomeExpenseInput>(homeExpenseInputSchema);
function invalid(): never { throw new CliError('OA_HOME_EXPENSE_INPUT_INVALID', 'The incomplete home-travel draft input or identities are invalid.', { exitCode: 2 }); }
function badMetadata(): never { throw new CliError('OA_HOME_EXPENSE_METADATA_INVALID', 'The live home-travel fields do not permit this incomplete draft.', { exitCode: 6 }); }
function mismatch(): never { throw new CliError('OA_HOME_EXPENSE_DRAFT_MISMATCH', 'The saved home-travel draft does not match the planned incomplete draft.', { exitCode: 6 }); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function fileId(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/u.exec(value)?.[0] === value; }
function unicode(value: string): boolean { return Buffer.from(value, 'utf8').toString('utf8') === value; }
function validDate(value: string): boolean {
  if (value.startsWith('0000')) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function validTime(value: string): boolean { return /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3])$/u.test(value) && validDate(value.slice(0, 10)); }
function normalized(value: string): string { if (!unicode(value)) invalid(); return value.normalize('NFC').trim(); }
function pending(trip: HomeExpenseTrip): string {
  const missing = tripNames.filter(name => trip[name] === undefined).map(name => tripLabels[name]);
  return [trip.note, missing.length ? '待补：' + missing.join('、') : undefined, pendingMarker].filter(value => value !== undefined).join('；');
}

/** Only facts explicitly supplied by the caller enter the draft; no arrival, city, zero amount or payment is inferred. */
export function validateHomeExpenseInput(value: unknown): HomeExpenseInput {
  try { hashWriteInput(value); } catch { return invalid(); }
  if (!validate(value) || !validDate(value.applicationDate) || new Set(value.materials.map(item => item.path)).size !== value.materials.length) invalid();
  const result: HomeExpenseInput = { expenseType: 'home-travel', mode: 'incomplete',
    reimburseeName: normalized(value.reimburseeName).replace(/\s+/gu, ' '), applicationDate: value.applicationDate, reason: normalized(value.reason),
    materials: value.materials.map(item => ({ ...item })), trips: value.trips.map(item => {
      const row: HomeExpenseTrip = {};
      for (const name of ['origin', 'destination', 'residence'] as const) if (item[name] !== undefined) row[name] = validateHomeCityOption(item[name]);
      for (const name of ['departureTime', 'arrivalTime', 'transport', 'note'] as const) if (item[name] !== undefined) row[name] = normalized(item[name]);
      if (item.documentCount !== undefined) row.documentCount = item.documentCount;
      if ((row.departureTime !== undefined && !validTime(row.departureTime)) || (row.arrivalTime !== undefined && !validTime(row.arrivalTime)) ||
          (row.departureTime !== undefined && row.arrivalTime !== undefined && row.departureTime > row.arrivalTime)) invalid();
      return row;
    }) };
  if (new Set(result.trips.map(item => JSON.stringify(item))).size !== result.trips.length) invalid();
  return result;
}

export function validateHomeExpenseTextLimits(input: HomeExpenseInput): void {
  const value = validateHomeExpenseInput(input);
  if (value.reason.length > 100 || value.trips.some(trip => pending(trip).length > 100 || trip.transport !== undefined && trip.transport.length > 100 ||
      trip.origin !== undefined && trip.origin.content.length > 100 || trip.destination !== undefined && trip.destination.content.length > 100 || trip.residence !== undefined && trip.residence.content.length > 100)) invalid();
}

/** The entire live form must explicitly allow omission; all 37 observed fields retain their known type and group. */
export function validateHomeExpenseMetadata(value: FormFieldsResult): string {
  if (!object(value) || value.formId !== homeExpenseFormId || !Array.isArray(value.fields) || value.fields.length < 37 || value.fields.length > 1000) badMetadata();
  const optionalText = (x: unknown) => x === null || typeof x === 'string' && x.length <= 256;
  const normalizedFields = value.fields.map(field => {
    if (!object(field) || !id(field.fieldId) || !optionalText(field.dataKey) || !optionalText(field.componentKey) ||
      field.required !== false || field.deleted !== false || field.subFormId !== null && field.subFormId !== '-1' && !id(field.subFormId)) badMetadata();
    return { fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.componentKey, required: false, deleted: false, subFormId: field.subFormId };
  });
  const byId = new Map(normalizedFields.map(field => [field.fieldId, field]));
  if (byId.size !== normalizedFields.length) badMetadata();
  for (const expected of Object.values(fields)) {
    const actual = byId.get(expected.fieldId);
    if (!actual || actual.dataKey !== expected.dataKey || actual.componentKey !== expected.componentKey || actual.subFormId !== expected.subFormId) badMetadata();
  }
  normalizedFields.sort((a, b) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0);
  return hashWriteInput(['oa.home-travel.incomplete:v1', homeExpenseFormId, homeCityCatalogSha256, homeCityCatalogFingerprint, normalizedFields]);
}

export function buildHomeExpenseForm(input: unknown, identities: { operatorId: string; travelerId: string }, fileIds: readonly string[],
  organization?: OaApplicantOrganization): HomeExpenseForm {
  const value = validateHomeExpenseInput(input); validateHomeExpenseTextLimits(value);
  if (!object(identities) || Object.keys(identities).length !== 2 || !id(identities.operatorId) || !id(identities.travelerId) ||
    !Array.isArray(fileIds) || fileIds.length !== value.materials.length || !fileIds.every(fileId) || new Set(fileIds).size !== fileIds.length) invalid();
  const details: HomeExpenseField[] = [
    { fieldId: fields.applicant.fieldId, dataOptions: [{ optionId: identities.operatorId }] },
    { fieldId: fields.applicationDate.fieldId, content: value.applicationDate },
    { fieldId: fields.reason.fieldId, content: value.reason },
  ];
  if (organization) {
    if (!id(organization.departmentId) || !id(organization.subcompanyId) || organization.departmentId === organization.subcompanyId) invalid();
    details.push({ fieldId: fields.department.fieldId, dataOptions: [{ optionId: organization.departmentId, type: 'department' }] },
      { fieldId: fields.subcompany.fieldId, dataOptions: [{ optionId: organization.subcompanyId, type: 'subcompany' }] });
  }
  if (fileIds.length) details.push({ fieldId: fields.attachments.fieldId, dataOptions: fileIds.map(optionId => ({ optionId })) });
  value.trips.forEach((trip, index) => {
    const dataIndex = index + 1;
    details.push({ fieldId: fields.reimbursee.fieldId, dataIndex, dataOptions: [{ optionId: identities.travelerId }] });
    for (const name of tripNames) {
      const fact = trip[name];
      if (fact === undefined) continue;
      details.push(typeof fact === 'object' ? { fieldId: fields[name].fieldId, dataIndex, dataOptions: [{ ...fact }] }
        : { fieldId: fields[name].fieldId, dataIndex, content: String(fact) });
    }
    details.push({ fieldId: fields.pending.fieldId, dataIndex, content: pending(trip) });
  });
  return { formId: homeExpenseFormId, module: 'workflow', dataDetails: details };
}

type ReadOption = { id: string; content: string | null };
type ReadField = { id: string; index: number | null; content: unknown; options: ReadOption[]; numeric: boolean };
const byId = new Map<string, (typeof fields)[keyof typeof fields]>(Object.values(fields).map(field => [field.fieldId, field]));
const numericIds = new Set<string>(Object.values(fields).filter(field => ['Money', 'NumberComponent'].includes(field.componentKey)).map(field => field.fieldId));
const neverNumeric = new Set<string>([fields.payee.fieldId, fields.bank.fieldId, fields.account.fieldId, fields.legacyBank.fieldId,
  fields.legacyAccount.fieldId, fields.legacyPaymentSummary.fieldId, fields.departureTime.fieldId, fields.arrivalTime.fieldId]);
function blank(value: unknown): boolean { return value === null || value === undefined || typeof value === 'string' && !value.trim(); }
function zero(value: unknown): boolean { return value === 0 || typeof value === 'string' && /^-?0(?:\.0+)?(?:[eE][+-]?[0-9]+)?$/u.exec(value)?.[0] === value; }
function sameId(values: unknown[]): string {
  const actual = values.filter(value => value !== null && value !== undefined);
  if (!actual.length || !actual.every(id) || new Set(actual).size !== 1) mismatch();
  return actual[0]!;
}
function readRows(value: unknown): Map<string, ReadField> {
  if (!Array.isArray(value) || value.length > 1000) mismatch();
  const out = new Map<string, ReadField>();
  for (const raw of value) {
    if (!object(raw) || raw.formField !== undefined && raw.formField !== null && !object(raw.formField)) mismatch();
    const meta = object(raw.formField) ? raw.formField : {}, fieldId = sameId([raw.fieldId, meta.id]);
    let dataIndex = raw.dataIndex ?? null;
    if (typeof dataIndex === 'string') { if (!id(dataIndex)) mismatch(); dataIndex = Number(dataIndex); }
    if (dataIndex !== null && (typeof dataIndex !== 'number' || !Number.isSafeInteger(dataIndex) || dataIndex < 1)) mismatch();
    const content = raw.content ?? null;
    if (content !== null && !['string', 'number', 'boolean'].includes(typeof content)) mismatch();
    let options = raw.dataOptions ?? [];
    if (object(options)) options = [options];
    if (!Array.isArray(options) || options.length > 1000) mismatch();
    const city = byId.get(fieldId)?.componentKey === 'City';
    const parsed = options.map(option => {
      if (!object(option) || !(city ? typeof option.optionId === 'string' && new RegExp(cityIdPattern, 'u').test(option.optionId) : fileId(option.optionId)) ||
        option.content !== undefined && option.content !== null && (typeof option.content !== 'string' || !unicode(option.content))) mismatch();
      return { id: option.optionId as string, content: typeof option.content === 'string' ? option.content : null };
    });
    if (new Set(parsed.map(option => option.id)).size !== parsed.length || parsed.length > 0 && !blank(content)) mismatch();
    parsed.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const key = `${fieldId}:${dataIndex ?? 'main'}`;
    if (out.has(key)) mismatch();
    out.set(key, { id: fieldId, index: dataIndex as number | null, content, options: parsed,
      numeric: !neverNumeric.has(fieldId) && (numericIds.has(fieldId) || ['Money', 'NumberComponent'].includes(String(meta.componentKey ?? meta.type))) });
  }
  return out;
}

export function homeDateMatches(fieldId: string, actual: unknown, expected: string): boolean {
  if (fieldId === fields.departureTime.fieldId || fieldId === fields.arrivalTime.fieldId) {
    return actual === expected || actual === expected + ':00' || actual === expected + ':00:00';
  }
  if (fieldId === fields.applicationDate.fieldId) {
    return actual === expected || actual === expected + ' 00:00:00' || actual === expected + 'T00:00:00';
  }
  return false;
}

/** Refuse another owner/template, submitted rows, dropped City facts, filled bank data or nonzero financial defaults. */
export function verifyHomeExpenseDraft(raw: unknown, target: { requestId: string; workflowId: string; form: HomeExpenseForm },
  options: { currentDates?: boolean } = {}): { serverDefaultsPresent: boolean; repeatedNoticeTruncated: false } {
  if (!object(target) || !id(target.requestId) || !id(target.workflowId) || !object(target.form) || target.form.formId !== homeExpenseFormId || target.form.module !== 'workflow') mismatch();
  const expected = readRows(target.form.dataDetails), rowNumbers = new Set<number>();
  const main = [fields.applicant.fieldId, fields.applicationDate.fieldId, fields.reason.fieldId] as string[];
  if (expected.has(`${fields.department.fieldId}:main`) || expected.has(`${fields.subcompany.fieldId}:main`)) {
    for (const field of [fields.department, fields.subcompany]) {
      const org = expected.get(`${field.fieldId}:main`);
      if (org?.options.length !== 1 || !id(org.options[0]!.id)) mismatch();
      main.push(field.fieldId);
    }
  }
  const trip = [fields.reimbursee.fieldId, fields.pending.fieldId, ...tripNames.map(name => fields[name].fieldId)] as string[];
  if (expected.size < 5) mismatch();
  for (const row of expected.values()) {
    if (row.index === null ? !main.includes(row.id) && row.id !== fields.attachments.fieldId : !trip.includes(row.id)) mismatch();
    if (row.index !== null) rowNumbers.add(row.index);
    if (row.options.length === 0 && (typeof row.content !== 'string' || blank(row.content))) mismatch();
    if (row.options.length > 0 && byId.get(row.id)?.componentKey !== 'FileComponent' && row.options.length !== 1) mismatch();
    if (byId.get(row.id)?.componentKey === 'City') {
      if (row.options.length !== 1 || row.options[0]!.content === null) mismatch();
      try { validateHomeCityOption({ optionId: row.options[0]!.id, content: row.options[0]!.content }); } catch { mismatch(); }
    }
  }
  if (main.some(fieldId => !expected.has(`${fieldId}:main`)) || !rowNumbers.size || rowNumbers.size > 100) mismatch();
  const applicant = expected.get(`${fields.applicant.fieldId}:main`)!;
  if (applicant.options.length !== 1 || !id(applicant.options[0]!.id) || !validDate(String(expected.get(`${fields.applicationDate.fieldId}:main`)!.content))) mismatch();
  const attachments = expected.get(`${fields.attachments.fieldId}:main`);
  if (attachments && (attachments.options.length < 1 || attachments.options.length > 10)) mismatch();
  let traveler: string | undefined;
  for (let i = 1; i <= rowNumbers.size; i++) {
    const person = expected.get(`${fields.reimbursee.fieldId}:${i}`), notice = expected.get(`${fields.pending.fieldId}:${i}`);
    if (!person || person.options.length !== 1 || !id(person.options[0]!.id) || traveler !== undefined && traveler !== person.options[0]!.id ||
      !notice || typeof notice.content !== 'string' || !notice.content.endsWith(pendingMarker) || notice.content.length > 100) mismatch();
    traveler = person.options[0]!.id;
  }
  if (!object(raw) || !object(raw.data) || !object(raw.data.workflowBaseInfo) || !object(raw.data.formData)) mismatch();
  const data = raw.data, base = data.workflowBaseInfo as Record<string, unknown>, form = data.formData as Record<string, unknown>;
  if (sameId([base.requestId, data.requestId]) !== target.requestId || sameId([base.workflowId, data.workflowId]) !== target.workflowId ||
      base.userId !== undefined && base.userId !== null && base.userId !== applicant.options[0]!.id) mismatch();
  if (form.form !== undefined && form.form !== null && !object(form.form)) mismatch();
  if (sameId([form.formId, object(form.form) ? form.form.id : undefined]) !== homeExpenseFormId ||
      form.module !== undefined && form.module !== null && form.module !== 'workflow') mismatch();
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  if (typeof status !== 'string' || !['待提交', '草稿', 'draft', 'pending', 'pending submission'].includes(status.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase())) mismatch();
  if (data.workflowRequestLogs !== undefined && data.workflowRequestLogs !== null && (!Array.isArray(data.workflowRequestLogs) ||
    data.workflowRequestLogs.some(log => !object(log) || typeof log.logType === 'string' && log.logType.toUpperCase() === 'SUBMIT'))) mismatch();
  const actual = readRows(form.dataDetails);
  for (const [key, wanted] of expected) {
    const found = actual.get(key);
    if (!found || found.options.length !== wanted.options.length || found.options.some((option, i) => option.id !== wanted.options[i]!.id ||
      wanted.options[i]!.content !== null && option.content !== wanted.options[i]!.content) || wanted.options.length === 0 && found.content !== wanted.content &&
      !(options.currentDates && typeof wanted.content === 'string' && homeDateMatches(wanted.id, found.content, wanted.content))) mismatch();
  }
  let serverDefaultsPresent = false;
  for (const [key, found] of actual) {
    if (expected.has(key)) continue;
    if (main.includes(found.id) || found.id === fields.reimbursee.fieldId || found.id === fields.pending.fieldId || found.options.length) mismatch();
    const metadata = byId.get(found.id);
    if (metadata && ((metadata.subFormId === '-1') !== (found.index === null))) mismatch();
    if (blank(found.content)) continue;
    if (!found.numeric || !zero(found.content)) mismatch();
    serverDefaultsPresent = true;
  }
  return { serverDefaultsPresent, repeatedNoticeTruncated: false };
}
