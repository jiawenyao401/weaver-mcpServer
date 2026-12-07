import type { VerifiedOaOperator } from './identity.js';
import { resolveOaApplicantOrganization } from './organization.js';
import type { OaClient } from './session.js';
import type { OaFormReader } from './form.js';
import type { WorkflowFieldValue } from './workflow-field-value.js';

type Field = Awaited<ReturnType<OaFormReader['fieldDescriptions']>>['fields'][number];
type Role = 'employee' | 'department' | 'subcompany' | 'date';
const identities: Record<string, readonly [Role, string]> = {
  发起人: ['employee', 'Employee'],
  申请人: ['employee', 'Employee'],
  发起部门: ['department', 'Department'],
  申请部门: ['department', 'Department'],
  发起单位: ['subcompany', 'Subcompany'],
  申请单位: ['subcompany', 'Subcompany'],
  发起时间: ['date', 'DateComponent'],
  发起日期: ['date', 'DateComponent'],
  申请时间: ['date', 'DateComponent'],
  申请日期: ['date', 'DateComponent'],
};
const oaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Live labels and controls establish the role. Multiple matching controls require an explicit value. */
export async function workflowInitiatorDefaults(client: OaClient, operator: VerifiedOaOperator, fields: readonly Field[],
  allowedIds: ReadonlySet<string>, suppliedIds: ReadonlySet<string> = new Set()) {
  const matches = new Map<Role, string[]>();
  for (const field of fields) {
    if (field.deleted !== false || field.subFormId !== '-1' || field.writeRestricted || !field.name || !allowedIds.has(field.fieldId)) continue;
    const rule = Object.hasOwn(identities, field.name) ? identities[field.name] : undefined;
    if (!rule || rule[1] !== field.componentKey) continue;
    const ids = matches.get(rule[0]) ?? [];
    ids.push(field.fieldId);
    matches.set(rule[0], ids);
  }
  const targets = new Map([...matches].filter(([, ids]) => ids.length === 1 && !suppliedIds.has(ids[0]!))
    .map(([role, ids]) => [role, ids[0]!] as const));
  const usesOrganization = targets.has('department') || targets.has('subcompany');
  const organization = usesOrganization ? await resolveOaApplicantOrganization(client, operator) : null;
  const ids = { employee: operator.operatorId, department: organization?.departmentId, subcompany: organization?.subcompanyId };
  const choices: { fieldId: string; value: WorkflowFieldValue }[] = [];
  for (const [role, fieldId] of targets) {
    if (role === 'date') continue;
    const id = ids[role];
    if (id) choices.push({ fieldId, value: { optionIds: [id] } });
  }
  const dateField = targets.get('date');
  return { choices, dateField, fieldsAt: (at: number) => dateField
    ? [...choices, { fieldId: dateField, value: oaDate.format(at) }] : choices };
}
