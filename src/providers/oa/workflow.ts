import { createHash } from 'node:crypto';
import type { OaConnectionConfig } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaBudget, type OaClient, type OaInvocationContext } from './session.js';
import { OaHttpError, type OaRequest } from './transport.js';
import { oaFormUrl, oaFormUrlSchema } from './form-url.js';
import { parseOaReturnedLink } from './returned-link.js';
import { OaFormReader } from './form.js';
import { blockedWorkflowMoneyFields, readGenericDraftReference } from './workflow-resolve-form.js';
import { inspectOaDraftState, isWorkflowTextarea, oaDraftAssessmentSchema, plainWorkflowMoney, readOaDraftRows,
  workflowScalarValue, workflowTextareaContent } from './workflow-draft-state.js';
import { normalizedWorkflowFieldValue, readWorkflowAttachmentValue, sameWorkflowFieldValue, workflowAttachmentValueSchema,
  type WorkflowAttachmentValue } from './workflow-field-value.js';

export interface TodoInput {
  page?: number; pageSize?: number; all?: boolean; maxPages?: number; maxItems?: number; cursor?: string; requestName?: string; workflowId?: string;
}
interface RequestSummary { requestId: string; requestName: string | null; workflowId: string | null }
export interface TodoItem extends RequestSummary {
  requestMark: string | null;
  creatorName: string | null;
  currentNodeNames: string[];
  receiveTime: string | null;
  pcUrl: string | null;
}
export interface TodoResult {
  items: TodoItem[];
  pagination: { page: number; pageSize: number; pagesRead: number; hasMore: false | null; nextCursor: string | null; truncated: boolean };
}
interface TodoCountInput {
  mergeShow?: boolean; disturbDataType?: number; workflowId?: string; requestName?: string; requestIds?: string[];
}
const decimalId = { type: 'string', pattern: '^[1-9][0-9]{0,127}$' };
const pageSchema = { type: 'integer', minimum: 1, maximum: 1000000 };
const pageSizeSchema = { type: 'integer', minimum: 1, maximum: 100 };
const nullableText = { type: ['string', 'null'] };
export const requestNameFilter = { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' };
interface RequestListInput { page?: number; pageSize?: number; workflowId?: string; requestName?: string }
function requestListCondition({ workflowId, requestName }: RequestListInput) {
  if (workflowId === undefined && requestName === undefined) return {};
  if (workflowId !== undefined && (typeof workflowId !== 'string' || !/^[1-9][0-9]{0,127}(?![\s\S])/u.test(workflowId))) inputError();
  if (requestName !== undefined && (typeof requestName !== 'string' || !requestName.trim() || [...requestName].length > 256)) inputError();
  return { condition: {
    ...(workflowId === undefined ? {} : { workflowid: workflowId, resultDataParam: { needSpecificWfIds: true } }),
    ...(requestName === undefined ? {} : { requestname: requestName }),
  } };
}
type RequestList = 'mine' | 'handled' | 'all';
interface RequestListItem extends RequestSummary { status: DetailResult['status']; formUrl: string | null }
interface RequestListResult { page: number; pageSize: number; total: string | null; hasMore: boolean | null; items: RequestListItem[] }
export const workflowMinePath = '/api/workflow/list/paService/v1/getMyWorkflowRequestList';
const listPaths = {
  mine: workflowMinePath,
  handled: '/api/workflow/list/paService/v1/getHandledWorkflowRequestList',
  all: '/api/workflow/list/paService/v1/getAllWorkflowRequestList',
};
export const workflowListInputSchema = {
  type: 'object', additionalProperties: false, properties: { page: pageSchema, pageSize: pageSizeSchema, workflowId: decimalId, requestName: requestNameFilter },
};
export const workflowListOutputSchema = {
  type: 'object', additionalProperties: false, required: ['page', 'pageSize', 'total', 'hasMore', 'items'],
  properties: { page: pageSchema, pageSize: pageSizeSchema, total: nullableText, hasMore: { type: ['boolean', 'null'] },
    items: { type: 'array', maxItems: 100, items: {
      type: 'object', additionalProperties: false, required: ['requestId', 'requestName', 'workflowId', 'status', 'formUrl'],
      properties: { requestId: decimalId, requestName: nullableText, workflowId: { anyOf: [decimalId, { type: 'null' }] }, formUrl: oaFormUrlSchema,
        status: { type: 'object', additionalProperties: false, required: ['code', 'label'], properties: { code: nullableText, label: nullableText } } },
    } } },
};
interface LogPageInput { requestId: string; page?: number; pageSize?: number }
export const workflowLogPageInputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId'],
  properties: { requestId: decimalId, page: pageSchema, pageSize: pageSizeSchema },
};
export const workflowLogPageOutputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'items', 'page', 'pageSize', 'hasMore'],
  properties: { requestId: decimalId, page: pageSchema, pageSize: pageSizeSchema, hasMore: { type: ['boolean', 'null'] },
    items: { type: 'array', maxItems: 100, items: {
      type: 'object', additionalProperties: false, required: ['id', 'stepName', 'commentType', 'commentName', 'userId', 'addTime', 'content'],
      properties: { id: decimalId, stepName: nullableText, commentType: nullableText, commentName: nullableText,
        userId: { anyOf: [decimalId, { type: 'null' }] }, addTime: nullableText, content: nullableText },
    } },
  },
};
interface DraftCandidateFacts { workflowId: string; formId: string; fields: { fieldId: string; value: string | WorkflowAttachmentValue }[] }
interface DraftInspectInput { requestId: string; expected?: DraftCandidateFacts }
export const workflowDraftInspectInputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId'], properties: { requestId: decimalId, expected: {
    type: 'object', additionalProperties: false, required: ['workflowId', 'formId', 'fields'],
    properties: { workflowId: decimalId, formId: decimalId, fields: { type: 'array', minItems: 1, maxItems: 32,
      items: { type: 'object', additionalProperties: false, required: ['fieldId', 'value'],
        properties: { fieldId: decimalId, value: { anyOf: [{ type: 'string', minLength: 1, maxLength: 4096, pattern: '\\S' }, workflowAttachmentValueSchema] } } } } },
  } },
};
export const workflowDraftInspectOutputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'formUrl', 'draftAssessment'],
  properties: { requestId: decimalId, formUrl: oaFormUrlSchema, draftAssessment: { anyOf: [oaDraftAssessmentSchema, { type: 'null' }] },
    candidateCheck: { type: 'object', additionalProperties: false, required: ['status', 'executionLinked'],
      properties: { status: { enum: ['facts-match', 'facts-differ', 'unverified'] }, executionLinked: { const: false } } } },
};
export const todoCountInputSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    mergeShow: { type: 'boolean' }, disturbDataType: { type: 'integer', minimum: 0, maximum: 2 },
    workflowId: decimalId, requestName: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
    requestIds: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: decimalId },
  },
};
export const todoCountOutputSchema = {
  type: 'object', additionalProperties: false, required: ['count'],
  properties: { count: { type: 'string', pattern: '^(0|[1-9][0-9]{0,127})$' } },
};
export const coreDetailInputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId'],
  properties: { requestId: decimalId, includeLogs: { type: 'boolean' }, logLimit: { type: 'integer', minimum: 1, maximum: 100 } },
  if: { properties: { logLimit: {} }, required: ['logLimit'] },
  then: { properties: { includeLogs: { const: true } }, required: ['includeLogs'] },
};
interface CoreDetailInput { requestId: string; includeLogs?: boolean; logLimit?: number }
interface RequestLog { id: string; logType: string | null; userId: string | null; operateDatetime: string | null; remark: string | null }
export const oaCoreDetailLogsSchema = {
  anyOf: [{ type: 'null' }, { type: 'array', maxItems: 100, items: {
    type: 'object', additionalProperties: false, required: ['id', 'logType', 'userId', 'operateDatetime', 'remark'],
    properties: { id: decimalId, logType: { type: ['string', 'null'] }, userId: { anyOf: [decimalId, { type: 'null' }] },
      operateDatetime: { type: ['string', 'null'] }, remark: { type: ['string', 'null'] } },
  } }],
};
type Scalar = string | boolean | null;
interface DetailField {
  detailId: string | null; rowId: string | null; fieldId: string | null; subFormId: string | null;
  dataIndex: number | null; dataKey: string | null; title: string | null; type: string | null;
  content: Scalar; options: { optionId: string | null; content: Scalar; type: string | null }[];
}
export interface DetailResult extends RequestSummary {
  status: { code: string | null; label: string | null };
  formData: { dataDetails: DetailField[] } | null;
}

function inputError(): never {
  throw new CliError('OA_WORKFLOW_INPUT_INVALID', 'Workflow input does not match the supported read contract.', {
    exitCode: 2, hint: 'Use huaqing schema with the workflow operation ID.',
  });
}
function invalid(): never {
  throw new CliError('OA_WORKFLOW_RESPONSE_INVALID', 'OA returned an unsupported or inconsistent workflow response.', { exitCode: 6 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function createInvalid(): never {
  throw new CliError('OA_EXPENSE_CREATE_RESPONSE_INVALID', 'OA did not return one consistent request ID.', { exitCode: 6 });
}

/** Called after transport success validation; here message.requestId is a created business ID. */
export function parseCreatedRequestId(value: unknown): string {
  if (!object(value) || (value.message !== undefined && value.message !== null && !object(value.message))) createInvalid();
  const ids: unknown[] = [];
  if (Object.hasOwn(value, 'requestId')) ids.push(value.requestId);
  if (object(value.message) && Object.hasOwn(value.message, 'requestId')) ids.push(value.message.requestId);
  if (ids.length === 0 || !ids.every(id => typeof id === 'string' && /^[1-9][0-9]{0,127}$/u.exec(id)?.[0] === id) || new Set(ids).size !== 1) createInvalid();
  return ids[0] as string;
}

export const saveOaWorkflowFormPath = '/api/workflow/core/paService/v1/saveFormData';

export async function readOaCreatableWorkflows(client: OaClient, operator: VerifiedOaOperator, wfpCode: 0 | 1): Promise<unknown> {
  const response = await client.request({ method: 'POST', path: '/api/workflow/list/paService/v1/getCreateWorkflowList',
    json: operator.json({ wfpCode, loadOfsFlow: 0 }) }, { signal: client.budget.signal, preserveNumbers: true });
  return response.data;
}

/** Check initiation access to one exact team workflow. The configured form pair is attested separately. */
export async function isOaTeamWorkflowCreatable(client: OaClient, operator: VerifiedOaOperator, target: { workflowId: string; formId: string }): Promise<boolean> {
  const entries = await readOaCreatableWorkflows(client, operator, 1);
  const matches = Array.isArray(entries) ? entries.filter((entry: unknown): entry is Record<string, unknown> =>
    object(entry) && entry.id === target.workflowId) : [];
  const match = matches[0];
  return matches.length === 1 && match !== undefined && (match.curAccountCreateAble === undefined || match.curAccountCreateAble === true) &&
    (match.formId == null || match.formId === target.formId);
}

function isOaWorkflowReference(connection: OaConnectionConfig, requestId: string): boolean {
  return connection.travelExpense?.bindingRequestId === requestId || connection.homeTravelExpense?.bindingRequestId === requestId ||
    connection.travelApplication?.bindingRequestId === requestId ||
    connection.workflowApprovals?.some(policy => policy.bindingRequestId === requestId) === true ||
    connection.workflowDrafts?.some(policy => policy.bindingRequestId === requestId) === true;
}

/** References establish template identity and cannot be targets of new workflow writes. */
export function assertOaWorkflowWriteTarget(connection: OaConnectionConfig, requestId: string): void {
  if (isOaWorkflowReference(connection, requestId)) {
    throw new CliError('OA_WORKFLOW_REFERENCE_TARGET', 'The selected request is configured as a read-only workflow template reference.', {
      exitCode: 6, hint: 'Use the verified ID of a newly created draft or an existing draft explicitly selected for this task.',
    });
  }
}

export async function createOaWorkflowDraft(client: OaClient, operator: VerifiedOaOperator, workflowId: string, formData: unknown,
  verifyCreatePermission?: true): Promise<string> {
  client.budget.check();
  const result = await client.request({ method: 'POST', path: '/api/workflow/core/paService/v1/doCreateRequest',
    json: operator.json({ workflowId, isnextflow: 0, isNewFormData: true, ...(verifyCreatePermission ? { isVerifyPer: 1 } : {}), formData }) },
  { signal: client.budget.signal, preserveNumbers: true });
  return parseCreatedRequestId(result);
}

export async function saveOaWorkflowForm(client: OaClient, operator: VerifiedOaOperator, requestId: string, formData: unknown): Promise<void> {
  client.budget.check();
  const exactId = (JSON as JSON & { rawJSON(text: string): object }).rawJSON(requestId);
  await client.request({ method: 'POST', path: saveOaWorkflowFormPath, json: operator.json({ requestId: exactId, formData }) },
    { signal: client.budget.signal, preserveNumbers: true });
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function identifier(value: unknown): string {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || text.length < 1 || text.length > 128 || text[0] === '0' || /[^0-9]/u.test(text)) invalid();
  return text;
}
function optionalId(value: unknown): string | null { return value === undefined || value === null ? null : identifier(value); }
function reference(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  const result = text(value, 128);
  if (result !== null && (!result.length || result.trim() !== result || /[\u0000-\u001f\u007f]/u.test(result))) invalid();
  return result;
}
function text(value: unknown, max = 4096): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}
function pendingNodeNames(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) invalid();
  const names = new Set<string>();
  for (const node of value) {
    if (!object(node)) invalid();
    const name = text(node.nodeName)?.trim();
    if (name) names.add(name);
  }
  return [...names];
}
function scalar(value: unknown): Scalar {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value;
  // Detail requests preserve every JSON number's original text, including decimal amounts.
  return text(value, 65536);
}
function optionalObject(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!object(value)) invalid();
  return value;
}
function compatibleId(first: unknown, second: unknown): string | null {
  const a = optionalId(first), b = optionalId(second);
  if (a !== null && b !== null && a !== b) invalid();
  return a ?? b;
}
function compatibleText(first: unknown, second: unknown): string | null {
  const a = text(first), b = text(second);
  if (a !== null && b !== null && a !== b) invalid();
  return a ?? b;
}
function compatibleReference(first: unknown, second: unknown): string | null {
  const a = reference(first), b = reference(second);
  if (a !== null && b !== null && a !== b) invalid();
  return a ?? b;
}
function field(row: unknown, core = false): DetailField {
  if (!object(row)) invalid();
  const formField = optionalObject(row.formField);
  const subForm = optionalObject(row.subForm);
  const options = row.dataOptions === undefined || row.dataOptions === null ? []
    : Array.isArray(row.dataOptions) ? row.dataOptions : [row.dataOptions];
  if (options.length > 1000) invalid();
  let index: number | null = null;
  if (row.dataIndex !== undefined && row.dataIndex !== null) {
    const value = typeof row.dataIndex === 'string' && row.dataIndex.length > 0 && row.dataIndex[0] !== '0' &&
      !/[^0-9]/u.test(row.dataIndex) ? Number(row.dataIndex) : row.dataIndex;
    if (!integer(value, 1, Number.MAX_SAFE_INTEGER)) invalid();
    index = value;
  }
  const type = text(formField?.type ?? (core ? formField?.componentKey : undefined));
  return {
    detailId: reference(row.id), rowId: reference(row.rowId),
    fieldId: compatibleReference(formField?.id, row.fieldId), subFormId: compatibleReference(subForm?.id, row.subFormId),
    dataIndex: index, dataKey: text(formField?.dataKey), title: text(formField?.title),
    type, content: isWorkflowTextarea(type) ? workflowTextareaContent(row) ?? null : scalar(row.content), options: options.map(option => {
      if (!object(option)) invalid();
      return { optionId: reference(option.optionId), content: scalar(option.content), type: text(option.type) };
    }),
  };
}

/** Bounded workflow reads, continuation and safe retry policy live behind the same CLI/API interface. */
export class OaWorkflowReader {
  constructor(private readonly options: {
    request: OaClient['request']; operator: VerifiedOaOperator; budget: OaBudget; contextKey: string;
  }) {}

  #active(): void {
    this.options.budget.check();
    this.options.operator.query();
  }

  async #read(request: () => OaRequest, preserveNumbers = false): Promise<Record<string, unknown>> {
    const { budget } = this.options;
    for (let attempt = 0; ; attempt++) {
      this.#active();
      try {
        const result = await this.options.request(request(), { signal: budget.signal, preserveNumbers });
        this.#active();
        return result;
      } catch (failure) {
        // Never replay authentication, permission, protocol, cancellation or uncertain failures.
        if (!(failure instanceof OaHttpError) || !failure.transient || attempt >= 2) throw failure;
        this.#active();
        const delay = Math.max(100 * 2 ** attempt, failure.retryAfterMs ?? 0);
        if (delay >= budget.at - performance.now()) throw failure;
        await budget.wait(() => new Promise<void>(resolve => {
          const timer = setTimeout(finish, delay);
          function finish() { clearTimeout(timer); budget.signal.removeEventListener('abort', finish); resolve(); }
          budget.signal.addEventListener('abort', finish, { once: true });
        }));
      }
    }
  }

  async todo(input: TodoInput = {}): Promise<TodoResult> {
    if (!object(input) || Object.keys(input).some(key => !['page', 'pageSize', 'all', 'maxPages', 'maxItems', 'cursor', 'requestName', 'workflowId'].includes(key))) inputError();
    if (input.all !== undefined && typeof input.all !== 'boolean') inputError();
    if (input.all !== true && (input.maxPages !== undefined || input.maxItems !== undefined)) inputError();
    const filter = requestListCondition(input);
    const condition = { ...filter.condition, resultDataParam: { ...filter.condition?.resultDataParam, needCurrentNode: true } };
    const context = filter.condition === undefined ? this.options.contextKey
      : createHash('sha256').update(JSON.stringify([this.options.contextKey, filter.condition])).digest('hex');
    let page = input.page ?? 1, pageSize = input.pageSize ?? 20;
    const maxPages = input.all ? input.maxPages ?? 10 : 1;
    const maxItems = input.maxItems ?? 1000;
    if (input.cursor !== undefined) {
      if (input.page !== undefined || input.pageSize !== undefined || typeof input.cursor !== 'string' ||
          input.cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(input.cursor)) inputError();
      let cursor: unknown;
      try { cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')); } catch { inputError(); }
      if (!object(cursor) || Object.keys(cursor).sort().join(',') !== 'context,page,pageSize,v' ||
          cursor.v !== 1 || cursor.context !== context) {
        throw new CliError('OA_WORKFLOW_CURSOR_INVALID', 'The continuation cursor does not match this OA connection, operator and request filters.', {
          exitCode: 2, hint: 'Start a new query using the intended profile.',
        });
      }
      page = cursor.page as number; pageSize = cursor.pageSize as number;
    }
    if (!integer(page, 1, 1_000_000) || !integer(pageSize, 1, 100) ||
        !integer(maxPages, 1, 100) || !integer(maxItems, pageSize, 10000)) inputError();
    const start = page;
    const items: TodoItem[] = [];
    const seen = new Set<string>();
    let pagesRead = 0, bytes = 0;
    for (;;) {
      const response = await this.#read(() => ({ method: 'POST', path: '/api/workflow/list/paService/v1/getToDoWorkflowRequestList',
        json: this.options.operator.json({ pageNo: page, pageSize, condition }) }), true);
      if (!Array.isArray(response.data) || response.data.length > pageSize) invalid();
      for (const value of response.data) {
        if (!object(value)) invalid();
        const item: TodoItem = {
          requestId: identifier(compatibleId(value.requestId, value.requestid)),
          requestName: compatibleText(value.requestName, value.requestname),
          workflowId: compatibleId(value.workflowId, value.workflowid),
          requestMark: text(value.requestMark)?.trim() || null,
          creatorName: text(value.creatorName)?.trim() || null,
          currentNodeNames: pendingNodeNames(value.currentNodeInfo),
          receiveTime: text(value.receiveTime)?.trim() || null,
          pcUrl: value.pcUrl == null || (typeof value.pcUrl === 'string' && !value.pcUrl.trim())
            ? null : parseOaReturnedLink(value.pcUrl, { allowRootRelative: true }),
        };
        if (input.workflowId !== undefined && item.workflowId !== input.workflowId) invalid();
        if (seen.has(item.requestId)) throw new CliError('OA_WORKFLOW_PAGE_CHANGED', 'The workflow pages contain repeated request IDs.', {
          exitCode: 6, hint: 'Start a new query; the live OA list may have changed.',
        });
        seen.add(item.requestId);
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > 8 * 1024 * 1024) throw new CliError('OA_WORKFLOW_LIMIT_EXCEEDED', 'The workflow result exceeds the output size limit.', { exitCode: 6 });
        items.push(item);
      }
      pagesRead++;
      this.#active();
      if (response.data.length < pageSize) {
        return { items, pagination: { page: start, pageSize, pagesRead, hasMore: false, nextCursor: null, truncated: false } };
      }
      if (page >= 1_000_000) throw new CliError('OA_WORKFLOW_LIMIT_EXCEEDED', 'The workflow page range was exceeded.', { exitCode: 6 });
      page++;
      if (pagesRead >= maxPages || items.length + pageSize > maxItems) {
        return { items, pagination: { page: start, pageSize, pagesRead, hasMore: null, nextCursor: Buffer.from(JSON.stringify({ v: 1, context, page, pageSize })).toString('base64url'), truncated: true } };
      }
    }
  }

  async todoCount(input: TodoCountInput = {}): Promise<{ count: string }> {
    if (!object(input) || Object.keys(input).some(key => !Object.hasOwn(todoCountInputSchema.properties, key))) inputError();
    const { mergeShow, disturbDataType, workflowId, requestName, requestIds } = input;
    const validId = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value;
    if ((mergeShow !== undefined && typeof mergeShow !== 'boolean') ||
        (disturbDataType !== undefined && !integer(disturbDataType, 0, 2)) || (workflowId !== undefined && !validId(workflowId)) ||
        (requestName !== undefined && (typeof requestName !== 'string' || !requestName.trim() || [...requestName].length > 256)) ||
        (requestIds !== undefined && (!Array.isArray(requestIds) || !integer(requestIds.length, 1, 100) ||
          !requestIds.every(validId) || new Set(requestIds).size !== requestIds.length))) inputError();
    const condition = {
      ...(workflowId === undefined ? {} : { workflowid: workflowId }),
      ...(requestName === undefined ? {} : { requestname: requestName }),
      ...(requestIds === undefined ? {} : { requestIds }),
    };
    const response = await this.#read(() => ({ method: 'POST', path: '/api/workflow/list/paService/v1/getToDoWorkflowRequestCount',
      json: this.options.operator.json({ ...(mergeShow === undefined ? {} : { mergeShow }),
        ...(disturbDataType === undefined ? {} : { disturbDataType }), ...(Object.keys(condition).length ? { condition } : {}) }) }), true);
    const count = object(response.data) ? response.data.count : null;
    if (typeof count !== 'string' || /^(?:0|[1-9][0-9]{0,127})$/u.exec(count)?.[0] !== count) invalid();
    return { count };
  }

  async requestList(kind: RequestList, input: RequestListInput, connection: OaConnectionConfig): Promise<RequestListResult> {
    const { page = 1, pageSize = 20, workflowId } = input;
    if (!integer(page, 1, pageSchema.maximum) || !integer(pageSize, 1, pageSizeSchema.maximum)) inputError();
    const filter = requestListCondition(input);
    const { operator } = this.options;
    const response = await this.#read(() => ({ method: 'POST', path: listPaths[kind], json: operator.json({
      pageNo: page, pageSize, mergeShow: false, ...filter,
    }) }), true);
    if (!Array.isArray(response.data) || response.data.length > pageSize) invalid();
    const seen = new Set<string>();
    const items: RequestListItem[] = response.data.map(row => {
      if (!object(row)) invalid();
      const requestId = compatibleId(row.requestId, row.requestid), flowId = compatibleId(row.workflowId, row.workflowid);
      if (requestId === null || seen.has(requestId) || (workflowId !== undefined && flowId !== workflowId) ||
          (kind === 'mine' && row.creatorId != null && identifier(row.creatorId) !== operator.operatorId)) invalid();
      seen.add(requestId);
      const raw = row.flowStatus;
      const status = object(raw) ? { code: text(raw.code, 32), label: text(raw.desc, 256) }
        : typeof raw === 'string' && /^(?:-99|0|[1-9][0-9]{0,31})(?![\s\S])/u.test(raw)
          ? { code: raw, label: null } : { code: null, label: text(raw, 256) };
      return { requestId, workflowId: flowId, requestName: compatibleText(row.requestName, row.requestname), status,
        formUrl: oaFormUrl(connection, requestId) };
    });
    const message = optionalObject(response.message);
    const totals = [response.total, response.totalCount, message?.total, message?.totalCount]
      .filter(value => value != null);
    if (totals.some(value => typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,127})(?![\s\S])/u.test(value)) ||
        new Set(totals).size > 1) invalid();
    const total = (totals[0] ?? null) as string | null;
    const position = (page - 1) * pageSize + items.length;
    if (total !== null && (items.length > 0 && BigInt(total) < position ||
        items.length < pageSize && BigInt(total) > position)) invalid();
    const hasMore = total === null ? (items.length < pageSize ? false : null) : BigInt(total) > position;
    return { items, page, pageSize, total, hasMore };
  }

  async requestLogs({ requestId, page = 1, pageSize = 10 }: LogPageInput) {
    if (typeof requestId !== 'string' || !/^[1-9][0-9]{0,127}(?![\s\S])/u.test(requestId) ||
        !integer(page, 1, pageSchema.maximum) || !integer(pageSize, 1, pageSizeSchema.maximum)) inputError();
    // The tenant skips visible opinions when pageNumber > 1 is paired with a custom pageSize.
    // Read complete native pages at the documented default and project the public page locally.
    const nativeSize = 10;
    const start = (page - 1) * pageSize;
    const end = start + pageSize;
    const ids = new Set<string>();
    const items = [];
    for (let native = Math.floor(start / nativeSize); native * nativeSize < end; native++) {
      const response = await this.#read(() => ({ method: 'GET', path: '/api/workflow/core/paService/v1/getRequestLog',
        query: this.options.operator.query({ requestId, otherParams: JSON.stringify({ pageNumber: native + 1, pageSize: nativeSize }) }),
      }), true);
      if (!Array.isArray(response.data) || response.data.length > nativeSize) invalid();
      for (const [index, row] of response.data.entries()) {
        if (!object(row) || identifier(row.targetId) !== requestId) invalid();
        const id = identifier(row.id);
        if (ids.has(id)) invalid();
        ids.add(id);
        const position = native * nativeSize + index;
        if (position >= start && position < end) {
          items.push({ id, stepName: text(row.stepName, 1024), commentType: text(row.commentType, 128), commentName: text(row.commentName, 256),
            userId: optionalId(optionalObject(row.commentor)?.id), addTime: text(row.addTime, 128), content: text(row.content, 65536) });
        }
      }
      if (response.data.length < nativeSize) break;
    }
    return { requestId, page, pageSize, hasMore: items.length === pageSize ? null : false, items };
  }

  async detail(input: { requestId: string }): Promise<DetailResult> {
    if (!object(input) || Object.keys(input).length !== 1 || typeof input.requestId !== 'string') inputError();
    let requestId: string;
    try { requestId = identifier(input.requestId); } catch { inputError(); }
    const response = await this.#read(() => ({ method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
      query: this.options.operator.query({ requestId }) }), true);
    return this.#detailResult(response, requestId);
  }

  async draftInspect({ requestId, expected }: DraftInspectInput, connection: OaConnectionConfig) {
    if (expected && new Set(expected.fields.map(field => field.fieldId)).size !== expected.fields.length) inputError();
    const { operator } = this.options;
    const response = await this.#read(() => ({ method: 'GET', path: '/api/fna/workflow/core/paService/v1/getWorkflowRequest',
      query: operator.query({ requestId }) }), true);
    if (!object(response.data)) invalid();
    const base = optionalObject(response.data.workflowBaseInfo);
    if (compatibleId(base?.requestId, response.data.requestId) !== requestId) invalid();
    const draft = inspectOaDraftState(response, { requestId, operatorId: operator.operatorId });
    const reference = isOaWorkflowReference(connection, requestId);
    const candidateCheck = expected ? { candidateCheck: { status: !draft || reference ? 'unverified' :
      await this.#compareDraftFacts(draft, expected, connection), executionLinked: false as const } } : {};
    if (!draft) return { requestId, formUrl: null, draftAssessment: null, ...candidateCheck };
    const { workflowId, formId, continuation } = draft;
    return { requestId, formUrl: oaFormUrl(connection, requestId),
      draftAssessment: { workflowId, formId, continuation: reference ? 'blocked' : continuation }, ...candidateCheck };
  }

  async #compareDraftFacts(draft: NonNullable<ReturnType<typeof inspectOaDraftState>>, expected: DraftCandidateFacts, connection: OaConnectionConfig) {
    if (draft.workflowId !== expected.workflowId || draft.formId !== expected.formId) return 'facts-differ';
    const { fields } = await new OaFormReader(this.options).fields({ formId: draft.formId });
    const definitions = new Map(fields.map(field => [field.fieldId, field]));
    const rows = readOaDraftRows(draft.form, draft.rows, new Map(fields.map(field => [field.fieldId, field.subFormId])), invalid);
    const main = new Map(rows.filter(row => row.subFormId === '-1').map(row => [row.fieldId, row.row]));
    const money = expected.fields.map(field => field.fieldId).filter(id => definitions.get(id)?.componentKey === 'Money');
    if (money.length) {
      const policy = connection.workflowDrafts?.find(template => template.workflowId === draft.workflowId);
      if (policy && policy.formId !== draft.formId) return 'unverified';
      const reference = policy ? await readGenericDraftReference(this.options, this.options.operator, policy) : null;
      if ((await blockedWorkflowMoneyFields(this.options, this.options.operator, draft, money, fields, reference)).size) return 'unverified';
    }
    for (const { fieldId, value } of expected.fields) {
      const definition = definitions.get(fieldId), row = main.get(fieldId);
      if (!definition || definition.subFormId !== '-1' || definition.deleted !== false) return 'unverified';
      if (typeof value !== 'string') {
        const wanted = normalizedWorkflowFieldValue(definition.componentKey, value);
        const observed = readWorkflowAttachmentValue(row);
        if (!wanted || observed === undefined) return 'unverified';
        if (!sameWorkflowFieldValue(wanted, observed)) return 'facts-differ';
        continue;
      }
      if (definition.componentKey === 'Money' && !plainWorkflowMoney(row)) return 'unverified';
      const wanted = workflowScalarValue(definition.componentKey, value);
      if (wanted === null || row?.dataOptions != null && (!Array.isArray(row.dataOptions) || row.dataOptions.length)) return 'unverified';
      const textarea = isWorkflowTextarea(definition.componentKey);
      const content = textarea ? workflowTextareaContent(row) : row?.content;
      if (textarea && content === undefined) return 'unverified';
      if (content == null || content === '') return 'facts-differ';
      const observed = typeof content === 'string' ? workflowScalarValue(definition.componentKey, content, true) : null;
      if (observed === null) return 'unverified';
      if (observed !== wanted) return 'facts-differ';
    }
    return 'facts-match';
  }

  async coreDetail(input: CoreDetailInput): Promise<DetailResult & { logs: RequestLog[] | null }> {
    if (!object(input) || Object.keys(input).some(key => !Object.hasOwn(coreDetailInputSchema.properties, key)) ||
        typeof input.requestId !== 'string' || (input.includeLogs !== undefined && typeof input.includeLogs !== 'boolean') ||
        (input.logLimit !== undefined && (input.includeLogs !== true || !integer(input.logLimit, 1, 100)))) inputError();
    let requestId: string;
    try { requestId = identifier(input.requestId); } catch { inputError(); }
    const logLimit = input.logLimit ?? 50;
    const response = await this.#read(() => ({ method: 'GET', path: '/api/workflow/core/paService/v1/getWorkflowRequest',
      query: this.options.operator.query({ requestId, isGetRequestLog: String(input.includeLogs === true),
        ...(input.includeLogs === true ? { pageSize: String(logLimit) } : {}) }) }), true);
    const result = this.#detailResult(response, requestId, true);
    if (!input.includeLogs) return { ...result, logs: null };
    const logs = (response.data as Record<string, unknown>).workflowRequestLogs;
    if (!Array.isArray(logs) || logs.length > logLimit) invalid();
    const projected = logs.map((row: unknown): RequestLog => {
      if (!object(row) || identifier(row.requestId) !== requestId ||
          (row.workflowId != null && result.workflowId != null && identifier(row.workflowId) !== result.workflowId)) invalid();
      return { id: identifier(row.id), logType: text(row.logType, 128), userId: row.userId === '0' ? null : optionalId(row.userId),
        operateDatetime: text(row.operateDatetime, 128), remark: text(row.remark, 65536) };
    });
    if (new Set(projected.map(row => row.id)).size !== projected.length) invalid();
    return { ...result, logs: projected };
  }

  #detailResult(response: Record<string, unknown>, requestId: string, core = false): DetailResult {
    if (!object(response.data)) invalid();
    const data = response.data;
    const base = optionalObject(data.workflowBaseInfo);
    if (compatibleId(base?.requestId, data.requestId) !== requestId) invalid();
    const rawStatus = base?.flowStatus;
    const status = object(rawStatus) ? { code: text(rawStatus.code), label: text(rawStatus.desc) }
      : { code: null, label: text(rawStatus) };
    const rawForm = optionalObject(data.formData);
    let formData: DetailResult['formData'] = null;
    if (rawForm?.dataDetails !== undefined) {
      if (!Array.isArray(rawForm.dataDetails) || rawForm.dataDetails.length > 1000) invalid();
      formData = { dataDetails: rawForm.dataDetails.map(row => field(row, core)) };
    }
    const result: DetailResult = { requestId, workflowId: optionalId(base?.workflowId), requestName: text(base?.requestName), status, formData };
    this.#active();
    return result;
  }
}

async function workflow<T>(context: OaInvocationContext,
  run: (reader: OaWorkflowReader, client: OaClient, operator: VerifiedOaOperator) => Promise<T>): Promise<T> {
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const contextKey = createHash('sha256').update(JSON.stringify(['oa.workflow.todo:v1', client.profile.binding,
      client.profile.contextHash, client.scope, operator.operatorId])).digest('hex');
    return run(new OaWorkflowReader({ request: client.request, budget: client.budget, operator, contextKey }), client, operator);
  }, { requireOperator: true });
}

export function runOaWorkflowTodo(input: TodoInput, context: OaInvocationContext): Promise<TodoResult> {
  return workflow(context, reader => reader.todo(input));
}
export function runOaWorkflowTodoCount(input: TodoCountInput, context: OaInvocationContext) {
  return workflow(context, reader => reader.todoCount(input));
}
export function runOaWorkflowRequestList(kind: RequestList, input: RequestListInput, context: OaInvocationContext): Promise<RequestListResult> {
  return workflow(context, (reader, client) => reader.requestList(kind, input, client.profile.connection));
}
export function runOaWorkflowRequestLogs(input: LogPageInput, context: OaInvocationContext) {
  return workflow(context, reader => reader.requestLogs(input));
}
export function runOaWorkflowDraftInspect(input: DraftInspectInput, context: OaInvocationContext) {
  return workflow(context, (reader, client) => reader.draftInspect(input, client.profile.connection));
}
export function runOaWorkflowDetail(input: { requestId: string }, context: OaInvocationContext): Promise<DetailResult> {
  return workflow(context, reader => reader.detail(input));
}
export function runOaWorkflowCoreDetail(input: CoreDetailInput, context: OaInvocationContext) {
  return workflow(context, reader => reader.coreDetail(input));
}

export interface OaDoctorResult {
  provider: 'oa'; profile: string; connection: string; operatorId: string;
  remoteVerified: true; permissionsVerified: false;
  probe: { operation: 'oa.workflow.todo'; page: 1; pageSize: 1; checkedAt: number };
}

/** An explicit live probe reports only this invocation's result, never employee or workflow contents. */
export async function runOaDoctor(context: OaInvocationContext): Promise<OaDoctorResult> {
  try {
    return await workflow(context, async (reader, client, operator) => {
      await reader.todo({ page: 1, pageSize: 1 });
      client.budget.check();
      operator.query();
      return { provider: 'oa', profile: client.profile.profile, connection: client.profile.connectionId,
        operatorId: operator.operatorId, remoteVerified: true, permissionsVerified: false,
        probe: { operation: 'oa.workflow.todo', page: 1, pageSize: 1, checkedAt: Date.now() } };
    });
  } catch (failure) {
    if (!(failure instanceof CliError) || failure.hint !== undefined) throw failure;
    const hints: Record<string, string> = {
      OA_AUTH_FAILED: 'Inspect auth status and the configured application credentials. Explicit auth login can establish a new session.',
      OA_PERMISSION_DENIED: 'Ask the OA administrator to verify application access to personnel and todo reads for the configured operator.',
      OA_OPERATOR_NOT_FOUND: 'Confirm the configured queryEmployee.id with the OA administrator; do not substitute an A username.',
      OA_OPERATOR_AMBIGUOUS: 'Ask the OA administrator to resolve duplicate personnel records before repeating verification.',
      OA_OPERATOR_ID_INVALID: 'Check the OA personnel response contract and the configured queryEmployee.id.',
      OA_PERSON_RESPONSE_INVALID: 'Check the OA personnel response contract; verification requires complete, uniquely identified records.',
      OA_PERSON_PAGINATION_INCOMPLETE: 'Check the OA personnel pagination contract before repeating the live probe.',
      OA_PERSON_LIMIT_EXCEEDED: 'Ask the OA administrator to narrow the personnel result for the configured employee ID.',
      OA_HTTP_ERROR: 'Check the configured OA endpoint, network and service availability, then explicitly repeat the live probe.',
      OA_RATE_LIMITED: 'Wait for the OA rate limit to clear before explicitly repeating the live probe.',
      OA_TIMEOUT: 'Check OA response time and network availability; repeat the live probe with an appropriate --timeout.',
      OA_PROTOCOL_ERROR: 'Verify this deployment matches the documented OA response contract; do not treat this result as a successful probe.',
      OA_WORKFLOW_RESPONSE_INVALID: 'Check the todo endpoint response against the OA contract; a malformed response does not prove access.',
      OA_BUSINESS_ERROR: 'Ask the OA administrator to check this application and operator against the requested read endpoint.',
    };
    const hint = hints[failure.code];
    if (!hint) throw failure;
    throw new CliError(failure.code, failure.message, { exitCode: failure.exitCode, retryable: failure.retryable, hint });
  }
}
