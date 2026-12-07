import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator } from './identity.js';
import { parseOaReturnedLink } from './returned-link.js';
import { withOaClient, type OaInvocationContext } from './session.js';

const maxIds = 10;
const idPattern = /^[1-9][0-9]{0,18}(?![\s\S])/u;
const approvalId = { type: 'string', pattern: idPattern.source };
const optionalId = { anyOf: [approvalId, { type: 'null' }] };
const optionalText = { type: ['string', 'null'] };
const returnedUrl = { type: 'string', minLength: 1, maxLength: 16384 };
const pageNumber = { type: 'integer', minimum: 1, maximum: 1000000 };
const pageSize = { type: 'integer', minimum: 1, maximum: 200 };
export const oaApprovalDataListInputSchema = {
  type: 'object', additionalProperties: false, required: ['formId'],
  properties: { formId: approvalId, page: pageNumber, pageSize },
};
export const oaApprovalDataListOutputSchema = {
  type: 'object', additionalProperties: false, required: ['formId', 'page', 'pageSize', 'nextPage', 'items'],
  properties: { formId: approvalId, page: pageNumber, pageSize, nextPage: { anyOf: [pageNumber, { type: 'null' }] },
    items: { type: 'array', maxItems: 200, items: { type: 'object', additionalProperties: false,
      required: ['approvalDataId', 'requestName', 'deleted'], properties: {
        approvalDataId: approvalId, requestName: optionalText, deleted: { type: ['boolean', 'null'] },
      } } } },
};
const formDataProperties = {
  formDataId: optionalId, name: optionalText, createTime: optionalText, module: optionalText, dataStatus: optionalText,
  dataDetails: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'string' }, { type: 'null' }] },
};

export const oaApprovalDataGetInputSchema = {
  type: 'object', additionalProperties: false, required: ['approvalDataId'], properties: { approvalDataId: approvalId },
};
export const oaApprovalDataBatchInputSchema = {
  type: 'object', additionalProperties: false, required: ['approvalDataIds'],
  properties: { approvalDataIds: { type: 'array', minItems: 1, maxItems: maxIds, uniqueItems: true, items: approvalId } },
};

export const oaApprovalDataGetOutputSchema = {
  type: 'object', additionalProperties: false, required: ['approvalDataId', 'formId', 'requestName', 'statusType', 'formData', 'fileDownloadUrls'],
  properties: {
    approvalDataId: approvalId, formId: approvalId, requestName: optionalText, statusType: optionalText,
    formData: { anyOf: [{ type: 'object', additionalProperties: false, required: Object.keys(formDataProperties),
      properties: formDataProperties }, { type: 'null' }] },
    fileDownloadUrls: { type: 'object', additionalProperties: returnedUrl },
    multipleFileDownloadUrls: { type: 'object', additionalProperties: { type: 'array', minItems: 2, items: returnedUrl } },
  },
};
export const oaApprovalDataBatchOutputSchema = {
  type: 'object', additionalProperties: false, required: ['items', 'missingApprovalDataIds'],
  properties: {
    items: { type: 'array', maxItems: maxIds, items: oaApprovalDataGetOutputSchema },
    missingApprovalDataIds: { type: 'array', maxItems: maxIds, uniqueItems: true, items: approvalId },
  },
};

const ajv = new Ajv({ strict: true, ownProperties: true });
const validateList = ajv.compile<{ formId: string; page?: number; pageSize?: number }>(oaApprovalDataListInputSchema);
const validateGet = ajv.compile<{ approvalDataId: string }>(oaApprovalDataGetInputSchema);
const validateBatch = ajv.compile<{ approvalDataIds: string[] }>(oaApprovalDataBatchInputSchema);

function isLongId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value) && BigInt(value) <= 9223372036854775807n;
}
function invalidInput(): never {
  throw new CliError('OA_WORKFLOW_APPROVAL_DATA_INPUT_INVALID', 'Provide one approval data ID or one to ten distinct approval data IDs as positive decimal Long strings.', { exitCode: 2 });
}
function invalidResponse(): never {
  throw new CliError('OA_WORKFLOW_APPROVAL_DATA_RESPONSE_INVALID', 'OA returned unsupported or inconsistent approval data.', { exitCode: 6 });
}
function id(value: unknown): string {
  if (!isLongId(value)) invalidResponse();
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}
function text(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') invalidResponse();
  return value;
}
function details(value: unknown) {
  if (value == null) return null;
  return typeof value === 'string' ? value : object(value);
}

function approvalData(value: unknown) {
  const record = object(value);
  const request = object(record.flowRequest);
  const data = record.formData == null ? null : object(record.formData);
  const fields = new Map<string, string[]>();
  for (const source of [record.fileDownload_Urls, data?.fileDownload_Urls]) {
    if (source == null) continue;
    for (const [name, url] of Object.entries(object(source))) {
      // OA includes empty link maps for fields with no downloadable file.
      if (url !== null && typeof url === 'object' && !Array.isArray(url) && Object.keys(url).length === 0) continue;
      // OA encodes multiple attachment URLs from a single form field as comma-separated absolute URLs.
      const links = (typeof url === 'string' ? url.split(/,(?=[a-z][a-z0-9+.-]*:\/\/)/iu) : [url]).map(link => parseOaReturnedLink(link));
      const previous = fields.get(name);
      if (previous && (previous.length !== links.length || previous.some((link, index) => link !== links[index]))) invalidResponse();
      fields.set(name, links);
    }
  }
  return {
    approvalDataId: id(request.id),
    formId: id(request.formId),
    requestName: text(request.name),
    statusType: text(request.statusType),
    formData: data === null ? null : {
      formDataId: data.id == null ? null : id(data.id), name: text(data.name), createTime: text(data.createTime),
      module: text(data.module), dataStatus: text(data.dataStatus), dataDetails: details(data.dataDetails),
    },
    fileDownloadUrls: Object.fromEntries(Array.from(fields, ([key, urls]) => [key, urls[0]!])),
    ...(Array.from(fields.values()).some(urls => urls.length > 1)
      ? { multipleFileDownloadUrls: Object.fromEntries([...fields].filter(([, urls]) => urls.length > 1)) } : {}),
  };
}

export async function runOaApprovalDataList(input: unknown, context: OaInvocationContext) {
  if (!validateList(input) || !isLongId(input.formId)) throw new CliError('OA_WORKFLOW_APPROVAL_DATA_INPUT_INVALID',
    'Provide a form ID, a one-based page and a page size between 1 and 200.', { exitCode: 2 });
  const { formId, page = 1, pageSize = 20 } = input;
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const reply = await client.request({ method: 'GET', path: '/workflow/v2/getAllById',
      query: operator.query({ id: formId, pageNo: String(page), pageSize: String(pageSize) }),
    }, { preserveNumbers: true });
    operator.query();
    if (!Array.isArray(reply.requests) || reply.requests.length > pageSize ||
      String(reply.pageNo) !== String(page) || String(reply.pageSize) !== String(pageSize)) invalidResponse();
    let nextPage: number | null = null;
    if (reply.nextPage != null && reply.nextPage !== '0' && reply.nextPage !== '-1') {
      if (String(reply.nextPage) !== String(page + 1) || page >= pageNumber.maximum) invalidResponse();
      nextPage = page + 1;
    }
    const ids = new Set<string>();
    const items = reply.requests.map(value => {
      const row = object(value), approvalDataId = id(row.id);
      if (ids.has(approvalDataId) || (row.formId != null && row.formId !== formId)) invalidResponse();
      ids.add(approvalDataId);
      let deleted: boolean | null = null;
      if (row.delete === true || row.delete === 'true') deleted = true;
      else if (row.delete === false || row.delete === 'false') deleted = false;
      else if (row.delete != null) invalidResponse();
      return { approvalDataId, requestName: text(row.name), deleted };
    });
    return { formId, page, pageSize, nextPage, items };
  }, { requireOperator: true });
}

export async function runOaApprovalDataGet(input: unknown, context: OaInvocationContext) {
  if (!validateGet(input) || !isLongId(input.approvalDataId)) invalidInput();
  const { approvalDataId } = input;
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const reply = await client.request({
      method: 'GET', path: '/workflow/v2/getInfoByID', query: operator.query({ id: approvalDataId }),
    }, { preserveNumbers: true });
    operator.query();
    const result = approvalData(reply);
    if (result.approvalDataId !== approvalDataId) invalidResponse();
    return result;
  }, { requireOperator: true });
}

export async function runOaApprovalDataBatch(input: unknown, context: OaInvocationContext) {
  if (!validateBatch(input) || !input.approvalDataIds.every(isLongId)) invalidInput();
  const ids = [...input.approvalDataIds];
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    // The vendor expects a comma-separated query parameter on this POST.
    const reply = await client.request({
      method: 'POST', path: '/workflow/v2/queryFlowInfoByFlowIds', query: operator.query({ flowIds: ids.join(',') }),
    }, { preserveNumbers: true });
    operator.query();
    if (!Array.isArray(reply.flowInfos) || reply.flowInfos.length > ids.length) invalidResponse();
    const missing = new Set(ids);
    const byId = new Map<string, ReturnType<typeof approvalData>>();
    for (const entry of reply.flowInfos) {
      const result = approvalData(entry);
      if (!missing.delete(result.approvalDataId)) invalidResponse();
      byId.set(result.approvalDataId, result);
    }
    return { items: ids.flatMap(approvalDataId => byId.get(approvalDataId) ?? []), missingApprovalDataIds: [...missing] };
  }, { requireOperator: true });
}
