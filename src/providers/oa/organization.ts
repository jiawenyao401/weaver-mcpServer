import { CliError } from '../../runtime/errors.js';
import type { VerifiedOaOperator } from './identity.js';
import { isOaOrganizationId } from './person.js';
import type { OaClient } from './session.js';

type OrganizationClient = Pick<OaClient, 'profile' | 'request' | 'budget'>;
export interface OaApplicantOrganization { readonly departmentId: string; readonly subcompanyId: string }

const endpoint = '/api/hrm/restful/queryOrg';
const pageSize = 2;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new CliError('OA_APPLICANT_ORGANIZATION_INVALID', 'OA did not establish one exact applicant department and owning subcompany.', { exitCode: 6 });
}

export async function organizationById(client: OrganizationClient, id: string, type: 'department' | 'subcompany') {
  if (!isOaOrganizationId(id)) invalid();
  const rawId = (JSON as JSON & { rawJSON(text: string): object }).rawJSON(id);
  const response = await client.request({ method: 'POST', path: endpoint,
    json: { ids: [rawId], containExtend: false, loadAllChilds: false, current: 1, pageSize } },
  { signal: client.budget.signal, rejectUnsafeIntegers: true });
  const { message, data } = response;
  if (!object(message) || (message.errcode !== '0' && message.errcode !== 0) ||
    (Object.hasOwn(response, 'errcode') && response.errcode !== '0' && response.errcode !== 0) || !object(data)) invalid();
  const { current, total, pageSize: returnedPageSize, data: rows } = data;
  if (current !== 1 || returnedPageSize !== pageSize || (total !== 0 && total !== 1) ||
    !Array.isArray(rows) || rows.length !== total) invalid();
  if (total === 0) return null;
  const node: unknown = rows[0];
  if (!object(node) || node.id !== id || node.type !== type) invalid();
  return node;
}

/** Resolve the verified applicant's exact organization on the same OA application and operator scope. */
export async function resolveOaApplicantOrganization(client: OrganizationClient, operator: VerifiedOaOperator): Promise<OaApplicantOrganization | null> {
  const checkOperator = () => {
    client.budget.check();
    if (operator.query().userid !== operator.operatorId || client.profile.connection.operatorId !== operator.operatorId) invalid();
  };
  checkOperator();
  const { departmentId } = operator;
  if (departmentId === null) return null;
  if (!isOaOrganizationId(departmentId)) invalid();
  const department = await organizationById(client, departmentId, 'department');
  checkOperator();
  if (department === null) return null;
  const { subcompanyid: subcompanyId } = department;
  if (!isOaOrganizationId(subcompanyId) || subcompanyId === departmentId) invalid();
  const subcompany = await organizationById(client, subcompanyId, 'subcompany');
  checkOperator();
  return subcompany === null ? null : Object.freeze({ departmentId, subcompanyId });
}

/** Exact enabled departments visible to the configured OA application. */
export async function findOaDepartments(client: OrganizationClient, name: string) {
  const size = 100;
  const { data } = await client.request({ method: 'POST', path: endpoint, json: { nameList: [name], typeList: ['department'],
    containDisableOrg: false, containExtend: false, loadAllChilds: false, current: 1, pageSize: size } },
  { signal: client.budget.signal, rejectUnsafeIntegers: true });
  const incomplete = (): never => { throw new CliError('OA_DEPARTMENT_CANDIDATES_INCOMPLETE',
    'OA did not return a complete, consistent page of enabled departments for this exact name.', { exitCode: 6 }); };
  if (!object(data) || data.current !== 1 || data.pageSize !== size || !Array.isArray(data.data) ||
    !Number.isSafeInteger(data.total) || data.total !== data.data.length || data.data.length > size) return incomplete();
  const seen = new Set<string>();
  return data.data.map((row: unknown) => {
    if (!object(row) || !isOaOrganizationId(row.id) || seen.has(row.id) || row.type !== 'department' || row.name !== name ||
      row.status !== true || row.is_delete !== false || row.invisible !== false || !isOaOrganizationId(row.subcompanyid) ||
      !isOaOrganizationId(row.parent)) return incomplete();
    seen.add(row.id);
    return { id: row.id, name, departmentId: null, departmentName: null, subcompanyId: row.subcompanyid, parentId: row.parent };
  });
}
