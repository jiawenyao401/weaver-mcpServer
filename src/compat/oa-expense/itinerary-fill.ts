import { Ajv } from 'ajv';
import { OaFormReader } from '../../providers/oa/form.js';
import { oaFormUrlSchema, oaWorkflowWriteReceiptSchema } from '../../providers/oa/form-url.js';
import { homeCityCatalogFingerprint, validateHomeCityOption, type HomeCityOption } from '../../providers/oa/home-city.js';
import { verifyOaOperator } from '../../providers/oa/identity.js';
import { CliError } from '../../runtime/errors.js';
import type { ExecutionContext } from '../../runtime/execute.js';
import { executionSummarySchema, hashWriteInput } from '../../runtime/write-execution.js';
import { readExpenseTargetSnapshot, type ExpenseSnapshotRow, type ExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteFieldMappings as fields, type ExpenseCompleteField } from './expense-complete-form.js';
import { runExpenseDraftPatch } from './expense-draft-patch.js';
import { requireTravelExpenseBinding } from './expense-form.js';

export const itineraryFillOperation = 'oa.expense.itinerary.fill';
const contract = 'travel-expense-itinerary-fill-v1';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const fieldMap = { departureTime: fields.departureTime, origin: fields.origin, arrivalTime: fields.arrivalTime,
  destination: fields.arrivalPlace, transport: fields.transport };
const writableFields = ['departureTime', 'origin', 'arrivalTime', 'destination', 'transport'] as const;
const mappedFields = [fields.traveler, ...Object.values(fieldMap)];
const idPattern = '^[1-9][0-9]{0,127}(?![\\s\\S])';
const revisionPattern = '^[a-f0-9]{64}(?![\\s\\S])';
const timePattern = '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2} (?:[01][0-9]|2[0-3])(?![\\s\\S])';
const hour = new RegExp(timePattern, 'u');
const idSchema = { type: 'string', pattern: idPattern };
const textSchema = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001f\\u007f]' } };
const citySchema = { type: 'object', additionalProperties: false, required: ['optionId', 'content'], properties: {
  optionId: { type: 'string', pattern: '^[1-9][0-9]{0,127},[1-9][0-9]{0,127},[1-9][0-9]{0,127}(?![\\s\\S])' }, content: textSchema,
} };
const timeSchema = { type: 'string', pattern: timePattern };
const maxRows = 100;

interface ItineraryRow {
  dataIndex: number;
  departureTime?: string;
  origin?: HomeCityOption;
  arrivalTime?: string;
  destination?: HomeCityOption;
  transport?: string;
}
interface ItineraryFillInput { targetRequestId: string; expectedRevision: string; rows: ItineraryRow[] }

export const expenseItineraryFillInputSchema = {
  type: 'object', additionalProperties: false, required: ['targetRequestId', 'expectedRevision', 'rows'],
  properties: {
    targetRequestId: idSchema, expectedRevision: { type: 'string', pattern: revisionPattern },
    rows: { type: 'array', minItems: 1, maxItems: maxRows, items: {
      type: 'object', additionalProperties: false, required: ['dataIndex'], minProperties: 2, properties: {
        dataIndex: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Existing travel row index from the target draft.' },
        departureTime: timeSchema, origin: citySchema, arrivalTime: timeSchema, destination: citySchema, transport: textSchema,
      },
    } },
  },
};
export const expenseItineraryFillOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['targetRequestId', 'formUrl', 'receipt', 'execution', 'itinerarySaved', 'readback', 'revision', 'preservedFieldsMatched', 'rowCount', 'businessComplete', 'dryRun'],
  properties: {
    targetRequestId: idSchema, formUrl: oaFormUrlSchema, receipt: oaWorkflowWriteReceiptSchema,
    execution: { anyOf: [executionSummarySchema, { type: 'null' }] }, itinerarySaved: { type: 'boolean' },
    readback: { enum: ['not-run', 'live', 'cached'] }, revision: { type: ['string', 'null'], pattern: revisionPattern },
    preservedFieldsMatched: { type: ['boolean', 'null'] }, rowCount: { type: 'integer', minimum: 1, maximum: maxRows },
    businessComplete: { const: false }, dryRun: { type: 'boolean' },
  },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<ItineraryFillInput>(expenseItineraryFillInputSchema);
const id = new RegExp(idPattern, 'u');

function invalidInput(): never {
  throw new CliError('OA_EXPENSE_ITINERARY_INPUT_INVALID', 'Provide distinct draft row indices and confirmed itinerary facts with exact OA hour values.', { exitCode: 2 });
}
function invalidTarget(): never {
  throw new CliError('OA_EXPENSE_ITINERARY_TARGET_INVALID', 'The draft does not contain the specified travel row with a selected employee.', { exitCode: 6 });
}
function conflict(): never {
  throw new CliError('OA_EXPENSE_ITINERARY_CONFLICT', 'The itinerary changes a populated cell or conflicts with the existing row times.', { exitCode: 6 });
}
function readbackMismatch(): never {
  throw new CliError('OA_EXPENSE_ITINERARY_READBACK_MISMATCH', 'OA did not return the exact itinerary facts on the intended travel row.', { exitCode: 6 });
}
function validHour(value: string): boolean {
  if (!hour.test(value)) return false;
  const date = value.slice(0, 10), parsed = new Date(date + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}
function compatibleTimes(departure: string | undefined, arrival: string | undefined): boolean {
  return departure === undefined || arrival === undefined || (departure.slice(0, 10) === arrival.slice(0, 10) && departure <= arrival);
}
function parse(value: unknown): ItineraryFillInput {
  try { hashWriteInput(value); } catch { invalidInput(); }
  if (!validate(value) || new Set(value.rows.map(row => row.dataIndex)).size !== value.rows.length) invalidInput();
  for (const row of value.rows) {
    if ((row.departureTime !== undefined && !validHour(row.departureTime)) ||
      (row.arrivalTime !== undefined && !validHour(row.arrivalTime)) || !compatibleTimes(row.departureTime, row.arrivalTime) ||
      (row.transport !== undefined && (row.transport.trim() !== row.transport || Buffer.from(row.transport).toString() !== row.transport))) invalidInput();
    if (row.origin !== undefined) validateHomeCityOption(row.origin);
    if (row.destination !== undefined) validateHomeCityOption(row.destination);
  }
  return structuredClone(value);
}

function key(fieldId: string, dataIndex: number | null): string { return `${fieldId}:${dataIndex ?? 'main'}`; }
function blank(row: ExpenseSnapshotRow | undefined): boolean {
  return row === undefined || (row.dataOptions.length === 0 && (row.content === null || row.content === ''));
}
function recordedHour(row: ExpenseSnapshotRow | undefined): string | undefined {
  if (!row || blank(row)) return undefined;
  if (row.dataOptions.length !== 0 || typeof row.content !== 'string') conflict();
  const value = row.content.replace(/:00(?::00)?$/u, '');
  if (!validHour(value)) conflict();
  return value;
}
function matches(row: ExpenseSnapshotRow | undefined, value: string | HomeCityOption, component: string): boolean {
  if (!row || blank(row)) return false;
  if (typeof value === 'string') {
    const equivalents = component === 'DateComponent' ? [value, `${value}:00`, `${value}:00:00`] : [value];
    return row.dataOptions.length === 0 && equivalents.some(expected => expected === row.content);
  }
  const option = row.dataOptions[0];
  return (row.content === null || row.content === '') && row.dataOptions.length === 1 && option !== null &&
    typeof option === 'object' && !Array.isArray(option) && option.optionId === value.optionId && option.content === value.content;
}

function inspect(snapshot: ExpenseTargetSnapshot, value: ItineraryFillInput, after: boolean) {
  const existing = new Map(snapshot.rows.map(row => [key(row.fieldId, row.dataIndex), row]));
  const controlled = new Set<string>();
  const controlledExtras: { key: string; extra: ExpenseSnapshotRow['extra'] }[] = [];
  const dataDetails: ExpenseCompleteField[] = [];
  for (const changes of value.rows) {
    const { dataIndex } = changes;
    const anchor = existing.get(key(fields.traveler.fieldId, dataIndex));
    const option = anchor?.dataOptions[0];
    if (anchor?.subFormId !== fields.traveler.subFormId || anchor.dataOptions.length !== 1 ||
      option === null || typeof option !== 'object' || Array.isArray(option) || typeof option.optionId !== 'string' ||
      !id.test(option.optionId) || (option.type != null && option.type !== 'user')) invalidTarget();
    if (changes.departureTime !== undefined || changes.arrivalTime !== undefined) {
      const departure = changes.departureTime ?? recordedHour(existing.get(key(fields.departureTime.fieldId, dataIndex)));
      const arrival = changes.arrivalTime ?? recordedHour(existing.get(key(fields.arrivalTime.fieldId, dataIndex)));
      if (!compatibleTimes(departure, arrival)) conflict();
    }
    for (const name of writableFields) {
      const desired = changes[name];
      if (desired === undefined) continue;
      const definition = fieldMap[name], cellKey = key(definition.fieldId, dataIndex), row = existing.get(cellKey);
      if (row && row.subFormId !== definition.subFormId) invalidTarget();
      controlled.add(cellKey);
      controlledExtras.push({ key: cellKey, extra: row?.extra ?? {} });
      if (matches(row, desired, definition.componentKey)) continue;
      if (after) readbackMismatch();
      if (!blank(row)) conflict();
      const cell = { fieldId: definition.fieldId, dataIndex };
      dataDetails.push(typeof desired === 'string' ? { ...cell, content: desired } : { ...cell, dataOptions: [desired] });
    }
  }
  if (snapshot.rows.length + dataDetails.filter(row => !existing.has(key(row.fieldId, row.dataIndex!))).length > 1000) invalidTarget();
  const { targetRequestId, operatorId, workflowId, formId, formDataId } = snapshot;
  // OA assigns detail IDs to newly populated cells. The existing traveler and every other
  // cell retain their exact physical identity and values, including rows in other subforms.
  const preservedRows = snapshot.rows.filter(row => !controlled.has(key(row.fieldId, row.dataIndex)));
  const fingerprint = hashWriteInput({ contract, targetRequestId, operatorId, workflowId, formId, formDataId, preservedRows, controlledExtras });
  return { fingerprint, patch: { formId, module: 'workflow' as const, dataDetails } };
}

export function runExpenseItineraryFill(action: 'direct' | 'prepare' | 'apply' | 'reconcile', raw: unknown,
  context: ExecutionContext, executionId?: string) {
  return runExpenseDraftPatch({
    operation: itineraryFillOperation, errorPrefix: 'OA_EXPENSE_ITINERARY', parse,
    digest(input, target, version) { return hashWriteInput({ contract, input, target, version }); },
    result(input, execution, readback, dryRun, observation?: { revision: string }) {
      return { targetRequestId: input.targetRequestId, execution, itinerarySaved: readback !== 'not-run', readback,
        revision: observation?.revision ?? null, preservedFieldsMatched: readback === 'live' ? true : null,
        rowCount: input.rows.length, businessComplete: false as const, dryRun };
    },
    async preflight(client, input, reconcile) {
      const target = requireTravelExpenseBinding(client.profile), operator = await verifyOaOperator(client);
      const read = async (editable: boolean) => readExpenseTargetSnapshot(await client.request({
        method: 'GET', path: detailPath, query: operator.query({ requestId: input.targetRequestId }),
      }, { preserveNumbers: true, signal: client.budget.signal }), input.targetRequestId, operator.operatorId, target, { requireEditable: editable });
      async function observe(snapshot: ExpenseTargetSnapshot, after: boolean) {
        const metadata = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId: target.formId });
        const actual = mappedFields.map(expected => metadata.fields.find(field => field.fieldId === expected.fieldId));
        if (metadata.formId !== target.formId || actual.some((field, index) => {
          const expected = mappedFields[index]!;
          return field?.deleted !== false || field.dataKey !== expected.dataKey || field.componentKey !== expected.componentKey ||
            field.subFormId !== expected.subFormId;
        })) throw new CliError('OA_EXPENSE_ITINERARY_METADATA_INVALID', 'The live itinerary components differ from the configured travel template.', { exitCode: 6 });
        const inspected = inspect(snapshot, input, after);
        return { fingerprint: hashWriteInput({ contract, target, fields: actual, cityCatalog: homeCityCatalogFingerprint,
          before: inspected.fingerprint }), data: { revision: snapshot.revision }, patch: inspected.patch };
      }
      const snapshot = await read(!reconcile);
      if (!reconcile && snapshot.revision !== input.expectedRevision) {
        throw new CliError('OA_EXPENSE_ITINERARY_REVISION_CHANGED', 'Read the current draft revision before preparing the itinerary update.', { exitCode: 6 });
      }
      const plan = await observe(snapshot, reconcile);
      if (!reconcile && plan.patch.dataDetails.length === 0) {
        throw new CliError('OA_EXPENSE_ITINERARY_ALREADY_FILLED', 'The requested itinerary fields are already present on the draft.', { exitCode: 6 });
      }
      return { ...plan, operator, async observe() { return observe(await read(true), true); } };
    },
  }, action, raw, context, executionId);
}
