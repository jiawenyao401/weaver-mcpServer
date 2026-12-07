import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaBudget, type OaClient, type OaInvocationContext } from './session.js';

export interface FormFieldsInput { formId: string }
export interface OaFormField {
  fieldId: string; dataKey: string | null; componentKey: string | null;
  required: boolean | null; deleted: boolean | null; subFormId: string | null;
}
export interface FormFieldsResult { formId: string; fields: OaFormField[] }

const idSchema = { type: 'string', pattern: '^[1-9][0-9]{0,127}$' };
export const oaFormFieldListSchema = {
  type: 'array', maxItems: 1000,
  items: {
    type: 'object', additionalProperties: false,
    required: ['fieldId', 'dataKey', 'componentKey', 'required', 'deleted', 'subFormId'],
    properties: {
      fieldId: idSchema,
      dataKey: { type: ['string', 'null'], maxLength: 128 },
      componentKey: { type: ['string', 'null'], maxLength: 128 },
      required: { type: ['boolean', 'null'] }, deleted: { type: ['boolean', 'null'] },
      subFormId: { anyOf: [idSchema, { const: '-1', type: 'string' }, { type: 'null' }] },
    },
  },
};

function invalid(): never {
  throw new CliError('OA_FORM_RESPONSE_INVALID', 'OA returned unsupported or inconsistent form-field metadata.', { exitCode: 6 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value;
}
function inputId(input: FormFieldsInput): string {
  if (!object(input) || Object.keys(input).length !== 1 || !isId(input.formId)) {
    throw new CliError('OA_FORM_INPUT_INVALID', 'Form fields input requires one canonical decimal form ID.', {
      exitCode: 2, hint: 'Inspect schema oa.workflow.fields.',
    });
  }
  return input.formId;
}
function identifier(value: unknown): string {
  if (!isId(value)) invalid();
  return value;
}
function subFormId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return value === '-1' ? value : identifier(value);
}
function text(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max * 2 || [...value].length > max) invalid();
  return value;
}
function boolean(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') invalid();
  return value;
}
function field(value: Record<string, unknown>): OaFormField {
  return { fieldId: identifier(value.id), dataKey: text(value.dataKey, 128), componentKey: text(value.componentKey, 128),
    required: boolean(value.required), deleted: boolean(value.delete), subFormId: subFormId(value.subFormId) };
}

// An omitted node-level policy is unknown. An explicitly protected field can never be a draft input.
function writeRestricted(field: Record<string, unknown>): boolean {
  const hasRestriction = (value: unknown) => value !== undefined && value !== null && value !== '' &&
    value !== false && value !== 0 && value !== '0' && value !== 'false';
  const explicitlyDenied = (value: unknown) => value === false || value === 0 || value === '0' || value === 'false';
  return [field.readOnly, field.readonly, field.hidden, field.formula, field.computed, field.calculated, field.complex]
    .some(hasRestriction) || [field.editable, field.writable, field.visible].some(explicitlyDenied);
}

/** Read the source-confirmed formFields response through one verified operator and shared deadline. */
export class OaFormReader {
  constructor(private readonly options: { request: OaClient['request']; operator: VerifiedOaOperator; budget: OaBudget }) {}

  #active(): void {
    this.options.budget.check();
    this.options.operator.query();
  }

  async fields(input: FormFieldsInput): Promise<FormFieldsResult> {
    return this.#read(input, field);
  }

  async fieldDescriptions(input: FormFieldsInput) {
    const label = (raw: unknown) => {
      const value = text(raw, 512);
      if (value && /[\u0000-\u001f\u007f-\u009f]/u.test(value)) invalid();
      return value?.trim() || null;
    };
    return this.#read(input, value => ({ ...field(value), name: label(value.title), sectionName: label(value.subFormTitle),
      writeRestricted: writeRestricted(value) }));
  }

  async #read<T extends OaFormField>(input: FormFieldsInput, project: (row: Record<string, unknown>) => T) {
    const formId = inputId(input);
    this.#active();
    let response: Record<string, unknown>;
    try {
      response = await this.options.request({ method: 'GET', path: '/workflow/v2/getFieldById',
        query: this.options.operator.query({ id: formId }) }, {
        signal: this.options.budget.signal, preserveNumbers: ['id', 'subFormId'],
      });
    } catch (failure) {
      if (failure instanceof CliError && failure.code === 'CANCELLED') this.options.budget.check();
      throw failure;
    }
    this.#active();
    if (!object(response) || !Array.isArray(response.formFields) || response.formFields.length > 1000) invalid();
    const fields = response.formFields.map((row: unknown) => {
      if (!object(row)) invalid();
      return project(row);
    });
    if (new Set(fields.map(item => item.fieldId)).size !== fields.length) invalid();
    this.#active();
    return { formId, fields };
  }
}

export async function readOaFormFields(input: FormFieldsInput, context: OaInvocationContext): Promise<FormFieldsResult> {
  const formId = inputId(input);
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    return new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId });
  }, { requireOperator: true });
}
