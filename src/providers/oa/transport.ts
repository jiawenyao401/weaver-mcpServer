import { CliError, withUpstreamError, type UpstreamStage } from '../../runtime/errors.js';
import { isPrivateHttpUrl } from '../../runtime/http-policy.js';
import { rejectOaSessionEcho } from './returned-link.js';
import { oaDocumentExtension, oaDocumentMediaTypes, oaInvoiceExtension, oaInvoiceMediaTypes } from './attachment-format.js';

export interface OaTransportOptions {
  baseUrl: string;
  environment: 'test' | 'production';
  allowPrivateHttp?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  rejectUnsafeIntegers?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface OaRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string>;
  json?: Record<string, unknown>;
  /** Internal ordinary-document upload contract, never arbitrary multipart fields or headers. */
  multipart?: OaDocumentMultipart | OaInvoiceMultipart;
  /** Internal invoice OpenAPI reads only; never a caller-supplied header bag. */
  tenantKey?: string;
  /** Closed personal-file channel contract; credentials are injected by the runtime. */
  invoiceSave?: OaInvoiceSave;
  /** Closed OA invoice authenticity check; not arbitrary credential-bearing JSON. */
  invoiceVerify?: OaInvoiceVerify;
}

export interface OaInvoiceVerify { tenantKey: string; userid: string; infoId: string }

export interface OaInvoiceMultipart {
  kind: 'oa-invoice'; tenantKey: string; name: string; userid: string; file: Blob;
}
export interface OaInvoiceSave {
  tenantKey: string; userid: string; imageIndex: string; fileType: string; ocrMap: string; isSave: 0 | 1;
}

export interface OaDocumentMultipart {
  kind: 'oa-document';
  tenantKey: string;
  name: string;
  userid: string;
  file: Blob;
}

export const MAX_OA_ATTACHMENT_BYTES = 16 * 1024 * 1024;

export function isOaAttachmentName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value !== '.' && value !== '..' &&
    Buffer.byteLength(value, 'utf8') <= 255 && Buffer.from(value, 'utf8').toString('utf8') === value && !/[\\/\p{Cc}]/u.test(value);
}

export function isOaTenantKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\u0021-\u007e]{1,1024}$/u.exec(value)?.[0] === value;
}

export interface OaCallOptions {
  signal?: AbortSignal;
  rejectUnsafeIntegers?: boolean;
  /** Preserve all numeric lexemes, or only named properties while retaining other number types. */
  preserveNumbers?: boolean | readonly string[];
}

/** Internal read-retry classification; this does not authorize replay or change the public error. */
export class OaHttpError extends CliError {
  declare readonly transient: boolean;
  declare readonly retryAfterMs?: number;

  constructor(code: string, message: string, options: { exitCode: number; transient: boolean; retryAfterMs?: number }) {
    super(code, message, { exitCode: options.exitCode, retryable: false });
    Object.defineProperty(this, 'transient', { value: options.transient });
    if (options.retryAfterMs !== undefined) Object.defineProperty(this, 'retryAfterMs', { value: options.retryAfterMs });
  }
}

type AuthAction = 'authorize' | 'token' | 'refresh';
type Acknowledgement<T> = { value?: T };
const timeoutReason = Symbol('oa deadline');
const credentialKey = /^(?:accesstoken|acesstoken|refreshtoken|appkey|appsecret|authorization)$/;
const transientHttpStatuses = new Set([408, 429, 500, 502, 503, 504]);
const workflowFormInfoPath = '/api/workflow/pathdef/openapi/getFormInfo';
const linkBearingPaths = new Set(['/workflow/v2/getInfoByID', '/workflow/v2/queryFlowInfoByFlowIds', '/api/file/online/getFilePreviewUrl',
  '/api/workflow/list/paService/v1/getToDoWorkflowRequestList']);

export function isOaFileId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}(?![\s\S])/u.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function isOaFileModule(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?![\s\S])/u.test(value);
}

function retryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  value = value.trim();
  if (/^[0-9]+$/.test(value)) {
    const milliseconds = Number(value) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : Number.MAX_SAFE_INTEGER;
  }
  let canonical = value;
  const obsolete = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), ([0-9]{2})-([A-Z][a-z]{2})-([0-9]{2}) ([0-9]{2}:[0-9]{2}:[0-9]{2}) GMT$/.exec(value);
  if (obsolete) {
    let year = Math.floor(new Date(now).getUTCFullYear() / 100) * 100 + Number(obsolete[4]);
    const format = () => `${obsolete[1]!.slice(0, 3)}, ${obsolete[2]} ${obsolete[3]} ${year} ${obsolete[5]} GMT`;
    const future = new Date(now);
    future.setUTCFullYear(future.getUTCFullYear() + 50);
    if (Date.parse(format()) > future.getTime()) year -= 100;
    canonical = format();
  }
  const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ 0-9][0-9]) ([0-9]{2}:[0-9]{2}:[0-9]{2}) ([0-9]{4})$/.exec(value);
  if (asctime) canonical = `${asctime[1]}, ${asctime[3]!.trim().padStart(2, '0')} ${asctime[2]} ${asctime[5]} ${asctime[4]} GMT`;
  if (!/^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), [0-9]{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(canonical)) return undefined;
  const timestamp = Date.parse(canonical);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== canonical) return undefined;
  const milliseconds = Math.max(0, timestamp - now);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function invalid(): never {
  throw new CliError('OA_REQUEST_INVALID', 'OA request configuration is invalid.', { exitCode: 2 });
}
function protocol(): never {
  throw new CliError('OA_PROTOCOL_ERROR', 'OA returned an unsupported or incomplete response.', { exitCode: 6 });
}
function aborted(signal: AbortSignal): CliError {
  return signal.reason === timeoutReason
    ? new CliError('OA_TIMEOUT', 'The OA request deadline was exceeded.', { exitCode: 5 })
    : new CliError('CANCELLED', 'The OA request was cancelled.', { exitCode: 130 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isOaCredential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

/** Only endpoint paths within the configured OpenAPI prefix are accepted. */
function validPath(path: string): boolean {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\;?#\s]/.test(path)) return false;
  return path.split('/').every(segment => {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return false; }
    return decoded !== '.' && decoded !== '..' && !/[\\/%;?#\u0000-\u0020\u007f]/.test(decoded);
  });
}

function makeBase(options: OaTransportOptions): string {
  try {
    if (!['test', 'production'].includes(options.environment) || typeof options.baseUrl !== 'string' ||
        (options.allowPrivateHttp !== undefined && typeof options.allowPrivateHttp !== 'boolean') ||
        !/^https?:\/\/[^/]+(?:\/[^?#]*)?$/.test(options.baseUrl) || /[\\\s]/.test(options.baseUrl)) invalid();
    const url = new URL(options.baseUrl);
    const path = options.baseUrl.slice(options.baseUrl.indexOf('://') + 3).replace(/^[^/]+/, '') || '/';
    const local = options.environment === 'test' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const privateHttp = options.allowPrivateHttp === true && isPrivateHttpUrl(options.baseUrl, url);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || privateHttp))) || !validPath(path)) invalid();
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch { invalid(); }
}

function fieldsQuery(fields: Record<string, string>, business: boolean): URLSearchParams {
  if (!object(fields)) invalid();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || (business && reserved(key))) invalid();
    query.append(key, value);
  }
  return query;
}
function reserved(key: string): boolean {
  return credentialKey.test(key.replaceAll('_', '').toLowerCase());
}
function encodeJson(value: Record<string, unknown>, business: boolean): string {
  if (!object(value)) invalid();
  try {
    return JSON.stringify(value, (key: string, item: unknown) => {
      if ((business && reserved(key)) || typeof item === 'bigint' || typeof item === 'function' ||
          typeof item === 'symbol' || item === undefined ||
          (typeof item === 'number' && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item))))) invalid();
      return item;
    });
  } catch { invalid(); }
}

function documentBody(request: OaRequest): { body: FormData; tenantKey: string } {
  const fields = request.multipart;
  if (request.method !== 'POST' || request.path !== '/api/file/v2/common/upload' || request.json !== undefined || request.invoiceSave !== undefined || request.invoiceVerify !== undefined ||
      Object.keys(request.query ?? {}).length !== 0 || !object(fields) ||
      Object.keys(fields).length !== 5 || !['kind', 'tenantKey', 'name', 'userid', 'file'].every(key => Object.hasOwn(fields, key)) ||
      fields.kind !== 'oa-document' || !isOaTenantKey(fields.tenantKey) || !isOaAttachmentName(fields.name) ||
      typeof fields.userid !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(fields.userid)?.[0] !== fields.userid ||
      !(fields.file instanceof Blob) || fields.file.size < 1 || fields.file.size > MAX_OA_ATTACHMENT_BYTES) invalid();
  const extension = oaDocumentExtension(fields.name);
  if (!extension || fields.file.type !== oaDocumentMediaTypes[extension]) invalid();
  const body = new FormData();
  body.append('module', 'document');
  body.append('name', fields.name);
  body.append('userid', fields.userid);
  body.append('file', fields.file, fields.name);
  return { body, tenantKey: fields.tenantKey };
}

function invoiceFile(request: OaRequest): OaInvoiceMultipart {
  const fields = request.multipart;
  if (request.method !== 'POST' || request.path !== '/api/inc/file/v1/uploadFileSpilit' || request.json !== undefined ||
    request.invoiceSave !== undefined || request.invoiceVerify !== undefined || Object.keys(request.query ?? {}).length !== 0 || !object(fields) ||
    Object.keys(fields).length !== 5 || !['kind', 'tenantKey', 'name', 'userid', 'file'].every(key => Object.hasOwn(fields, key)) ||
    fields.kind !== 'oa-invoice' || !isOaTenantKey(fields.tenantKey) || !isOaAttachmentName(fields.name) ||
    typeof fields.userid !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(fields.userid)?.[0] !== fields.userid ||
    !(fields.file instanceof Blob) || fields.file.size < 1 || fields.file.size > MAX_OA_ATTACHMENT_BYTES) invalid();
  const extension = oaInvoiceExtension(fields.name);
  if (!extension || fields.file.type !== oaInvoiceMediaTypes[extension]) invalid();
  return { ...fields };
}
function invoiceSaveFields(request: OaRequest): OaInvoiceSave {
  const fields = request.invoiceSave;
  if (request.method !== 'POST' || request.path !== '/api/inc/biz/v1/ocr' || request.json !== undefined ||
    request.multipart !== undefined || request.invoiceVerify !== undefined || Object.keys(request.query ?? {}).length !== 0 || !object(fields) ||
    Object.keys(fields).length !== 6 || !['tenantKey', 'userid', 'imageIndex', 'fileType', 'ocrMap', 'isSave'].every(key => Object.hasOwn(fields, key)) ||
    !isOaTenantKey(fields.tenantKey) || typeof fields.userid !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(fields.userid)?.[0] !== fields.userid ||
    typeof fields.imageIndex !== 'string' || /^[A-Za-z0-9._:-]{1,256}$/u.exec(fields.imageIndex)?.[0] !== fields.imageIndex ||
    typeof fields.fileType !== 'string' || /^(?:pdf|ofd|png|jpg|jpeg)$/iu.exec(fields.fileType)?.[0] !== fields.fileType ||
    typeof fields.ocrMap !== 'string' || !fields.ocrMap.length || Buffer.byteLength(fields.ocrMap) > 1024 * 1024 ||
    (fields.isSave !== 0 && fields.isSave !== 1)) invalid();
  return { ...fields };
}

function invoiceVerifyFields(request: OaRequest): OaInvoiceVerify {
  const fields = request.invoiceVerify;
  if (request.method !== 'POST' || request.path !== '/sapi/inc/biz/v1/valid' || request.json !== undefined ||
    request.multipart !== undefined || request.invoiceSave !== undefined || Object.keys(request.query ?? {}).length !== 0 ||
    !object(fields) || Object.keys(fields).length !== 3 || !['tenantKey', 'userid', 'infoId'].every(key => Object.hasOwn(fields, key)) ||
    !isOaTenantKey(fields.tenantKey) || typeof fields.userid !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(fields.userid)?.[0] !== fields.userid ||
    typeof fields.infoId !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(fields.infoId)?.[0] !== fields.infoId) invalid();
  return { ...fields };
}

type NumericMarkers = WeakMap<object, { errcode?: number; code?: number }>;

function decodeJson(text: string, rejectUnsafeIntegers: boolean, preserveNumbers: boolean | readonly string[]): {
  body: Record<string, unknown>; numericMarkers: NumericMarkers;
} {
  try {
    const numericMarkers: NumericMarkers = new WeakMap();
    const body: unknown = JSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
      if (typeof value !== 'number') return value;
      if (!Number.isFinite(value)) protocol();
      if (value === 0 && context?.source && /[1-9]/.test(context.source.split(/[eE]/)[0]!)) protocol();
      // Reviver source is available on the pinned Node 24 runtime, before number rounding.
      const unsafe = !Number.isSafeInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER;
      if (unsafe && rejectUnsafeIntegers) protocol();
      if (preserveNumbers === true || (Array.isArray(preserveNumbers) && preserveNumbers.includes(key))) {
        if (context?.source === undefined) protocol();
        if (key === 'errcode' || key === 'code') numericMarkers.set(this, { ...numericMarkers.get(this), [key]: value });
        return context.source;
      }
      // Selective callers need to distinguish numeric metadata from actual text.
      if (Array.isArray(preserveNumbers)) return value;
      if (unsafe && (!context?.source || !/^-?(?:0|[1-9][0-9]*)$/.test(context.source))) protocol();
      return unsafe ? context!.source : value;
    });
    if (!object(body)) protocol();
    return { body, numericMarkers };
  } catch { protocol(); }
}

export function invoiceAdmissionRejection(code: unknown) {
  switch (code) {
    case '1686': return 'OA_INVOICE_ALREADY_ADDED';
    case '1705': return 'OA_INVOICE_DUPLICATE';
    case '2059':
    case '2069': return 'OA_INVOICE_POLICY_REJECTED';
  }
}

function checkBusinessResult(body: Record<string, unknown>, auth: boolean, numericMarkers: NumericMarkers, invoiceRecognition = false, invoiceVerification = false, stage: UpstreamStage = 'oa-business', fieldOptions = false): void {
  const markers: unknown[] = [];
  if (Object.hasOwn(body, 'errcode')) markers.push(numericMarkers.get(body)?.errcode ?? body.errcode);
  if (object(body.message) && Object.hasOwn(body.message, 'errcode')) markers.push(numericMarkers.get(body.message)?.errcode ?? body.message.errcode);
  if (markers.length === 0) protocol();
  const codes = markers.map(value => {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value) return value;
    return protocol();
  });
  if (codes.some(code => code !== codes[0])) protocol();
  if (codes[0] !== '0' && !(fieldOptions && codes[0] === '200')) {
    if (!auth && invoiceVerification && ['1674', '6022', '6028'].includes(codes[0]!)) {
      throw withUpstreamError(new CliError(codes[0] === '1674' ? 'OA_INVOICE_VERIFICATION_NOT_APPLICABLE' : 'OA_INVOICE_VERIFICATION_QUOTA',
        'OA did not establish invoice authenticity. Do not replay or treat this as a valid invoice.', { exitCode: 6 }), codes[0], stage);
    }
    const rejection = !auth && invoiceRecognition ? invoiceAdmissionRejection(codes[0]) : undefined;
    if (rejection) {
      throw withUpstreamError(new CliError(rejection,
        'OA rejected invoice admission. Do not replay the write or change the operator.', { exitCode: 6 }), codes[0], stage);
    }
    throw withUpstreamError(new CliError(auth ? 'OA_AUTH_FAILED' : 'OA_BUSINESS_ERROR',
      auth ? 'OA rejected application authentication.' : 'OA rejected the business request.', { exitCode: auth ? 3 : 6 }), codes[0], stage);
  }
}

function usesWorkflowNodeEnvelope(method: string, path: string): boolean {
  return method === 'GET' && (path === '/api/workflow/core/paService/v1/rightMenu' || path === '/api/workflow/core/paService/v1/getRejectNodes') || method === 'POST' &&
    (path === '/api/workflow/core/paService/v1/batchVerifyMustField' || path === '/api/workflow/core/paService/v1/getSubmitShowNodes' ||
      path === '/api/workflow/core/paService/v1/canFlowNextNode' || path === '/api/workflow/core/paService/v1/getSelectFlowNodeInfos');
}

function checkWorkflowNodeResult(body: Record<string, unknown>, markers: NumericMarkers): void {
  const code = markers.get(body)?.code ?? body.code;
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) protocol();
  if (code !== 200 && body.status === false && body.fail === true) {
    throw withUpstreamError(new CliError('OA_BUSINESS_ERROR', 'OA rejected this workflow node query.', { exitCode: 6 }), code, 'oa-business');
  }
  if (code !== 200 || body.status !== true || body.fail !== false || !object(body.data)) protocol();
  if (Object.hasOwn(body, 'errcode') || object(body.message) && Object.hasOwn(body.message, 'errcode')) {
    checkBusinessResult(body, false, markers);
  }
}

function businessStage(path: string): UpstreamStage {
  switch (path) {
    case '/api/inc/biz/v1/sync': return 'invoice-query';
    case '/api/inc/biz/v1/get': return 'invoice-inspect';
    case '/api/file/online/getFilePreviewUrl': return 'file-preview';
    case '/workflow/v2/getInfoByID':
    case '/workflow/v2/queryFlowInfoByFlowIds':
    case '/api/fna/workflow/core/paService/v1/getWorkflowRequest':
    case '/api/workflow/core/paService/v1/getWorkflowRequest': return 'workflow-detail';
    case '/api/workflow/core/paService/v1/doCreateRequest': return 'workflow-create';
    case '/api/workflow/core/paService/v1/saveFormData': return 'workflow-save';
    case '/api/workflow/core/paService/v1/submitRequest': return 'workflow-submit';
    default: return 'oa-business';
  }
}

/** One transport owns destination restrictions, deadlines, credential injection and OA errors. */
export class OaTransport {
  readonly #base: string;
  readonly #timeout: number;
  readonly #limit: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #rejectUnsafeIntegers: boolean;
  readonly #deadlines = new WeakMap<AbortSignal, { at: number; expire: () => void }>();

  constructor(options: OaTransportOptions) {
    this.#base = makeBase(options);
    this.#timeout = options.timeoutMs ?? 30000;
    this.#limit = options.maxResponseBytes ?? 4 * 1024 * 1024;
    if (!Number.isSafeInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 300000 ||
        !Number.isSafeInteger(this.#limit) || this.#limit < 1 || this.#limit > 16 * 1024 * 1024) invalid();
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#rejectUnsafeIntegers = options.rejectUnsafeIntegers ?? false;
    if (typeof this.#rejectUnsafeIntegers !== 'boolean') invalid();
  }

  /** Login's authorize and exchange share one deadline; timers are released after either outcome. */
  async withAuthDeadline<T>(run: (signal: AbortSignal) => Promise<T>, options: OaCallOptions = {}): Promise<T> {
    return this.#deadline(run, options.signal);
  }

  async auth(action: AuthAction, fields: Record<string, string>, options: OaCallOptions = {}): Promise<Record<string, unknown>> {
    if (!['authorize', 'token', 'refresh'].includes(action)) invalid();
    const allowed = {
      authorize: ['corpid', 'response_type', 'state'],
      token: ['app_key', 'app_secret', 'grant_type', 'code'],
      refresh: ['grant_type', 'refresh_token'],
    }[action];
    if (!object(fields) || Object.keys(fields).length !== allowed.length ||
        allowed.some(key => !Object.hasOwn(fields, key) || !isOaCredential(fields[key]))) invalid();
    if ((action === 'authorize' && (fields.response_type !== 'code' || !/^[A-Za-z0-9]{1,128}$/.test(fields.state!))) ||
        (action === 'token' && fields.grant_type !== 'authorization_code') ||
        (action === 'refresh' && fields.grant_type !== 'refresh_token')) invalid();
    const endpoint = {
      authorize: '/oauth2/authorize', token: '/oauth2/access_token', refresh: '/oauth2/refresh_token',
    }[action];
    if (!endpoint || !object(fields) || Object.values(fields).some(value => typeof value !== 'string')) invalid();
    const url = new URL(this.#base + endpoint);
    const method = action === 'authorize' ? 'GET' : 'POST';
    if (method === 'GET') url.search = fieldsQuery(fields, false).toString();
    const body = method === 'POST' ? encodeJson(fields, false) : undefined;
    return this.#deadline(signal => this.#send(url, method, body, signal, true), options.signal);
  }

  async request(request: OaRequest, getToken: (signal: AbortSignal) => Promise<string>, options: OaCallOptions = {}): Promise<Record<string, unknown>> {
    if (typeof options !== 'object' || options === null || Array.isArray(options) ||
        (options.rejectUnsafeIntegers !== undefined && typeof options.rejectUnsafeIntegers !== 'boolean') ||
        (options.preserveNumbers !== undefined && typeof options.preserveNumbers !== 'boolean' &&
          (!Array.isArray(options.preserveNumbers) || options.preserveNumbers.length < 1 || options.preserveNumbers.length > 32 ||
            options.preserveNumbers.some(key => typeof key !== 'string' || key.length < 1 || key.length > 128) ||
            new Set(options.preserveNumbers).size !== options.preserveNumbers.length))) invalid();
    const rejectUnsafeIntegers = options.rejectUnsafeIntegers ?? this.#rejectUnsafeIntegers;
    const preserveNumbers = Array.isArray(options.preserveNumbers) ? [...options.preserveNumbers] : options.preserveNumbers ?? false;
    if (!['GET', 'POST'].includes(request.method) || !validPath(request.path) ||
        (request.method === 'GET' && request.json !== undefined)) invalid();
    const url = new URL(this.#base + request.path);
    url.search = fieldsQuery(request.query ?? {}, true).toString();
    const method = request.method;
    const invoiceTenantKey = request.tenantKey;
    if (invoiceTenantKey !== undefined && (method !== 'POST' ||
      !['/api/inc/biz/v1/sync', '/api/inc/biz/v1/get'].includes(request.path) ||
      request.multipart !== undefined || request.json === undefined || !isOaTenantKey(invoiceTenantKey))) invalid();
    const invoice = request.multipart?.kind === 'oa-invoice' ? invoiceFile(request) : undefined;
    const save = request.invoiceSave === undefined ? undefined : invoiceSaveFields(request);
    const verify = request.invoiceVerify === undefined ? undefined : invoiceVerifyFields(request);
    const stage: UpstreamStage = invoice ? 'invoice-upload' : save ? save.isSave === 1 ? 'invoice-preview' : 'invoice-save'
      : verify ? 'invoice-verify' : businessStage(request.path);
    const document = request.multipart === undefined || invoice !== undefined ? undefined : documentBody(request);
    const body = document?.body ?? (request.json === undefined ? undefined : encodeJson(request.json, true));
    const formInfo = request.path === workflowFormInfoPath;
    if (formInfo && (method !== 'POST' || request.multipart !== undefined || typeof body !== 'string' || url.search !== '')) invalid();
    const acknowledgement: Acknowledgement<Record<string, unknown>> | undefined = method === 'POST' &&
      (document !== undefined || invoice !== undefined || save !== undefined || verify !== undefined ||
        ['/api/workflow/core/paService/v1/doCreateRequest', '/api/workflow/core/paService/v1/saveFormData', '/api/workflow/core/paService/v1/submitRequest'].includes(request.path)) ? {} : undefined;
    return this.#deadline(async signal => {
      let token: string;
      try { token = await getToken(signal); } catch {
        throw new CliError('OA_AUTH_FAILED', 'An OA application session could not be obtained.', { exitCode: 3 });
      }
      if (!isOaCredential(token)) throw new CliError('OA_AUTH_FAILED', 'A valid OA application session is required.', { exitCode: 3 });
      this.#active(signal);
      let wireBody = body;
      if (invoice) {
        const form = new FormData();
        form.append('access_token', token); form.append('userid', invoice.userid); form.append('ocr', '1');
        form.append('file', invoice.file, invoice.name); wireBody = form;
      } else if (save) {
        wireBody = JSON.stringify({ access_token: token, userid: save.userid, image_index: save.imageIndex,
          fileTypeStr: save.fileType, ocrMap: save.ocrMap, operate_type: 0, is_save: save.isSave, flag: 13,
          ...(save.isSave === 1 ? { is_sync: 1 } : {}) });
      } else if (verify) {
        wireBody = JSON.stringify({ userid: (JSON as JSON & { rawJSON(text: string): object }).rawJSON(verify.userid),
          access_token: token, info: { id: verify.infoId }, scan: '', flag: 100, is_cut: 0, is_save: 0, operate_type: 0,
          req_base: { trace: String(Date.now()), dev: 1 } });
      } else if (formInfo && typeof body === 'string') {
        wireBody = `{"access_token":${JSON.stringify(token)}${body === '{}' ? '}' : ',' + body.slice(1)}`;
      } else url.searchParams.set('access_token', token);
      const result = await this.#send(url, method, wireBody, signal, false, rejectUnsafeIntegers, preserveNumbers,
        invoice?.tenantKey ?? save?.tenantKey ?? verify?.tenantKey ?? document?.tenantKey ?? invoiceTenantKey, acknowledgement, save !== undefined, verify !== undefined, stage, usesWorkflowNodeEnvelope(method, request.path),
        method === 'POST' && request.path === '/api/workflow/core/paService/v1/getFieldOption');
      if (linkBearingPaths.has(request.path)) rejectOaSessionEcho(result, token);
      return result;
    }, options.signal, acknowledgement);
  }

  /** The caller keeps the invocation budget active until the file stream is committed. */
  async downloadFile(fileId: string, userid: string, module: string | undefined, token: string, signal: AbortSignal): Promise<Response> {
    if (!isOaFileId(fileId) || !/^[1-9][0-9]{0,127}(?![\s\S])/u.test(userid) || (module !== undefined && !isOaFileModule(module))) invalid();
    if (!isOaCredential(token)) throw new CliError('OA_AUTH_FAILED', 'A valid OA application session is required.', { exitCode: 3 });
    const url = new URL(`${this.#base}/api/file/v2/common/download/${fileId}`);
    url.searchParams.set('userid', userid);
    if (module !== undefined) url.searchParams.set('module', module);
    url.searchParams.set('access_token', token);
    const response = await this.#fetchResponse(url, 'GET', undefined, signal, undefined, true);
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const attachment = /^attachment(?:\s*;|$)/iu.test(response.headers.get('content-disposition') ?? '');
    if (response.status !== 200 || response.headers.has('content-range') || (type === 'text/html' && !attachment)) {
      void response.body?.cancel().catch(() => {});
      protocol();
    }
    if (!attachment && (type === 'application/json' || type === 'text/json' || type?.endsWith('+json'))) {
      const { body, numericMarkers } = decodeJson(await this.#read(response, signal), false, false);
      checkBusinessResult(body, false, numericMarkers);
      protocol();
    }
    return response;
  }

  async #deadline<T>(run: (signal: AbortSignal) => Promise<T>, external?: AbortSignal, acknowledgement?: Acknowledgement<T>): Promise<T> {
    const controller = new AbortController();
    const signal = controller.signal;
    const cancel = () => controller.abort(external?.reason === timeoutReason ? timeoutReason : undefined);
    external?.addEventListener('abort', cancel, { once: true });
    if (external?.aborted) cancel();
    const at = Math.min(performance.now() + this.#timeout, external ? (this.#deadlines.get(external)?.at ?? Infinity) : Infinity);
    this.#deadlines.set(signal, { at, expire: () => controller.abort(timeoutReason) });
    const timer = setTimeout(() => controller.abort(timeoutReason), Math.max(0, at - performance.now()));
    let rejectAbort: () => void = () => {};
    try {
      this.#active(signal);
      const cancelled = new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(aborted(signal));
        signal.addEventListener('abort', rejectAbort, { once: true });
      });
      const work = Promise.resolve().then(() => { this.#active(signal); return run(signal); });
      const result = await Promise.race([work, cancelled]);
      if (acknowledgement?.value !== undefined) return acknowledgement.value;
      this.#active(signal);
      return result;
    } catch (error) {
      // A known successful write reaches its tracker even if cancellation won the promise race.
      if (acknowledgement?.value !== undefined) return acknowledgement.value;
      this.#active(signal);
      throw error;
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', cancel);
      signal.removeEventListener('abort', rejectAbort);
      this.#deadlines.delete(signal);
    }
  }

  #active(signal: AbortSignal): void {
    const deadline = this.#deadlines.get(signal);
    if (!signal.aborted && deadline && performance.now() >= deadline.at) deadline.expire();
    if (signal.aborted) throw aborted(signal);
  }

  async #send(url: URL, method: 'GET' | 'POST', body: string | FormData | undefined, signal: AbortSignal, auth: boolean,
    rejectUnsafeIntegers = this.#rejectUnsafeIntegers, preserveNumbers: boolean | readonly string[] = false,
    tenantKey?: string, acknowledgement?: Acknowledgement<Record<string, unknown>>, invoiceRecognition = false, invoiceVerification = false,
    stage: UpstreamStage = 'oa-business', workflowNodeEnvelope = false, fieldOptions = false): Promise<Record<string, unknown>> {
    const response = await this.#fetchResponse(url, method, body, signal, tenantKey);
    const { body: result, numericMarkers } = decodeJson(await this.#read(response, signal), rejectUnsafeIntegers, preserveNumbers);
    if (workflowNodeEnvelope) checkWorkflowNodeResult(result, numericMarkers);
    else checkBusinessResult(result, auth, numericMarkers, invoiceRecognition, invoiceVerification, auth ? 'oa-auth' : stage, fieldOptions);
    if (acknowledgement) acknowledgement.value = result;
    return result;
  }

  async #fetchResponse(url: URL, method: 'GET' | 'POST', body: string | FormData | undefined, signal: AbortSignal,
    tenantKey?: string, binary = false): Promise<Response> {
    this.#active(signal);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method, redirect: 'manual', credentials: 'omit', signal,
        headers: { accept: '*/*', ...(typeof body === 'string' ? { 'content-type': 'application/json' } : {}),
          ...(tenantKey === undefined ? {} : { tenantKey }), ...(binary ? { 'accept-encoding': 'identity' } : {}) },
        ...(body === undefined ? {} : { body }),
      });
    } catch {
      if (signal.aborted) throw aborted(signal);
      throw new OaHttpError('OA_HTTP_ERROR', 'The OA request could not be completed.', { exitCode: 5, transient: true });
    }
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw aborted(signal);
    }
    if (response.status < 200 || response.status >= 300 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      const retryAfterMs = retryAfter(response.headers.get('retry-after'));
      const metadata = { transient: !response.redirected && transientHttpStatuses.has(response.status),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
      if (response.status === 401) throw new OaHttpError('OA_AUTH_FAILED', 'OA rejected application authentication.', { exitCode: 3, ...metadata });
      if (response.status === 403) throw new OaHttpError('OA_PERMISSION_DENIED', 'OA denied the requested access.', { exitCode: 4, ...metadata });
      if (response.status === 429) throw new OaHttpError('OA_RATE_LIMITED', 'OA rate limited the request.', { exitCode: 5, ...metadata });
      throw new OaHttpError('OA_HTTP_ERROR', 'OA returned an unsuccessful HTTP response or redirect.', { exitCode: 5, ...metadata });
    }
    return response;
  }

  async #read(response: Response, signal: AbortSignal): Promise<string> {
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > this.#limit)) {
      void response.body?.cancel().catch(() => {});
      protocol();
    }
    if (!response.body) protocol();
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let finished = false;
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); } catch {
          throw new OaHttpError('OA_HTTP_ERROR', 'The OA response could not be received completely.', { exitCode: 5, transient: true });
        }
        const { done, value } = chunk;
        this.#active(signal);
        if (done) { finished = true; break; }
        size += value.byteLength;
        if (size > this.#limit) protocol();
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks, size);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      if (signal.aborted) throw aborted(signal);
      if (error instanceof CliError) throw error;
      return protocol();
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!finished) cancel();
      reader.releaseLock();
    }
  }
}
