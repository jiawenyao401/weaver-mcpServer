import type { ErrorObject } from 'ajv';

const codes = ['INVALID_TYPE', 'MISSING_FIELD', 'UNEXPECTED_FIELD', 'INVALID_VALUE', 'INVALID_INVOICE_NUMBER',
  'INVALID_DATE', 'INVALID_AMOUNT', 'UNSUPPORTED_FILE_TYPE', 'MISSING_EVIDENCE', 'MISSING_FACT', 'UNKNOWN_KIND',
  'AMOUNT_MISMATCH', 'DUPLICATE_SOURCE', 'DUPLICATE_INVOICE', 'EVIDENCE_VALUE_MISMATCH', 'IMAGE_PAGE_INVALID'] as const;
const expectations = ['schema-defined-value', 'required-field', 'declared-fields-only', 'object', 'array', 'string', 'integer',
  'number', 'boolean', 'null', 'twenty-digit-invoice-number', 'calendar-date-yyyy-mm-dd', 'cny-two-decimal-amount',
  'original-pdf-or-faithful-pdf-conversion', 'absolute-original-pdf-path', 'at-least-one-evidence-quote', 'non-null-invoice-fact',
  'original-pdf-or-ofd', 'absolute-original-invoice-path', 'pdf-or-word-support-document',
  'unique-original-and-invoice', 'matching-source-evidence', 'net-plus-tax-equals-total', 'single-image-page',
  'supported-material-kind', 'bounded-input', 'valid-unicode', 'matching-source-digest', 'positive-claim-not-exceeding-face-total'] as const;
export interface InputIssue { path: string; code: typeof codes[number]; expected: typeof expectations[number] }
export interface InputIssueDetails { readonly issues: readonly Readonly<InputIssue>[]; readonly truncated: boolean }
const brands = new WeakSet<object>();
const pathPattern = /^(?:\/(?:[A-Za-z][A-Za-z0-9_-]{0,63}|0|[1-9][0-9]{0,3})){0,12}$/u;
export const inputIssueDetailsSchema = { type: 'object', additionalProperties: false, required: ['issues', 'truncated'], properties: {
  issues: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['path', 'code', 'expected'],
    properties: { path: { type: 'string', maxLength: 780, pattern: pathPattern.source }, code: { enum: [...codes] }, expected: { enum: [...expectations] } } } },
  truncated: { type: 'boolean' },
} };

/** Only this bounded, closed projection is eligible for public input-error details. Never pass values or raw AJV errors. */
export function makeInputIssues(issues: readonly InputIssue[], truncated = false): InputIssueDetails {
  const accepted: Readonly<InputIssue>[] = [], seen = new Set<string>();
  for (const issue of issues) {
    if (!pathPattern.test(issue.path) || !codes.includes(issue.code) || !expectations.includes(issue.expected)) continue;
    const key = `${issue.path}:${issue.code}:${issue.expected}`; if (seen.has(key)) continue;seen.add(key);
    if (accepted.length === 20) { truncated = true;break; }
    accepted.push(Object.freeze({ path: issue.path, code: issue.code, expected: issue.expected }));
  }
  const result = Object.freeze({ issues: Object.freeze(accepted), truncated });brands.add(result);return result;
}

/** Unbranded CliError.details (including lookalikes and accessors) never become a public payload. */
export function readInputIssues(details: unknown): InputIssueDetails | undefined {
  if (details === null || typeof details !== 'object' || !brands.has(details)) return undefined;
  const value = details as InputIssueDetails;
  return Object.freeze({ issues: Object.freeze(value.issues.map(issue => Object.freeze({ ...issue }))), truncated: value.truncated });
}

function propertyNames(schema: unknown, names = new Set<string>()): Set<string> {
  if (schema === null || typeof schema !== 'object') return names;
  if (Array.isArray(schema)) { for (const value of schema) propertyNames(value, names);return names; }
  const object = schema as Record<string, unknown>;
  if (object.properties && typeof object.properties === 'object') for (const key of Object.keys(object.properties)) names.add(key);
  for (const value of Object.values(object)) propertyNames(value, names);return names;
}
function safePath(raw: string, names: Set<string>): string {
  const safe: string[] = [];
  for (const token of raw.split('/').slice(1)) {
    const part = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (safe.length === 12 || !(names.has(part) || /^(?:0|[1-9][0-9]{0,3})$/u.test(part)) || !/^[A-Za-z0-9_-]{1,64}$/u.test(part)) break;
    safe.push(part);
  }
  return safe.length ? '/' + safe.join('/') : '';
}
function schemaValue(schema: unknown, pointer: string): unknown {
  let value = schema;
  for (const token of pointer.replace(/^#\/?/u, '').split('/')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[token.replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  return value;
}

/** Keep only schema-owned field names and bounded indices; caller-controlled property names and values are omitted. */
export function schemaInputIssues(errors: readonly ErrorObject[] | null | undefined, schema: unknown): InputIssueDetails {
  const names = propertyNames(schema), issues: InputIssue[] = [];
  for (const error of errors ?? []) {
    if (['oneOf', 'anyOf', 'if'].includes(error.keyword)) continue;
    let path = safePath(error.instancePath, names);
    if (error.keyword === 'required' && typeof error.params.missingProperty === 'string' && names.has(error.params.missingProperty))
      path = safePath(`${path}/${error.params.missingProperty}`, names);
    let code: InputIssue['code'] = 'INVALID_VALUE', expected: InputIssue['expected'] = 'schema-defined-value';
    if (error.keyword === 'required') { code = 'MISSING_FIELD';expected = 'required-field'; }
    else if (error.keyword === 'additionalProperties') { code = 'UNEXPECTED_FIELD';expected = 'declared-fields-only'; }
    else if (error.keyword === 'type') { code = 'INVALID_TYPE';if (expectations.includes(error.params.type)) expected = error.params.type; }
    if (/\/invoice\/number\/value$/u.test(path)) { code = 'INVALID_INVOICE_NUMBER';expected = 'twenty-digit-invoice-number'; }
    else if (/\/invoice\/date\/value$/u.test(path)) { code = 'INVALID_DATE';expected = 'calendar-date-yyyy-mm-dd'; }
    else if (/\/(?:netAmount|taxAmount|totalAmount)\/value$|\/claimedAmount$/u.test(path)) { code = 'INVALID_AMOUNT';expected = 'cny-two-decimal-amount'; }
    else if (/\/path$/u.test(path) && error.keyword === 'pattern' && String(schemaValue(schema, error.schemaPath)).includes('[pP][dD][fF]')) {
      code = 'UNSUPPORTED_FILE_TYPE';
      expected = String(schemaValue(schema, error.schemaPath)).includes('[dD][oO][cC]') ? 'pdf-or-word-support-document' : 'original-pdf-or-ofd';
    } else if (/\/evidence$/u.test(path) && error.keyword === 'minItems') { code = 'MISSING_EVIDENCE';expected = 'at-least-one-evidence-quote'; }
    issues.push({ path, code, expected });
  }
  // A rejected alternative's generic additional-properties error must not obscure the actual fact failure below it.
  const useful = issues.filter(issue => issue.code !== 'UNEXPECTED_FIELD' || !issues.some(other => other !== issue && other.path.startsWith(issue.path + '/') && other.code !== 'UNEXPECTED_FIELD'));
  return makeInputIssues(useful.length ? useful : [{ path: '', code: 'INVALID_VALUE', expected: 'schema-defined-value' }]);
}

export function inputIssueHint(details: InputIssueDetails): string | undefined {
  return details.issues.some(issue => issue.code === 'UNSUPPORTED_FILE_TYPE')
    ? 'Provide original PDF or OFD invoices and PDF or Word supporting documents.' : undefined;
}
