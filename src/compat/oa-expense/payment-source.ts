import { CliError } from '../../runtime/errors.js';
import type { VerifiedOaOperator } from '../../providers/oa/identity.js';
import { workflowMinePath } from '../../providers/oa/workflow.js';
import type { OaClient } from '../../providers/oa/session.js';
import { readExpenseTargetSnapshot } from './expense-amend-form.js';
import { expenseCompleteFieldMappings as fields } from './expense-complete-form.js';
import { requireTravelExpenseBinding } from './expense-form.js';

type AccountMapping = Record<'traveler' | 'payee' | 'bank' | 'account', { fieldId: string; subFormId: string }>;
interface SourceTarget { formId: string; workflowId: string }
interface PaymentSourceInput {
  targetRequestId: string;
  travelerId: string;
  travelerName: string;
  sourceRequestId?: string;
}

interface PaymentSource {
  sourceRequestId: string;
  payee: string;
  bank: string;
  account: string;
}

const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const pageSize = 20;
const maxPages = 3;
const maxCandidates = 20;
const archivedLabels = new Set(['正常归档', '已归档']);
const testMarker = /测试|模拟|占位|(?<![a-z])(?:test(?:ing)?|synthetic|placeholder|dummy|mock)(?![a-z])/iu;

function required(): never {
  throw new CliError('OA_EXPENSE_PAYMENT_SOURCE_REQUIRED', 'No complete verified payment account was found for this traveler.', {
    exitCode: 6, hint: '暂停收款填写。取得同一报销人经确认的私密账户来源，或一张可读取且含该账户的明确归档报销单号后继续。保留已有草稿。',
  });
}
function incomplete(): never {
  throw new CliError('OA_EXPENSE_PAYMENT_HISTORY_INCOMPLETE', 'OA history could not be fully and consistently checked within the scan limit.', {
    exitCode: 6, hint: '已达到历史核对范围。暂停收款填写，待取得明确的归档报销单号或已确认的私密账户来源后继续。',
  });
}
function ambiguous(): never {
  throw new CliError('OA_EXPENSE_PAYMENT_SOURCE_AMBIGUOUS', 'Archived expenses do not establish one unambiguous payment account for this traveler.', {
    exitCode: 6, hint: '历史记录包含多个账户候选。暂停收款填写，待确认一张含唯一完整账户的归档报销单或取得已确认的私密账户来源后继续。',
  });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,127}(?![\s\S])/u.test(value);
}
function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && value === value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) && Buffer.from(value, 'utf8').toString('utf8') === value;
}
function accountDigits(value: string): string { return value.replace(/[ -]/gu, ''); }
function isTest(value: Record<string, unknown>): boolean {
  return value.test === true || value.test === 'true' || value.test === 1 || value.test === '1' ||
    [value.requestName, value.requestname].some(name => typeof name === 'string' && testMarker.test(name));
}

async function readSource(client: OaClient, operator: VerifiedOaOperator, target: SourceTarget,
  input: PaymentSourceInput, sourceRequestId: string, mapping: AccountMapping): Promise<PaymentSource | undefined> {
  const response = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: sourceRequestId }) },
    { signal: client.budget.signal, preserveNumbers: true });
  operator.query();
  let snapshot: ReturnType<typeof readExpenseTargetSnapshot>;
  try {
    snapshot = readExpenseTargetSnapshot(response, sourceRequestId, operator.operatorId, target, { requireEditable: false });
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== 'OA_EXPENSE_AMEND_TARGET_INVALID') throw error;
    return input.sourceRequestId === undefined ? incomplete() : required();
  }
  if (snapshot.statusCode !== '3' || !archivedLabels.has(snapshot.statusLabel) || snapshot.canEdit === true) {
    return input.sourceRequestId === undefined ? incomplete() : required();
  }
  const base = (response.data as { workflowBaseInfo: Record<string, unknown> }).workflowBaseInfo;
  if (isTest(base)) return;
  const paymentFields = [mapping.payee, mapping.bank, mapping.account];
  const travelers = snapshot.rows.filter(row => row.fieldId === mapping.traveler.fieldId);
  if (travelers.length === 0 || !travelers.every(row => row.subFormId === mapping.traveler.subFormId &&
      row.dataOptions.length === 1 && object(row.dataOptions[0]) && row.dataOptions[0].optionId === input.travelerId)) return;

  const payments = snapshot.rows.filter(row => paymentFields.some(field => field.fieldId === row.fieldId) &&
    (row.content !== null && row.content !== '' || row.dataOptions.length > 0));
  if (new Set(payments.map(row => row.dataIndex)).size > 1) ambiguous();
  if (payments.length !== paymentFields.length || payments.some(row => row.subFormId !== mapping.payee.subFormId ||
      row.dataIndex === null || row.dataIndex !== payments[0]!.dataIndex || row.dataOptions.length !== 0)) return;
  const [payee, bank, account] = paymentFields.map(field => payments.find(row => row.fieldId === field.fieldId)?.content);
  if (payee !== input.travelerName || !validText(bank) || !validText(account)) return;
  const digits = accountDigits(account);
  if (!/^[0-9]{8,34}(?![\s\S])/u.test(digits) || !/[1-9]/u.test(digits) || testMarker.test(bank)) return;
  return { sourceRequestId, payee, bank, account };
}

function listTotal(response: Record<string, unknown>): number | undefined {
  const message = object(response.message) ? response.message : {};
  const totals = [response.total, response.totalCount, message.total, message.totalCount].filter(value => value !== undefined);
  const canonical = totals.map(value => {
    if (typeof value === 'string' && /^(?:0|[1-9][0-9]{0,14})(?![\s\S])/u.test(value)) value = Number(value);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) incomplete();
    return value;
  });
  if (new Set(canonical).size > 1) incomplete();
  return canonical[0];
}

async function listHistory(client: OaClient, operator: VerifiedOaOperator, target: SourceTarget,
  targetRequestId: string): Promise<string[]> {
  const seen = new Set<string>(), candidates: string[] = [];
  let total: number | undefined;
  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const response = await client.request({ method: 'POST', path: workflowMinePath, json: operator.json({
      pageNo, pageSize, mergeShow: false,
      condition: { workflowid: target.workflowId, flowStatusList: [3], excludeRequestIdList: [targetRequestId],
        resultDataParam: { needSpecificWfIds: true, needFormId: true } },
    }) }, { signal: client.budget.signal, preserveNumbers: true });
    operator.query();
    if (!object(response.message) || response.message.errcode !== 0 && response.message.errcode !== '0' ||
        !Array.isArray(response.data) || response.data.length > pageSize) incomplete();
    const declared = listTotal(response);
    if (declared !== undefined) {
      if (total !== undefined && total !== declared || declared > maxPages * pageSize) incomplete();
      total = declared;
    }
    for (const entry of response.data) {
      if (!object(entry)) incomplete();
      const requestId = entry.requestid ?? entry.requestId;
      if (!id(requestId) || seen.has(requestId) || requestId === targetRequestId ||
          entry.requestid != null && entry.requestid !== requestId || entry.requestId != null && entry.requestId !== requestId ||
          entry.flowStatus !== '3' && entry.flowStatus !== 3 ||
          [entry.workflowid, entry.workflowId].some(value => value != null && value !== target.workflowId) ||
          [entry.formid, entry.formId].some(value => value != null && value !== target.formId) ||
          entry.creatorId != null && entry.creatorId !== operator.operatorId) incomplete();
      seen.add(requestId);
      if (!isTest(entry)) candidates.push(requestId);
      if (candidates.length > maxCandidates) incomplete();
    }
    if (total !== undefined && seen.size > total) incomplete();
    if (response.data.length < pageSize || seen.size === total) {
      if (total !== undefined && seen.size !== total) incomplete();
      return candidates.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    }
  }
  return incomplete();
}

/** Only returns account facts for the authorized writer, never a public account projection. */
export async function resolveExpensePaymentSource(client: OaClient, operator: VerifiedOaOperator,
  input: PaymentSourceInput, template?: { target: SourceTarget; mapping: AccountMapping }): Promise<PaymentSource> {
  if (!id(input.targetRequestId) || !id(input.travelerId) || !validText(input.travelerName) ||
      input.sourceRequestId !== undefined && (!id(input.sourceRequestId) || input.sourceRequestId === input.targetRequestId)) required();
  const target = template?.target ?? requireTravelExpenseBinding(client.profile);
  const ids = input.sourceRequestId === undefined ? await listHistory(client, operator, target, input.targetRequestId) : [input.sourceRequestId];
  let found: PaymentSource | undefined;
  for (const requestId of ids) {
    const candidate = await readSource(client, operator, target, input, requestId, template?.mapping ?? fields);
    if (candidate === undefined) continue;
    if (found && (found.bank !== candidate.bank || accountDigits(found.account) !== accountDigits(candidate.account))) {
      ambiguous();
    }
    found ??= candidate;
  }
  return found ?? required();
}
