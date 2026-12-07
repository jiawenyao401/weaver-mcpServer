import { CliError } from '../../runtime/errors.js';
import type { OaCallOptions, OaRequest } from './transport.js';

interface PersonnelRow { id: unknown; name: string; department?: unknown; departmentInfo?: unknown }
type PersonInput = { id?: string; name?: string };
type PersonRequest = (request: OaRequest, options?: OaCallOptions) => Promise<Record<string, unknown>>;
type ResolvedPerson = { operatorId: string; name: string };

const endpoint = '/api/hrm/restful/queryEmployee';
const defaultPageSize = 100;
const pageLimit = 100;
const recordLimit = 10_000;

export function isOaOperatorId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && value[0] !== '0' && !/[^0-9]/u.test(value);
}

export function isOaOrganizationId(value: unknown): value is string {
  return isOaOperatorId(value) && value.length <= 19 && BigInt(value) <= 9223372036854775807n;
}

export function requireOaOperatorId(value: unknown): string {
  if (value === undefined) throw new CliError('OA_OPERATOR_REQUIRED', 'Configure an explicit OA operator ID before verification.', {
    exitCode: 2, hint: 'Resolve the intended OA person and explicitly set operatorId on the selected connection.',
  });
  if (!isOaOperatorId(value)) throw new CliError('OA_OPERATOR_INVALID', 'The configured OA operator ID is invalid.', { exitCode: 2 });
  return value;
}

function invalidInput(): never {
  throw new CliError('OA_PERSON_INPUT_INVALID', 'Provide exactly one valid OA personnel ID or formal name.', { exitCode: 2 });
}

function invalidResponse(): never {
  throw new CliError('OA_PERSON_RESPONSE_INVALID', 'OA returned an invalid personnel page.', { exitCode: 6 });
}

function incomplete(): never {
  throw new CliError('OA_PERSON_PAGINATION_INCOMPLETE', 'The complete OA personnel result could not be verified.', { exitCode: 6 });
}

function active(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError('CANCELLED', 'OA personnel resolution was cancelled.', { exitCode: 130 });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function normalizeName(value: string): string {
  return value.normalize('NFC').replace(/[\s\p{White_Space}]+/gu, ' ').trim();
}

function validName(value: string): boolean {
  return /^[^\u0000-\u001f\u007f-\u009f]{1,256}$/u.test(value);
}

function parsePage(response: unknown) {
  if (!object(response) || !object(response.data)) invalidResponse();
  const { current, pageSize, total, data } = response.data;
  if (!integer(current, 1) || !integer(pageSize, 1) || !integer(total, 0) || !Array.isArray(data)) invalidResponse();
  return { current, pageSize, total, rows: data as unknown[] };
}

/** Verify a unique OA personnel record across the complete bounded search. */
export class OaPersonResolver {
  readonly #request: PersonRequest;
  readonly #pageSize: number;
  readonly #maxPages: number;
  readonly #maxRecords: number;

  constructor(options: { request: PersonRequest; pageSize?: number; maxPages?: number; maxRecords?: number }) {
    this.#request = options.request;
    this.#pageSize = options.pageSize ?? defaultPageSize;
    this.#maxPages = options.maxPages ?? pageLimit;
    this.#maxRecords = options.maxRecords ?? recordLimit;
    if (!integer(this.#pageSize, 1, 1000) || !integer(this.#maxPages, 1, pageLimit) ||
        !integer(this.#maxRecords, 1, recordLimit)) invalidInput();
  }

  async resolve(input: PersonInput, options: OaCallOptions = {}): Promise<ResolvedPerson> {
    const { id, name } = await this.#resolve(input, options, false);
    return { operatorId: id, name };
  }

  /** Read the main department only from the same exact personnel record used to verify the applicant. */
  async resolveApplicant(id: string, options: OaCallOptions = {}, departmentMode: 'required-if-present' | 'if-known' = 'required-if-present'):
    Promise<ResolvedPerson & { departmentId: string | null }> {
    if (!isOaOperatorId(id)) invalidInput();
    const person = await this.#resolve({ id }, options, true);
    const { department } = person;
    if (department == null || (Array.isArray(department) && department.length === 0)) {
      return { operatorId: person.id, name: person.name, departmentId: null };
    }
    const departmentId = Array.isArray(department) && department.length === 1 ? department[0] : department;
    if (!isOaOrganizationId(departmentId)) {
      if (departmentMode === 'if-known') return { operatorId: person.id, name: person.name, departmentId: null };
      throw new CliError('OA_APPLICANT_ORGANIZATION_INVALID', 'OA did not return one valid primary department for the applicant.', { exitCode: 6 });
    }
    return { operatorId: person.id, name: person.name, departmentId };
  }

  async #resolve(input: PersonInput, options: OaCallOptions, includeDepartment: boolean): Promise<{ id: string; name: string; department?: unknown }> {
    const { candidates, idCounts, nonStringId } = await this.#find(input, options, includeDepartment);
    if (candidates.length === 0) throw new CliError('OA_OPERATOR_NOT_FOUND', 'No exact OA personnel record was found.', { exitCode: 6 });
    if (candidates.length !== 1) throw new CliError('OA_OPERATOR_AMBIGUOUS', 'More than one exact OA personnel record was found.', { exitCode: 6 });
    const candidate = candidates[0]!;
    if (!isOaOperatorId(candidate.id) || idCounts.get(candidate.id) !== 1) {
      throw new CliError('OA_OPERATOR_ID_INVALID', 'The matching OA personnel record has an invalid or repeated ID.', { exitCode: 6 });
    }
    if (nonStringId) invalidResponse();
    return { ...candidate, id: candidate.id };
  }

  async candidates(name: string, options: OaCallOptions = {}) {
    const { candidates, idCounts, nonStringId } = await this.#find({ name }, options, true, true);
    if (nonStringId || candidates.length > 100) incomplete();
    return candidates.map(row => {
      if (!isOaOrganizationId(row.id) || idCounts.get(row.id) !== 1) invalidResponse();
      const department = Array.isArray(row.department) && row.department.length === 1 ? row.department[0] : row.department;
      if (department != null && !isOaOrganizationId(department) && !(Array.isArray(department) && department.length === 0)) invalidResponse();
      const departmentId = isOaOrganizationId(department) ? department : null;
      const info = Array.isArray(row.departmentInfo) && row.departmentInfo.length === 1 ? row.departmentInfo[0] : row.departmentInfo;
      const departmentName = object(info) && info.id === departmentId && typeof info.name === 'string' && validName(info.name) ? info.name : null;
      return { id: row.id, name: row.name, departmentId, departmentName, subcompanyId: null, parentId: null };
    });
  }

  async #find(input: PersonInput, options: OaCallOptions, includeDepartment: boolean, forSelection = false) {
    const { signal } = options;
    active(signal);
    if (!object(input) || Object.keys(input).length !== 1) invalidInput();
    const id = Object.hasOwn(input, 'id') ? input.id : undefined;
    const name = Object.hasOwn(input, 'name') && typeof input.name === 'string' && /^.{1,256}$/su.test(input.name)
      ? normalizeName(input.name) : undefined;
    if (id !== undefined ? !isOaOperatorId(id) : name === undefined || !validName(name)) invalidInput();

    const candidates: PersonnelRow[] = [];
    const idCounts = new Map<string, number>();
    let nonStringId = false;
    let total: number | undefined;
    let seen = 0;
    for (let current = 1; ; current++) {
      active(signal);
      const json = id === undefined
        ? { nameLikeList: [name], current, pageSize: this.#pageSize, ...(forSelection ? { userStatusList: ['normal'],
          needReturnBrowserInfo: true, returnFieldList: ['id', 'username', 'department'] } : {}) }
        : { ids: [id], current, pageSize: this.#pageSize, returnFieldList: ['id', 'username', 'department'] };
      const response = await this.#request({ method: 'POST', path: endpoint, json }, signal ? { signal } : undefined);
      active(signal);
      const page = parsePage(response);
      if (page.current !== current || page.pageSize !== this.#pageSize || (total !== undefined && page.total !== total)) incomplete();
      total = page.total;
      if (total > this.#maxRecords || Math.ceil(total / this.#pageSize) > this.#maxPages) {
        throw new CliError('OA_PERSON_LIMIT_EXCEEDED', 'The OA personnel search exceeds its page or record limit.', { exitCode: 6 });
      }
      if (page.rows.length !== Math.min(this.#pageSize, total - seen)) incomplete();
      for (const row of page.rows) {
        if (!object(row) || typeof row.username !== 'string') invalidResponse();
        const candidateName = normalizeName(row.username);
        if (!validName(candidateName)) invalidResponse();
        const candidateId = Object.hasOwn(row, 'id') ? row.id : undefined;
        if (typeof candidateId === 'string') idCounts.set(candidateId, (idCounts.get(candidateId) ?? 0) + 1);
        else nonStringId = true;
        if (id === undefined ? candidateName === name : candidateId === id) {
          candidates.push({ id: candidateId, name: candidateName, ...(includeDepartment ? { department: row.department } : {}), ...(forSelection ? { departmentInfo: row.departmentInfo } : {}) });
        }
      }
      seen += page.rows.length;
      if (seen === total) break;
    }
    active(signal);
    return { candidates, idCounts, nonStringId };
  }
}
