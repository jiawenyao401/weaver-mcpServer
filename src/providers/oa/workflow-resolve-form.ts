import type { OaConnectionConfig } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import { assertDraftReference } from './draft-execution.js';
import { OaFormReader, type FormFieldsResult } from './form.js';
import { verifyOaOperator, type VerifiedOaOperator } from './identity.js';
import { withOaClient, type OaClient, type OaInvocationContext } from './session.js';
import { assertExpenseWorkflowInScope, isOutOfScopeExpenseWorkflow } from './specialized-templates.js';
import { readOaCreatableWorkflows } from './workflow.js';
import { enabledOaWorkflowFormId, readEnabledWorkflowForm, readPlainWorkflowMoneyIds } from './workflow-form-info.js';
import { plainWorkflowMoney, readOaDraftRows } from './workflow-draft-state.js';

export type WorkflowFormSelector = { workflowId: string; workflowName?: never } | { workflowName: string; workflowId?: never };
type WorkflowSearchInput = { keyword: string; limit?: number; resolveForm?: boolean; includeOutOfScope?: boolean };
interface CreatableWorkflow { workflowId: string; workflowName: string | null; formId: string | null }
interface CreatableWorkflowRow { workflowId: string; workflowName: string | null; entry: Record<string, unknown> }
export type WorkflowTextSelector = { workflowName: string } | { keyword: string };
export const workflowSearchTextSchema = { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S',
  not: { pattern: '[\\u0000-\\u001f\\u007f-\\u009f]' } };
export const workflowSearchLimitSchema = { type: 'integer', minimum: 1, maximum: 50 };
const candidateId = { type: 'string', pattern: '^[1-9][0-9]{0,127}$' };
export const workflowCandidatePageProperties = {
  items: { type: 'array', maxItems: 50, items: {
    type: 'object', additionalProperties: false, required: ['workflowId', 'workflowName', 'formId'],
    properties: { workflowId: candidateId, workflowName: { type: 'string' }, formId: { anyOf: [candidateId, { type: 'null' }] },
      businessScope: { const: 'out-of-scope' } },
  } },
  matchCount: { type: 'integer', minimum: 0 }, truncated: { type: 'boolean' },
};
type FormSource = 'creatable-list' | 'configured' | 'enabled-form' | 'workflow-instance';
interface WorkflowFormResult extends FormFieldsResult {
  workflowId: string;
  workflowName: string | null;
  source: FormSource;
}

const historyPath = '/api/workflow/list/paService/v1/getAllWorkflowRequestList';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const historyPageSize = 5;

function invalid(): never {
  throw new CliError('OA_WORKFLOW_RESOLVE_RESPONSE_INVALID', 'OA returned an unsupported workflow list or identifier.', { exitCode: 6 });
}
function conflict(): never {
  throw new CliError('OA_WORKFLOW_RESOLVE_FORM_CONFLICT', 'OA workflow and form evidence disagrees.', { exitCode: 6 });
}
function unverified(): never {
  throw new CliError('OA_WORKFLOW_RESOLVE_FORM_UNVERIFIED', 'OA did not establish a unique form for this workflow.', {
    exitCode: 6, hint: 'Inspect the workflow definition and its enabled main form in OA.',
  });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function optionalId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] !== value) invalid();
  return value;
}
function oneId(values: Iterable<string | null>): string | null {
  const ids = new Set<string>();
  for (const value of values) if (value !== null) ids.add(value);
  if (ids.size > 1) conflict();
  return ids.values().next().value ?? null;
}
function normalizedName(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) invalid();
  return value.normalize('NFC').trim() || null;
}

async function creatableWorkflowRows(client: OaClient, operator: VerifiedOaOperator): Promise<CreatableWorkflowRow[]> {
  const workflows: CreatableWorkflowRow[] = [];
  for (const scope of [0, 1] as const) {
    const entries = await readOaCreatableWorkflows(client, operator, scope);
    if (!Array.isArray(entries)) invalid();
    for (const entry of entries) {
      if (!object(entry)) invalid();
      const workflowId = optionalId(entry.id);
      const workflowName = normalizedName(entry.workflowName);
      if (workflowId === null) invalid();
      if (entry.curAccountCreateAble !== undefined && entry.curAccountCreateAble !== true) continue;
      workflows.push({ workflowId, workflowName, entry });
    }
  }
  return workflows;
}

function mergeWorkflow(workflowId: string, matches: CreatableWorkflowRow[]): CreatableWorkflow {
  const names = new Set(matches.flatMap(match => match.workflowName === null ? [] : [match.workflowName]));
  if (matches.some(match => match.workflowId !== workflowId) || names.size > 1) {
    throw new CliError('OA_WORKFLOW_RESOLVE_AMBIGUOUS', 'More than one workflow matches this selector.', {
      exitCode: 6, hint: 'Use the exact workflow ID from OA.',
    });
  }
  const formId = oneId(matches.flatMap(({ entry }) => [optionalId(entry.formId), optionalId(entry.formid)]));
  return { workflowId, workflowName: names.values().next().value ?? null, formId };
}

export async function selectOaCreatableWorkflow(client: OaClient, operator: VerifiedOaOperator, input: WorkflowFormSelector) {
  const name = input.workflowName === undefined ? null : normalizedName(input.workflowName);
  if (input.workflowId === undefined && name === null) {
    throw new CliError('OA_WORKFLOW_RESOLVE_INPUT_INVALID', 'Provide an exact workflow name or workflow ID.', { exitCode: 2 });
  }
  const rows = await creatableWorkflowRows(client, operator);
  const matches = rows.filter(({ workflowId, workflowName }) =>
    input.workflowId === undefined ? workflowName === name : workflowId === input.workflowId);
  const workflowId = matches[0]?.workflowId;
  if (workflowId === undefined) {
    throw new CliError('OA_WORKFLOW_RESOLVE_NOT_FOUND', 'No matching workflow is available to the current OA operator.', { exitCode: 6 });
  }
  return mergeWorkflow(workflowId, matches);
}

export async function readGenericDraftReference(client: Pick<OaClient, 'request' | 'budget'>, operator: VerifiedOaOperator,
  target: { workflowId: string; formId: string; bindingRequestId?: string }) {
  if (!target.bindingRequestId) return null;
  const raw = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId: target.bindingRequestId }) },
    { preserveNumbers: true, signal: client.budget.signal });
  return assertDraftReference(raw, { ...target, bindingRequestId: target.bindingRequestId });
}

/** Money can have a specialized native control or an explicit currency on a reference row. */
export async function blockedWorkflowMoneyFields(client: Pick<OaClient, 'request' | 'budget'>, operator: VerifiedOaOperator,
  target: { workflowId: string; formId: string }, fieldIds: string[], metadata: FormFieldsResult['fields'],
  reference: Record<string, unknown> | null) {
  if (!fieldIds.length) return new Set<string>();
  const plainFields = await readPlainWorkflowMoneyIds(client, operator, target);
  if (reference?.dataDetails != null) {
    if (!Array.isArray(reference.dataDetails) || reference.dataDetails.length > 1000) invalid();
    const subforms = new Map(metadata.map(field => [field.fieldId, field.subFormId]));
    for (const cell of readOaDraftRows(reference, reference.dataDetails, subforms, invalid)) {
      if (cell.subFormId === '-1' && !plainWorkflowMoney(cell.row)) plainFields.delete(cell.fieldId);
    }
  }
  return new Set(fieldIds.filter(fieldId => !plainFields.has(fieldId)));
}

/** Recheck every proof selected by the deployer, including a reference if one exists. */
export async function verifyGenericDraftBinding(client: OaClient, operator: VerifiedOaOperator,
  target: { workflowId: string; formId: string; bindingRequestId?: string; bindingVerification?: 'creatable-workflow' }) {
  const { workflowId, formId, bindingVerification } = target;
  const reference = await readGenericDraftReference(client, operator, target);
  if (reference && !bindingVerification) return reference;
  if (bindingVerification === 'creatable-workflow') {
    const selected = await selectOaCreatableWorkflow(client, operator, { workflowId });
    if ((selected.formId === null || selected.formId === formId) && await enabledOaWorkflowFormId(client, operator, workflowId) === formId) return reference;
  }
  throw new CliError('OA_WORKFLOW_DRAFT_BINDING_MISMATCH', 'OA did not establish one enabled form for the configured creatable workflow.', { exitCode: 6 });
}

function searchKey(value: string): string { return value.normalize('NFKC').trim().toLowerCase(); }

type SearchPurpose = 'search' | 'directory' | 'draft';

function expenseKeywordTargets(connection: OaConnectionConfig, keyword: string, purpose: SearchPurpose) {
  const travel = connection.travelExpense?.workflowId;
  const home = connection.homeTravelExpense?.workflowId;
  if (keyword === '差旅报销' && purpose !== 'draft') return [travel, home];
  if (purpose === 'draft') {
    if (['出差报销', '差旅报销', '差旅费报销'].includes(keyword)) return [travel];
    if (['往返居住地', '往返居住地报销', '往返居住地费用报销', '个人往返居住地报销'].includes(keyword)) return [home];
  }
  return null;
}

export async function findOaWorkflowCandidates(client: OaClient, operator: VerifiedOaOperator, selector: WorkflowTextSelector,
  limit = 20, purpose: SearchPurpose = 'draft') {
  const name = 'workflowName' in selector ? normalizedName(selector.workflowName) : null;
  const query = searchKey('keyword' in selector ? selector.keyword : selector.workflowName);
  const targets = name === null ? expenseKeywordTargets(client.profile.connection, query, purpose) : null;
  const rows = await creatableWorkflowRows(client, operator);
  const groups = new Map<string, CreatableWorkflowRow[]>();
  for (const row of rows) {
    const group = groups.get(row.workflowId);
    if (group) group.push(row);
    else groups.set(row.workflowId, [row]);
  }
  const candidates = [];
  let excludedExactId: string | undefined;
  for (const [id, group] of groups) {
    const excluded = isOutOfScopeExpenseWorkflow(id);
    if (excluded && purpose !== 'directory') {
      if (group.some(row => row.workflowName !== null && searchKey(row.workflowName) === query)) excludedExactId = id;
      continue;
    }
    const matches = group.some(({ workflowName }) => {
      if (!workflowName) return false;
      if (name !== null) return workflowName === name;
      if (targets === null) return searchKey(workflowName).includes(query);
      if (targets.includes(id)) return true;
      return purpose === 'directory' && (excluded || /(?:差旅|往返居住地).*报销/u.test(workflowName));
    });
    if (!matches) continue;
    const { workflowId, workflowName, formId } = mergeWorkflow(id, group);
    if (workflowName === null) invalid();
    candidates.push({ item: { workflowId, workflowName, formId, ...(excluded && { businessScope: 'out-of-scope' as const }) },
      key: searchKey(workflowName) });
  }
  if (excludedExactId && !candidates.some(candidate => candidate.key === query)) assertExpenseWorkflowInScope(excludedExactId);
  candidates.sort((first, second) => {
    const rank = Number(second.key === query) - Number(first.key === query);
    if (rank !== 0) return rank;
    if (first.key !== second.key) return first.key < second.key ? -1 : 1;
    return first.item.workflowId.localeCompare(second.item.workflowId);
  });
  return { items: candidates.slice(0, limit).map(({ item }) => item), matchCount: candidates.length, truncated: candidates.length > limit };
}

/** Find visible candidates and optionally resolve a sole match within this invocation. */
export async function searchOaWorkflows({ keyword, limit, resolveForm, includeOutOfScope }: WorkflowSearchInput, context: OaInvocationContext) {
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const result = await findOaWorkflowCandidates(client, operator, { keyword }, limit, includeOutOfScope ? 'directory' : 'search');
    if (!resolveForm) return result;
    const selected = result.matchCount === 1 ? result.items[0] : undefined;
    return { ...result, resolvedForm: selected && !selected.businessScope ? await resolveSelectedForm(client, operator, selected) : null };
  }, { requireOperator: true });
}

export function configuredWorkflowForm(connection: OaConnectionConfig, workflowId: string): string | null {
  const bindings = [connection.travelExpense, connection.homeTravelExpense, connection.travelApplication, ...(connection.workflowDrafts ?? [])];
  return oneId(bindings.map(binding => binding?.workflowId === workflowId ? binding.formId : null));
}

async function formFromInstance(client: OaClient, operator: VerifiedOaOperator, workflowId: string): Promise<string> {
  const options = { signal: client.budget.signal, preserveNumbers: true } as const;
  const history = await client.request({ method: 'POST', path: historyPath, json: operator.json({
    pageNo: 1, pageSize: historyPageSize, mergeShow: false,
    condition: { workflowid: workflowId, resultDataParam: { needSpecificWfIds: true, needFormId: true } },
  }) }, options);
  if (!Array.isArray(history.data) || history.data.length > historyPageSize) invalid();
  const requests = new Map<string, string | null>();
  for (const row of history.data) {
    if (!object(row)) invalid();
    const listedWorkflow = oneId([optionalId(row.workflowid), optionalId(row.workflowId)]);
    if (listedWorkflow !== null && listedWorkflow !== workflowId) conflict();
    const formId = oneId([optionalId(row.formid), optionalId(row.formId)]);
    const requestId = oneId([optionalId(row.requestid), optionalId(row.requestId)]);
    if (requestId === null || requests.has(requestId)) invalid();
    requests.set(requestId, formId);
  }
  let resolved = oneId(requests.values());
  let verified = false;
  for (const [requestId, listedForm] of requests) {
    if (verified && listedForm !== null) continue;
    const detail = await client.request({ method: 'GET', path: detailPath, query: operator.query({ requestId }) }, options);
    const form = object(detail.data) && object(detail.data.formData) ? detail.data.formData : null;
    const formId = form && oneId([optionalId(form.formId), optionalId(object(form.form) ? form.form.id : null)]);
    if (formId === null) unverified();
    if (resolved !== null && resolved !== formId) conflict();
    assertDraftReference(detail, { bindingRequestId: requestId, workflowId, formId }, 'OA_WORKFLOW_RESOLVE_FORM_CONFLICT');
    resolved = formId;
    verified = true;
  }
  return resolved ?? unverified();
}

async function resolveSelectedForm(client: OaClient, operator: VerifiedOaOperator, selected: CreatableWorkflow): Promise<WorkflowFormResult> {
  const { workflowId, workflowName } = selected;
  const configured = configuredWorkflowForm(client.profile.connection, workflowId);
  if (selected.formId !== null && configured !== null && selected.formId !== configured) conflict();
  let formId = selected.formId ?? configured;
  let source: FormSource = selected.formId !== null ? 'creatable-list' : 'configured';
  if (formId === null) {
    const direct = await readEnabledWorkflowForm(client, operator, workflowId);
    if (direct.hasDefinitions && !direct.formId) unverified();
    formId = direct.formId ?? await formFromInstance(client, operator, workflowId);
    source = direct.formId ? 'enabled-form' : 'workflow-instance';
  }
  const form = await new OaFormReader({ request: client.request, operator, budget: client.budget }).fields({ formId });
  return { workflowId, workflowName, source, ...form };
}

/** Resolve an exact creatable workflow and return its live field metadata under the same OA identity. */
export async function resolveOaWorkflowForm(input: WorkflowFormSelector, context: OaInvocationContext): Promise<WorkflowFormResult> {
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const selected = await selectOaCreatableWorkflow(client, operator, input);
    return resolveSelectedForm(client, operator, selected);
  }, { requireOperator: true });
}
