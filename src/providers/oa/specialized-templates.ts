import { CliError } from '../../runtime/errors.js';

// Known template identities reserve the specialized business behavior. Deployment still binds its own verified pair.
export const expenseFormId = '1253299138274254854';
export const travelExpenseTemplate = Object.freeze({ formId: expenseFormId,
  workflowIds: Object.freeze(['1302769933046546435', '1279393955010846720'] as const) });
export const homeExpenseTemplate = Object.freeze({ workflowId: '1290510326722355255', formId: '1253331513746121491' });
export const travelApplicationTemplate = Object.freeze({ workflowId: '1252645225185501195', formId: '1252645220705984513' });
export const travelApplicationAttachmentField = Object.freeze({
  fieldId: '1252645762056413186', dataKey: 'fj', componentKey: 'FileComponent', subFormId: '-1',
} as const);
// Reception expenses use generic draft editing, but cannot be submitted by the generic operation.
export const receptionExpenseWorkflowId = '1253310704453410893';
export const receptionExpenseFormId = '1253310704453410816';

// These independent templates remain visible in OA's full directory.
const outOfScopeExpenseWorkflows = new Map([
  ['1284207930540441601', '科研项目差旅费报销'],
  ['1271963721612369920', '往返居住地费用汇总报销'],
]);

export function isOutOfScopeExpenseWorkflow(workflowId: string): boolean {
  return outOfScopeExpenseWorkflows.has(workflowId);
}

export function assertExpenseWorkflowInScope(workflowId: string): void {
  const name = outOfScopeExpenseWorkflows.get(workflowId);
  if (name) throw new CliError('OA_WORKFLOW_OUT_OF_SCOPE', `「${name}」目前不在华清报销办理范围内。`, { exitCode: 6 });
}

export function isSpecializedOaTemplate(target: { workflowId: string; formId: string }): boolean {
  return target.formId === travelExpenseTemplate.formId || travelExpenseTemplate.workflowIds.some(id => id === target.workflowId) ||
    [homeExpenseTemplate, travelApplicationTemplate].some(template => template.workflowId === target.workflowId || template.formId === target.formId);
}
