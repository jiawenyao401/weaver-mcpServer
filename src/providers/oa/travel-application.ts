import { Ajv } from 'ajv';
import type { OaConnectionConfig } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { hashWriteInput } from '../../runtime/write-execution.js';
import { MAX_OA_MATERIAL_FILES } from './attachments.js';
import { assertDraftReference, runOaDraft, type OaDraftAction, type OaDraftDefinition, type OaDraftInput } from './draft-execution.js';
import { OaFormReader, type FormFieldsResult, type OaFormField } from './form.js';
import { homeCityCatalogFingerprint, searchHomeCities, type HomeCityOption } from './home-city.js';
import { verifyOaOperator } from './identity.js';
import { resolveOaApplicantOrganization } from './organization.js';
import { isOaOperatorId, OaPersonResolver } from './person.js';
import { isWorkflowDraftDate, workflowDraftCreateOutputSchema } from './workflow-draft.js';

import { travelApplicationAttachmentField, travelApplicationTemplate } from './specialized-templates.js';

const operation = 'oa.workflow.travel.application.draft';
const contract = 'oa-workflow-travel-application-v1';
const { workflowId, formId } = travelApplicationTemplate;
const detailId = '1252645762056413187';
const dayMs = 86_400_000;
const maxRows = 100;
const maxCompanions = 30;
const fields = {
  applicant: { fieldId: '1252645396858363906', dataKey: 'sqr', componentKey: 'Employee', subFormId: '-1' },
  department: { fieldId: '1252645396858363907', dataKey: 'sqbm', componentKey: 'Department', subFormId: '-1' },
  date: { fieldId: '1252645396858363908', dataKey: 'sqsj', componentKey: 'DateComponent', subFormId: '-1' },
  reason: { fieldId: '1252645396858363909', dataKey: 'ccsy', componentKey: 'Text', subFormId: '-1' },
  companions: { fieldId: '1252645396858363910', dataKey: 'txry', componentKey: 'Employee', subFormId: '-1' },
  itinerary: { fieldId: '1252645762056413185', dataKey: 'xcap', componentKey: 'Text', subFormId: '-1' },
  attachments: travelApplicationAttachmentField,
  days: { fieldId: '1253024672692559872', dataKey: 'ccts', componentKey: 'NumberComponent', subFormId: '-1' },
  company: { fieldId: '1261100413650616321', dataKey: 'sqdw', componentKey: 'Subcompany', subFormId: '-1' },
  start: { fieldId: '1252645762056413189', dataKey: 'qzsj', componentKey: 'DateComponent', subFormId: detailId },
  headcount: { fieldId: '1252646071193395201', dataKey: 'rs', componentKey: 'Text', subFormId: detailId },
  destination: { fieldId: '1252646071193395202', dataKey: 'ccdd', componentKey: 'City', subFormId: detailId },
  end: { fieldId: '1253024578069061633', dataKey: 'jssj', componentKey: 'DateComponent', subFormId: detailId },
  rowCompanions: { fieldId: '1260349108023508993', dataKey: 'txry', componentKey: 'Employee', subFormId: detailId },
} as const;

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S',
  not: { pattern: '[\\u0000-\\u001f\\u007f]' } });
const date = { type: 'string', minLength: 10, maxLength: 10, pattern: '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' };
const companions = { type: 'array', maxItems: maxCompanions, uniqueItems: true, items: text(100) };
export const travelApplicationDraftInputSchema = {
  type: 'object', additionalProperties: false, required: ['applicantName', 'applyDate', 'reason', 'entries'],
  properties: {
    applicantName: text(100), applyDate: date, reason: text(100), itinerary: text(100), companions,
    entries: { type: 'array', minItems: 1, maxItems: maxRows, items: {
      type: 'object', additionalProperties: false, required: ['startDate', 'endDate', 'headcount', 'destination'],
      properties: { startDate: date, endDate: date, headcount: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        destination: text(100), companions },
    } },
    materials: { type: 'array', maxItems: MAX_OA_MATERIAL_FILES, items: {
      type: 'object', additionalProperties: false, required: ['path'],
      properties: { path: text(4096), sha256: { type: 'string', pattern: '^[0-9a-f]{64}(?![\\s\\S])' } },
    } },
  },
};
export const travelApplicationDraftOutputSchema = workflowDraftCreateOutputSchema;

interface TripEntry {
  startDate: string; endDate: string; headcount: number; destination: string; companions?: string[];
}
interface TravelApplicationInput {
  applicantName: string; applyDate: string; reason: string; itinerary?: string; companions?: string[];
  entries: TripEntry[]; materials?: OaDraftInput['materials'];
}
type PreparedInput = Omit<TravelApplicationInput, 'entries' | 'materials'> & OaDraftInput & {
  entries: (Omit<TripEntry, 'destination'> & { destination: HomeCityOption })[];
  tripDays: number;
};
type FormOption = { optionId: string; content?: string; type?: 'user' | 'department' | 'subcompany' };
type FormRow = { fieldId: string; dataIndex?: number } & ({ content: string } | { dataOptions: FormOption[] });
const validate = new Ajv({ strict: true }).compile<TravelApplicationInput>(travelApplicationDraftInputSchema);

function invalid(): never {
  throw new CliError('OA_TRAVEL_APPLICATION_INPUT_INVALID', 'Provide verified applicant and itinerary facts, with valid dates in ascending order and no overlap.', { exitCode: 2 });
}

function badMetadata(): never {
  throw new CliError('OA_TRAVEL_APPLICATION_METADATA_INVALID', 'The live travel application form has changed or needs additional fields.', { exitCode: 6 });
}

function mismatch(): never {
  throw new CliError('OA_TRAVEL_APPLICATION_READBACK_MISMATCH', 'OA did not return the same owned draft with the expected travel application values.', { exitCode: 6 });
}

function validText(value: string): boolean {
  return Buffer.from(value, 'utf8').toString('utf8') === value;
}

function normalizedName(value: string): string {
  if (!validText(value)) invalid();
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

function normalizedCompanions(values: string[] = []): string[] {
  const names = values.map(normalizedName);
  if (new Set(names).size !== names.length) invalid();
  return names.sort();
}

function destinationOption(value: string): HomeCityOption {
  const query = normalizedName(value);
  const matches = searchHomeCities({ query, limit: 100 });
  // Exact names and full catalog labels are preferred. An omitted 市 is safe only for one exact alias.
  const exact = matches.items.filter(city => city.cityName === query || city.content === query);
  const aliases = exact.length ? exact : matches.items.filter(city => city.cityName === `${query}市`);
  if (matches.truncated || aliases.length !== 1) throw new CliError('OA_TRAVEL_APPLICATION_CITY_UNRESOLVED',
    'A trip destination does not identify one city in the OA catalog.', { exitCode: 2,
      hint: 'Use oa city search and supply the confirmed full city label.' });
  const { optionId, content } = aliases[0]!;
  return { optionId, content };
}

function normalizeInput(value: unknown): PreparedInput {
  if (!validate(value) || !isWorkflowDraftDate(value.applyDate) || value.reason.length > 100 || !validText(value.reason) ||
      value.itinerary !== undefined && (value.itinerary.length > 100 || !validText(value.itinerary))) invalid();
  let priorEnd = -Infinity;
  let tripDays = 0;
  const entries = value.entries.map(entry => {
    if (!isWorkflowDraftDate(entry.startDate) || !isWorkflowDraftDate(entry.endDate)) invalid();
    const start = Date.parse(`${entry.startDate}T00:00:00Z`), end = Date.parse(`${entry.endDate}T00:00:00Z`);
    if (start > end || start <= priorEnd) invalid();
    priorEnd = end;
    tripDays += (end - start) / dayMs + 1;
    return { ...entry, destination: destinationOption(entry.destination), companions: normalizedCompanions(entry.companions) };
  });
  const materials = value.materials?.map(material => ({ ...material })) ?? [];
  if (new Set(materials.map(material => material.path)).size !== materials.length) invalid();
  const companionNames = normalizedCompanions(value.companions);
  if (new Set([...companionNames, ...entries.flatMap(entry => entry.companions)]).size > maxCompanions) invalid();
  return { ...value, applicantName: normalizedName(value.applicantName), companions: companionNames, entries, materials, tripDays };
}

function binding({ connection }: { connection: OaConnectionConfig }) {
  const target = connection.travelApplication;
  if (!target) throw new CliError('OA_TRAVEL_APPLICATION_BINDING_REQUIRED', 'The OA profile has no verified travel application binding.', { exitCode: 2 });
  if (target.workflowId !== workflowId || target.formId !== formId) throw new CliError('OA_TRAVEL_APPLICATION_BINDING_MISMATCH',
    'The configured workflow and form are outside the supported travel application template.', { exitCode: 6 });
  return target;
}

function liveFields(metadata: FormFieldsResult, planned: readonly FormRow[], hasAttachments: boolean): Map<string, OaFormField> {
  if (metadata.formId !== formId) badMetadata();
  const live = new Map(metadata.fields.map(field => [field.fieldId, field]));
  const supplied = new Set(planned.map(row => row.fieldId));
  if (hasAttachments) supplied.add(fields.attachments.fieldId);
  for (const field of metadata.fields) {
    if (field.deleted === null || field.deleted === false && field.required === null) badMetadata();
    if (field.deleted === false && field.required === true && !supplied.has(field.fieldId)) badMetadata();
  }
  for (const expected of Object.values(fields)) {
    const actual = live.get(expected.fieldId);
    if (!actual && !supplied.has(expected.fieldId)) continue;
    if (!actual || actual.deleted !== false || actual.dataKey !== expected.dataKey || actual.componentKey !== expected.componentKey ||
        actual.subFormId !== expected.subFormId) badMetadata();
    if (actual.required && expected.subFormId === detailId && expected.fieldId === fields.rowCompanions.fieldId &&
        planned.filter(row => row.fieldId === expected.fieldId).length !== planned.filter(row => row.fieldId === fields.start.fieldId).length) badMetadata();
  }
  return live;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fieldKey(fieldId: string, dataIndex: number | null): string {
  return `${fieldId}:${dataIndex ?? 'main'}`;
}

function blank(value: unknown): boolean {
  return value == null || value === '';
}

function readIndex(value: unknown): number | null {
  if (value == null) return null;
  const index = typeof value === 'string' && isOaOperatorId(value) ? Number(value) : value;
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 || index > maxRows) mismatch();
  return index;
}

function sameContent(actual: unknown, expected: string, component: string | null): boolean {
  if (actual === expected) return true;
  if (component === 'DateComponent') return actual === `${expected} 00:00:00` || actual === `${expected}T00:00:00`;
  return component === 'NumberComponent' && typeof actual === 'string' && new RegExp(`^${expected}\\.0+(?![\\s\\S])`, 'u').test(actual);
}

function verifySaved(raw: unknown, target: { requestId: string; workflowId: string; ownerId: string },
  rows: readonly FormRow[], live: ReadonlyMap<string, OaFormField>): void {
  if (!object(raw) || !object(raw.data) || !object(raw.data.workflowBaseInfo) || !object(raw.data.formData)) mismatch();
  const data = raw.data;
  const base = data.workflowBaseInfo as Record<string, unknown>, form = data.formData as Record<string, unknown>;
  const status = object(base.flowStatus) ? base.flowStatus.desc : base.flowStatus;
  const label = typeof status === 'string' ? status.normalize('NFC').trim().toLowerCase() : '';
  if (base.requestId !== target.requestId || base.workflowId !== target.workflowId || base.userId != null && base.userId !== target.ownerId ||
      data.requestId != null && data.requestId !== target.requestId || data.workflowId != null && data.workflowId !== target.workflowId ||
      !['待提交', '草稿', 'draft', 'pending submission'].includes(label) ||
      form.form != null && !object(form.form) || form.module != null && form.module !== 'workflow' ||
      !Array.isArray(form.dataDetails) || form.dataDetails.length > 1000) mismatch();
  const identifiers = [form.formId, object(form.form) ? form.form.id : null].filter(value => value != null);
  if (!identifiers.length || identifiers.some(value => value !== formId) || data.workflowRequestLogs != null &&
      (!Array.isArray(data.workflowRequestLogs) || data.workflowRequestLogs.some(log => !object(log) ||
        typeof log.logType === 'string' && log.logType.trim().toUpperCase() === 'SUBMIT'))) mismatch();

  const pending = new Map(rows.map(row => [fieldKey(row.fieldId, row.dataIndex ?? null), row]));
  const seen = new Set<string>();
  for (const row of form.dataDetails) {
    if (!object(row) || row.formField != null && !object(row.formField) || row.subForm != null && !object(row.subForm)) mismatch();
    const embedded = object(row.formField) ? row.formField : {};
    const fieldId = row.fieldId ?? embedded.id;
    if (!isOaOperatorId(fieldId) || embedded.id != null && embedded.id !== fieldId) mismatch();
    const metadata = live.get(fieldId), index = readIndex(row.dataIndex);
    const subFormIds = [row.subFormId, embedded.subFormId, object(row.subForm) ? row.subForm.id : null].filter(value => value != null);
    if (!metadata || subFormIds.some(value => value !== metadata.subFormId) ||
        (metadata.subFormId == null || metadata.subFormId === '-1') !== (index === null)) mismatch();
    const key = fieldKey(fieldId, index);
    if (seen.has(key)) mismatch();
    seen.add(key);
    const expected = pending.get(key);
    const options = object(row.dataOptions) ? [row.dataOptions] : row.dataOptions ?? [];
    if (!Array.isArray(options)) mismatch();
    if (!expected) {
      if (!blank(row.content) || options.length) mismatch();
      continue;
    }
    if ('content' in expected) {
      if (options.length || !sameContent(row.content, expected.content, metadata.componentKey)) mismatch();
    } else {
      const byId = new Map(expected.dataOptions.map(option => [option.optionId, option]));
      if (!blank(row.content) || options.length !== byId.size) mismatch();
      for (const option of options) {
        if (!object(option) || typeof option.optionId !== 'string') mismatch();
        const wanted = byId.get(option.optionId);
        if (!wanted || wanted.content !== undefined && wanted.content !== option.content) mismatch();
        byId.delete(option.optionId);
      }
    }
    pending.delete(key);
  }
  if (pending.size) mismatch();
}

const definition: OaDraftDefinition<PreparedInput, void> = {
  operation, contract, binding,
  async prepare(client, input) {
    const target = binding(client.profile);
    const operator = await verifyOaOperator(client, { includeDepartment: true });
    const people = new OaPersonResolver({ request: (request, options) => client.request(request, { ...options, rejectUnsafeIntegers: true }) });
    const applicant = await people.resolve({ name: input.applicantName }, { signal: client.budget.signal });
    if (applicant.operatorId !== operator.operatorId) throw new CliError('OA_TRAVEL_APPLICATION_APPLICANT_MISMATCH',
      'The named applicant differs from the configured OA operator.', { exitCode: 6 });
    const reference = await client.request({ method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
      query: operator.query({ requestId: target.bindingRequestId }) }, { signal: client.budget.signal, preserveNumbers: true });
    assertDraftReference(reference, target, 'OA_TRAVEL_APPLICATION_BINDING_MISMATCH');
    const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
    const organization = await resolveOaApplicantOrganization(client, operator);
    if (!organization) throw new CliError('OA_TRAVEL_APPLICATION_APPLICANT_ORG_UNRESOLVED',
      'OA did not establish the applicant department and company.', { exitCode: 6 });
    const names = new Set([...(input.companions ?? []), ...input.entries.flatMap(entry => entry.companions ?? [])]);
    const employeeOptions = new Map<string, FormOption>();
    for (const name of names) {
      const person = await people.resolve({ name }, { signal: client.budget.signal });
      employeeOptions.set(name, { optionId: person.operatorId, type: 'user' });
    }
    if (new Set([...employeeOptions.values()].map(option => option.optionId)).size !== employeeOptions.size) {
      throw new CliError('OA_TRAVEL_APPLICATION_COMPANIONS_AMBIGUOUS', 'Distinct companion names resolved to the same OA personnel ID.', { exitCode: 6 });
    }
    const rows: FormRow[] = [];
    const content = (field: { fieldId: string }, value: string, dataIndex?: number) =>
      rows.push({ fieldId: field.fieldId, content: value, ...(dataIndex === undefined ? {} : { dataIndex }) });
    const options = (field: { fieldId: string }, dataOptions: FormOption[], dataIndex?: number) =>
      rows.push({ fieldId: field.fieldId, dataOptions, ...(dataIndex === undefined ? {} : { dataIndex }) });
    options(fields.applicant, [{ optionId: applicant.operatorId, type: 'user' }]);
    options(fields.department, [{ optionId: organization.departmentId, type: 'department' }]);
    content(fields.date, input.applyDate);
    content(fields.reason, input.reason);
    if (input.companions?.length) options(fields.companions, input.companions.map(name => employeeOptions.get(name)!));
    if (input.itinerary !== undefined) content(fields.itinerary, input.itinerary);
    content(fields.days, String(input.tripDays));
    options(fields.company, [{ optionId: organization.subcompanyId, type: 'subcompany' }]);
    for (const [index, entry] of input.entries.entries()) {
      const dataIndex = index + 1;
      content(fields.start, entry.startDate, dataIndex);
      content(fields.headcount, String(entry.headcount), dataIndex);
      options(fields.destination, [entry.destination], dataIndex);
      content(fields.end, entry.endDate, dataIndex);
      if (entry.companions?.length) options(fields.rowCompanions, entry.companions.map(name => employeeOptions.get(name)!), dataIndex);
    }
    const live = liveFields(metadata, rows, input.materials.length > 0);
    const checked = [...live.values()].sort((left, right) => left.fieldId.localeCompare(right.fieldId));
    return { target, operator, fingerprint: hashWriteInput({ contract, target, rows, checked, cityCatalog: homeCityCatalogFingerprint }),
      materialize(fileIds) {
        if (fileIds.length !== input.materials.length || new Set(fileIds).size !== fileIds.length) {
          throw new CliError('OA_TRAVEL_APPLICATION_ATTACHMENTS_INVALID', 'OA did not confirm a distinct file ID for each travel application attachment.', { exitCode: 6 });
        }
        const dataDetails = [...rows];
        if (fileIds.length) dataDetails.push({ fieldId: fields.attachments.fieldId, dataOptions: fileIds.map(optionId => ({ optionId })) });
        return { form: { formId: target.formId, module: 'workflow', dataDetails }, verifyCreatePermission: true,
          verifySaved(raw, requestId) {
            if (requestId === target.bindingRequestId) mismatch();
            verifySaved(raw, { requestId, workflowId: target.workflowId, ownerId: operator.operatorId }, dataDetails, live);
          } };
      } };
  },
};

/** Create an allowlisted travel application draft using the shared write ledger and readback lifecycle. */
export async function runTravelApplicationDraft(action: OaDraftAction, value: unknown, context: ExecutionContext, executionId?: string) {
  const { observation: _observation, ...result } = await runOaDraft(definition, action, normalizeInput(value), context, executionId);
  return result;
}
