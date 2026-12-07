import { isDraftFieldType, type OaConnectionConfig, type OaWorkflowDraftPolicy } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import { OaFormReader, type FormFieldsResult } from './form.js';
import type { VerifiedOaOperator } from './identity.js';
import type { OaClient } from './session.js';
import { isSpecializedOaTemplate, travelApplicationAttachmentField, travelApplicationTemplate } from './specialized-templates.js';
import { enabledOaWorkflowFormId } from './workflow-form-info.js';
import { readGenericDraftReference, selectOaCreatableWorkflow, verifyGenericDraftBinding } from './workflow-resolve-form.js';

type Descriptions = Awaited<ReturnType<OaFormReader['fieldDescriptions']>>['fields'];

export function workflowDraftAccess(connection: OaConnectionConfig, workflowId: string, formId: string, continuing: boolean) {
  const dedicated = isSpecializedOaTemplate({ workflowId, formId }) ||
    [connection.travelExpense, connection.homeTravelExpense, connection.travelApplication]
      .some(binding => binding && (binding.workflowId === workflowId || binding.formId === formId));
  const policy = dedicated && continuing ? connection.workflowDrafts?.find(item => item.workflowId === workflowId) : undefined;
  const travel = connection.travelApplication;
  const travelAttachment = continuing && travel?.workflowId === workflowId && travel.formId === formId &&
    travelApplicationTemplate.workflowId === workflowId && travelApplicationTemplate.formId === formId;
  const enabled = !dedicated || continuing && (policy !== undefined || travelAttachment);
  return { dedicated, policy, travelAttachment, enabled };
}

export function workflowDraftFields(descriptions: Descriptions, access: ReturnType<typeof workflowDraftAccess>) {
  const fields: OaWorkflowDraftPolicy['fields'][number][] = [];
  const detailFields: NonNullable<OaWorkflowDraftPolicy['detailFields']>[number][] = [];
  if (!access.enabled) return { fields, detailFields };
  for (const { fieldId, dataKey, componentKey, subFormId, deleted, writeRestricted } of descriptions) {
    if (deleted !== false || writeRestricted || subFormId === null) continue;
    if (subFormId === '-1') {
      const attachment = travelApplicationAttachmentField;
      const travelAttachment = access.travelAttachment && fieldId === attachment.fieldId && dataKey === attachment.dataKey &&
        componentKey === attachment.componentKey;
      if (isDraftFieldType(componentKey) && (!access.dedicated || travelAttachment ||
        componentKey !== 'FileComponent' && access.policy?.fields.some(field => field.fieldId === fieldId && field.componentKey === componentKey))) {
        fields.push({ fieldId, componentKey });
      }
    } else if (componentKey === 'Text' || componentKey === 'NumberComponent') {
      if (access.dedicated && !access.policy?.detailFields?.some(field => field.fieldId === fieldId &&
        field.componentKey === componentKey && field.subFormId === subFormId)) continue;
      detailFields.push({ fieldId, componentKey, subFormId });
    }
  }
  const byId = (a: { fieldId: string }, b: { fieldId: string }) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0;
  return { fields: fields.sort(byId), detailFields: detailFields.sort(byId) };
}

// An old binding can still verify identity, but it does not pick which live fields a new draft can use.
export async function resolveWorkflowDraftBinding(client: OaClient, operator: VerifiedOaOperator, workflowId: string, editableDraftFormId?: string) {
  const connection = client.profile.connection;
  const configured = connection.workflowDrafts?.find(item => item.workflowId === workflowId);
  let formId: string;
  let reference: Record<string, unknown> | null = null;
  if (editableDraftFormId !== undefined) {
    formId = editableDraftFormId;
    if (configured && configured.formId !== formId) {
      throw new CliError('OA_WORKFLOW_DRAFT_BINDING_MISMATCH', 'The editable draft and the configured workflow identify different forms.', { exitCode: 6 });
    }
    if (configured?.bindingRequestId) reference = await readGenericDraftReference(client, operator, configured);
  } else if (configured) {
    formId = configured.formId;
    reference = await verifyGenericDraftBinding(client, operator, configured);
  } else {
    const selected = await selectOaCreatableWorkflow(client, operator, { workflowId });
    const enabled = await enabledOaWorkflowFormId(client, operator, workflowId);
    if (!enabled || (selected.formId !== null && selected.formId !== enabled)) {
      throw new CliError('OA_WORKFLOW_DRAFT_BINDING_MISMATCH', 'OA did not establish one enabled form for this creatable workflow.', { exitCode: 6 });
    }
    formId = enabled;
  }
  const access = workflowDraftAccess(connection, workflowId, formId, editableDraftFormId !== undefined);
  if (!access.enabled) {
    throw new CliError('OA_WORKFLOW_DRAFT_SPECIALIZED', 'Use the dedicated expense or travel application draft operation for this form.', { exitCode: 6 });
  }
  const descriptions = (await new OaFormReader({ request: client.request, operator, budget: client.budget })
    .fieldDescriptions({ formId })).fields;
  const target: OaWorkflowDraftPolicy = { workflowId, formId, ...workflowDraftFields(descriptions, access) };
  // Keep display labels and private flags out of execution fingerprints.
  const metadata: FormFieldsResult = { formId, fields: descriptions.map(({ name: _name, sectionName: _section,
    writeRestricted: _restricted, ...definition }) => definition) };
  return { target, metadata, reference, descriptions };
}
