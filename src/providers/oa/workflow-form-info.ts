import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaInvocationContext } from './session.js';

export const workflowFormInfoPath = '/api/workflow/pathdef/openapi/getFormInfo';
const idPattern = /^[1-9][0-9]{0,127}(?![\s\S])/u;
const idSchema = { type: 'string', pattern: idPattern.source };
const flagSchema = { type: 'boolean' };
const sectionLimit = 1000;
const flags = ['needMainFormInfo', 'needDetailFormInfo', 'needMainFieldInfo', 'needDetailFieldInfo'] as const;
type Input = { workflowId: string } & Partial<Record<typeof flags[number], boolean>>;

export const workflowFormInfoInputSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId'],
  properties: { workflowId: idSchema, needMainFormInfo: flagSchema, needDetailFormInfo: flagSchema,
    needMainFieldInfo: flagSchema, needDetailFieldInfo: flagSchema },
};
const labelSchema = { type: 'string', minLength: 1, maxLength: 512 };
const optionalLabelSchema = { type: ['string', 'null'], maxLength: 512 };
const optionalIdSchema = { anyOf: [idSchema, { type: 'null' }] };
const optionalFlagSchema = { type: ['boolean', 'null'] };

function section(properties: Record<string, unknown>) {
  return { anyOf: [{ type: 'null' }, { type: 'array', maxItems: sectionLimit, items: {
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
  } }] };
}

const fieldSection = section({ fieldId: idSchema, formId: idSchema, subFormId: optionalIdSchema, name: labelSchema,
  label: optionalLabelSchema, fieldType: labelSchema, nativeType: labelSchema, dataKey: optionalLabelSchema,
  required: optionalFlagSchema, deleted: optionalFlagSchema });
export const workflowFormInfoOutputSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'mainForms', 'detailForms', 'mainFields', 'detailFields'],
  properties: { workflowId: idSchema,
    mainForms: section({ formId: idSchema, name: labelSchema, state: optionalLabelSchema, formType: optionalLabelSchema, module: optionalLabelSchema }),
    detailForms: section({ subFormId: idSchema, formId: idSchema, name: labelSchema }), mainFields: fieldSection, detailFields: fieldSection,
  },
};
const validate = new Ajv({ strict: true, ownProperties: true }).compile<Input>(workflowFormInfoInputSchema);

function invalidInput(): never {
  throw new CliError('OA_WORKFLOW_FORM_INFO_INPUT_INVALID', 'Provide an exact workflow ID and request at least one form information section.', { exitCode: 2 });
}
function invalid(): never {
  throw new CliError('OA_WORKFLOW_FORM_INFO_RESPONSE_INVALID', 'OA returned missing or inconsistent workflow form information.', { exitCode: 6 });
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) invalid();
  return value;
}
function label(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 1024 || [...value].length > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) invalid();
  return value;
}
function requiredLabel(value: unknown): string {
  const result = label(value);
  if (!result?.trim()) invalid();
  return result;
}
function boolean(value: unknown): boolean | null {
  if (value == null) return null;
  if (typeof value !== 'boolean') invalid();
  return value;
}
function rows<T>(requested: boolean, value: unknown, parse: (row: Record<string, unknown>) => T): T[] | null {
  if (!requested) return null;
  if (!Array.isArray(value) || value.length > sectionLimit) invalid();
  return value.map(row => parse(object(row)));
}
function field(row: Record<string, unknown>, detail: boolean) {
  const markedDetail = boolean(row.detail);
  if (markedDetail !== null && markedDetail !== detail) invalid();
  if (!detail && row.detailTableId != null && row.detailTableId !== '-1') invalid();
  const other = row.otherParams == null ? null : object(row.otherParams);
  return { fieldId: id(row.id), formId: id(row.formId), subFormId: detail ? id(row.detailTableId) : null,
    name: requiredLabel(row.name), label: label(row.fieldLabel), fieldType: requiredLabel(row.fieldType),
    nativeType: requiredLabel(row.nativeType), dataKey: label(other?.dataKey), required: boolean(row.required), deleted: boolean(row.delete) };
}

/** Read OA's direct workflow-to-form metadata endpoint using the currently verified operator. */
export async function readOaWorkflowFormInfo(input: unknown, context: OaInvocationContext) {
  if (!validate(input)) invalidInput();
  const all = flags.every(flag => input[flag] === undefined);
  const request = {
    workflowId: input.workflowId, needMainFormInfo: all || input.needMainFormInfo === true,
    needDetailFormInfo: all || input.needDetailFormInfo === true, needMainFieldInfo: all || input.needMainFieldInfo === true,
    needDetailFieldInfo: all || input.needDetailFieldInfo === true,
  };
  if (!flags.some(flag => request[flag])) invalidInput();
  return withOaClient(context, async client => readWorkflowFormInfoSections(client, await verifyOaOperator(client), request), { requireOperator: true });
}

function requestFormInfo(client: Pick<OaClient, 'request' | 'budget'>, operator: VerifiedOaOperator, request: Required<Input>) {
  // The documented JSON example carries both identifiers as exact decimal strings.
  return client.request({ method: 'POST', path: workflowFormInfoPath, json: { ...operator.query(), ...request } },
    { signal: client.budget.signal, preserveNumbers: ['id', 'mainFormId', 'formId', 'detailTableId'] });
}

export async function readPlainWorkflowMoneyIds(client: Pick<OaClient, 'request' | 'budget'>, operator: VerifiedOaOperator,
  target: { workflowId: string; formId: string }) {
  const reply = await requestFormInfo(client, operator, { workflowId: target.workflowId, needMainFieldInfo: true,
    needMainFormInfo: false, needDetailFormInfo: false, needDetailFieldInfo: false });
  const fields = rows(true, reply.mainFieldList, row => ({ field: field(row, false), complex: boolean(row.complex) }))!;
  if (new Set(fields.map(({ field }) => field.fieldId)).size !== fields.length) invalid();
  return new Set(fields.filter(({ field, complex }) => field.formId === target.formId && field.deleted === false &&
    field.fieldType === 'Money' && field.nativeType === 'Money' && complex !== true).map(({ field }) => field.fieldId));
}

export async function readWorkflowFormInfoSections(client: Pick<OaClient, 'request' | 'budget'>, operator: VerifiedOaOperator, request: Required<Input>) {
  const reply = await requestFormInfo(client, operator, request);
  const mainForms = rows(request.needMainFormInfo, reply.mainFormList, row => ({
    formId: id(row.id), name: requiredLabel(row.name), state: label(row.state), formType: label(row.formType), module: label(row.module),
  }));
  const detailForms = rows(request.needDetailFormInfo, reply.subFormList, row => ({
    subFormId: id(row.id), formId: id(row.mainFormId), name: requiredLabel(row.title),
  }));
  const mainFields = rows(request.needMainFieldInfo, reply.mainFieldList, row => field(row, false));
  const detailFields = rows(request.needDetailFieldInfo, reply.detailFieldList, row => field(row, true));
  const mainIds = new Set(mainForms?.map(form => form.formId));
  const detailIds = new Map(detailForms?.map(form => [form.subFormId, form.formId]));
  const fields = [...(mainFields ?? []), ...(detailFields ?? [])];
  if ((mainForms !== null && mainIds.size !== mainForms.length) || (detailForms !== null && detailIds.size !== detailForms.length) ||
      new Set(fields.map(field => field.fieldId)).size !== fields.length ||
      (mainForms !== null && [...(detailForms ?? []), ...fields].some(row => !mainIds.has(row.formId))) ||
      (detailForms !== null && detailFields?.some(row => row.subFormId === null || detailIds.get(row.subFormId) !== row.formId))) invalid();
  client.budget.check();
  operator.query();
  return { workflowId: request.workflowId, mainForms, detailForms, mainFields, detailFields };
}

/** Multiple disabled revisions may accompany the one active workflow definition. */
export async function readEnabledWorkflowForm(client: OaClient, operator: VerifiedOaOperator, workflowId: string) {
  const { mainForms } = await readWorkflowFormInfoSections(client, operator, { workflowId, needMainFormInfo: true,
    needMainFieldInfo: false, needDetailFieldInfo: false, needDetailFormInfo: false });
  const forms = mainForms ?? [];
  const enabled = forms.filter(form => form.module === 'workflow' && form.state === '启用');
  const unknown = forms.some(form => !form.module || form.module === 'workflow' && !form.state);
  const formId = !unknown && enabled.length === 1 ? enabled[0]!.formId : null;
  return { formId, hasDefinitions: forms.length > 0 };
}

export async function enabledOaWorkflowFormId(client: OaClient, operator: VerifiedOaOperator, workflowId: string): Promise<string | null> {
  return (await readEnabledWorkflowForm(client, operator, workflowId)).formId;
}
