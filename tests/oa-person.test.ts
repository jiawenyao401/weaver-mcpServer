import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isOaOperatorId, OaPersonResolver } from '../src/providers/oa/person.js';
import type { OaRequest } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';

type ResolverOptions = ConstructorParameters<typeof OaPersonResolver>[0];
type Row = Record<string, unknown>;
interface Page { current: number; pageSize: number; total: number; data: Row[] }
interface Fixture {
  name: string;
  request: OaRequest;
  response: { body: { data: Page } };
}

const { cases } = JSON.parse(readFileSync(new URL('./fixtures/oa/person.json', import.meta.url), 'utf8')) as { cases: Fixture[] };
const idFixture = fixture('exact-by-id');
const firstPage = fixture('name-page-one-fuzzy-matches');
const secondPage = fixture('name-page-two-exact-match');
const name = '样例员工甲';
const id = '90001';

function fixture(name: string): Fixture {
  const result = cases.find(entry => entry.name === name);
  assert.ok(result, `Missing personnel fixture ${name}`);
  return result;
}

function withoutCredentials({ method, path, json }: OaRequest) {
  return { method, path, json };
}

function setup(responses: Record<string, unknown>[], options: Omit<ResolverOptions, 'request'> = {}) {
  const requests: OaRequest[] = [];
  const resolver = new OaPersonResolver({
    ...options,
    async request(request) {
      requests.push(request);
      const result = responses[requests.length - 1];
      assert.ok(result, 'unexpected personnel request');
      return result;
    },
  });
  return { resolver, requests };
}

test('ID lookup matches the published wire fixture and returns only name and operator ID', async () => {
  const row = { ...idFixture.response.body.data.data[0], department: 'synthetic private department', mobile: 'fixture private phone' };
  const { resolver, requests } = setup([{ data: { ...idFixture.response.body.data, data: [row] } }]);
  assert.deepEqual(await resolver.resolve({ id }), { operatorId: id, name });
  assert.deepEqual(requests, [withoutCredentials(idFixture.request)]);
});

test('applicant lookup reuses exact employee search and accepts only one valid primary department', async () => {
  const departmentId = '9007199254740993123';
  for (const [department, expected] of [[departmentId, departmentId], [[departmentId], departmentId],
    [undefined, null], [null, null], [[], null]] as const) {
    const row = { ...idFixture.response.body.data.data[0], department, otherDepartments: ['9007199254740993124'] };
    const { resolver, requests } = setup([{ data: { ...idFixture.response.body.data, data: [row] } }]);
    assert.deepEqual(await resolver.resolveApplicant(id), { operatorId: id, name, departmentId: expected });
    assert.deepEqual(requests, [withoutCredentials(idFixture.request)]);
  }
  for (const department of [[departmentId, '9007199254740993124'], [departmentId, departmentId], '', 123, '0', '9223372036854775808']) {
    const row = { ...idFixture.response.body.data.data[0], department };
    const { resolver } = setup([{ data: { ...idFixture.response.body.data, data: [row] } }]);
    await assert.rejects(resolver.resolveApplicant(id), { code: 'OA_APPLICANT_ORGANIZATION_INVALID' });
  }
});

test('ID is sent and returned as its original decimal string even beyond the JS safe integer range', async () => {
  const longId = '900719925474099312345';
  const { resolver, requests } = setup([{ data: { ...idFixture.response.body.data, data: [{ id: longId, username: name, userId: id }] } }]);
  assert.deepEqual(await resolver.resolve({ id: longId }), { operatorId: longId, name });
  assert.deepEqual(requests[0]?.json?.ids, [longId]);
});

test('name lookup reads all fixture pages before returning the exact match', async () => {
  const { resolver, requests } = setup([firstPage.response.body, secondPage.response.body], { pageSize: 2 });
  assert.deepEqual(await resolver.resolve({ name }), { operatorId: id, name });
  assert.deepEqual(requests, [withoutCredentials(firstPage.request), withoutCredentials(secondPage.request)]);
});

test('formal names use NFC, boundary trimming and whitespace folding, while case stays exact', async () => {
  const expected = 'Éva 示例';
  const { resolver, requests } = setup([{ data: { current: 1, pageSize: 2, total: 2, data: [
    { username: '  E\u0301va\u0085  示例  ', id },
    { username: 'éva 示例', id: '90002' },
  ] } }], { pageSize: 2 });
  assert.deepEqual(await resolver.resolve({ name: '  Éva\u3000\t示例\n' }), { operatorId: id, name: expected });
  assert.deepEqual(requests[0]?.json?.nameLikeList, [expected]);
});

test('fixture cases for no exact match, duplicate candidates, repeated IDs and missing pages fail closed', async () => {
  for (const [caseName, code] of [
    ['no-exact-match', 'OA_OPERATOR_NOT_FOUND'],
    ['zero-matches', 'OA_OPERATOR_NOT_FOUND'],
    ['duplicate-original-candidate', 'OA_OPERATOR_AMBIGUOUS'],
    ['duplicate-id-on-different-name', 'OA_OPERATOR_ID_INVALID'],
    ['blank-id-unique-name', 'OA_OPERATOR_ID_INVALID'],
    ['page-short-before-total', 'OA_PERSON_PAGINATION_INCOMPLETE'],
  ] as const) {
    const entry = fixture(caseName);
    const { resolver, requests } = setup([entry.response.body], { pageSize: 2 });
    await assert.rejects(resolver.resolve({ name }), { code, exitCode: 6 });
    assert.deepEqual(requests, [withoutCredentials(entry.request)]);
  }
});

test('an invalid-ID candidate still counts toward raw name ambiguity, including across pages', async () => {
  const exact = { username: name, id };
  const malformed = { username: name, user_id: id };
  const { resolver, requests } = setup([
    { data: { current: 1, pageSize: 1, total: 2, data: [exact] } },
    { data: { current: 2, pageSize: 1, total: 2, data: [malformed] } },
  ], { pageSize: 1 });
  await assert.rejects(resolver.resolve({ name }), { code: 'OA_OPERATOR_AMBIGUOUS', exitCode: 6 });
  assert.equal(requests.length, 2);
});

test('invalid or numeric personnel IDs cannot be replaced with another identity field', async () => {
  for (const rawId of [undefined, null, 90001, '0', '0001', `${id} `, `${id}\n`, `${id}\r`, `${id}\u2028`, '1'.repeat(129), '90001.0']) {
    const { resolver } = setup([{ data: { current: 1, pageSize: 1, total: 1, data: [
      { username: name, id: rawId, userId: id, user_id: id },
    ] } }], { pageSize: 1 });
    await assert.rejects(resolver.resolve({ name }), { code: 'OA_OPERATOR_ID_INVALID', exitCode: 6 });
  }
});

test('a unique exact candidate cannot hide a non-string ID on a neighbouring row', async () => {
  for (const input of [{ name }, { id }]) {
    for (const otherId of [90001, null, undefined]) {
      const { resolver } = setup([{ data: { current: 1, pageSize: 2, total: 2, data: [
        { username: name, id }, { username: '样例员工甲邻', id: otherId },
      ] } }], { pageSize: 2 });
      await assert.rejects(resolver.resolve(input), { code: 'OA_PERSON_RESPONSE_INVALID', exitCode: 6 });
    }
  }
});

test('ID lookup requires one raw strict match and rejects an equal numeric value or alias', async () => {
  const exact = { username: name, id };
  const variants: [Row[], string][] = [
    [[{ username: name, id: Number(id), user_id: id }], 'OA_OPERATOR_NOT_FOUND'],
    [[{ username: name, id: '90002', userId: id }], 'OA_OPERATOR_NOT_FOUND'],
    [[exact, { ...exact, username: '样例员工乙' }], 'OA_OPERATOR_AMBIGUOUS'],
  ];
  for (const [data, code] of variants) {
    const { resolver } = setup([{ data: { current: 1, pageSize: 2, total: data.length, data } }], { pageSize: 2 });
    await assert.rejects(resolver.resolve({ id }), { code, exitCode: 6 });
  }
});

test('rejects missing, conflicting or malformed selectors before making requests', async () => {
  const { resolver, requests } = setup([]);
  for (const input of [
    {}, { id, name }, { id: '' }, { id: '0' }, { id: '090001' }, { id: '1'.repeat(129) }, { id: 90001 },
    { id: `${id}\n` }, { id: `${id}\r` }, { id: `${id}\u2028` },
    { name: '   ' }, { name: '\0secret' }, { name: 'a'.repeat(257) }, { user_id: id },
  ]) {
    await assert.rejects(resolver.resolve(input as Parameters<OaPersonResolver['resolve']>[0]), {
      code: 'OA_PERSON_INPUT_INVALID', exitCode: 2,
    });
  }
  assert.deepEqual(requests, []);
});

test('the shared operator ID predicate validates the entire ASCII decimal string', () => {
  assert.equal(isOaOperatorId('1'), true);
  assert.equal(isOaOperatorId('1'.repeat(128)), true);
  for (const value of ['', '0', '0123', '1'.repeat(129), 123, '１２３', '123\n', '123\r', '123\u2028']) {
    assert.equal(isOaOperatorId(value), false);
  }
});

test('strict response types prevent a partial result when a page or row is malformed', async () => {
  const source = idFixture.response.body.data;
  for (const data of [
    null, { ...source, current: '1' }, { ...source, pageSize: 0 }, { ...source, pageSize: '100' },
    { ...source, total: -1 }, { ...source, total: 1.5 }, { ...source, total: Number.MAX_SAFE_INTEGER + 1 },
    { ...source, data: null }, { ...source, data: [null] }, { ...source, data: [{ id, name: 'synthetic private name' }] },
  ]) {
    const { resolver } = setup([{ data }]);
    await assert.rejects(resolver.resolve({ id }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'OA_PERSON_RESPONSE_INVALID');
      assert.equal(error.exitCode, 6);
      assert.doesNotMatch(error.message, /synthetic private name/);
      return true;
    });
  }
});

test('drifting page totals or coordinates, a short final page and excess rows reject a known match', async () => {
  const exact = idFixture.response.body.data.data[0]!;
  const pageOne = { current: 1, pageSize: 2, total: 3, data: [exact, { id: '90002', username: '样例员工乙' }] };
  const pageTwo = secondPage.response.body.data;
  for (const badPage of [
    { ...pageTwo, total: 4 }, { ...pageTwo, current: 1 }, { ...pageTwo, pageSize: 3 },
    { ...pageTwo, data: [] }, { ...pageTwo, data: [exact, exact] },
  ]) {
    const { resolver, requests } = setup([{ data: pageOne }, { data: badPage }], { pageSize: 2 });
    await assert.rejects(resolver.resolve({ name }), { code: 'OA_PERSON_PAGINATION_INCOMPLETE', exitCode: 6 });
    assert.equal(requests.length, 2);
  }
});

test('page and record limits stop before scanning an unbounded response', async () => {
  for (const options of [{ pageSize: 2, maxPages: 1 }, { pageSize: 2, maxRecords: 2 }]) {
    const { resolver, requests } = setup([firstPage.response.body], options);
    await assert.rejects(resolver.resolve({ name }), { code: 'OA_PERSON_LIMIT_EXCEEDED', exitCode: 6 });
    assert.equal(requests.length, 1);
  }
  const { resolver, requests } = setup([{ data: { current: 1, pageSize: 100, total: 10_001, data: [] } }]);
  await assert.rejects(resolver.resolve({ name }), { code: 'OA_PERSON_LIMIT_EXCEEDED', exitCode: 6 });
  assert.equal(requests[0]?.json?.pageSize, 100);
});

test('a later-page transport error wins over an apparent first-page match', async () => {
  let calls = 0;
  const resolver = new OaPersonResolver({ pageSize: 1, async request() {
    if (++calls === 2) throw new CliError('OA_PERMISSION_DENIED', 'OA denied this request.', { exitCode: 4 });
    return { data: { current: 1, pageSize: 1, total: 2, data: [{ username: name, id }] } };
  } });
  await assert.rejects(resolver.resolve({ name }), { code: 'OA_PERMISSION_DENIED', exitCode: 4 });
  assert.equal(calls, 2);
});

test('cancellation forwards the signal and stops further pages without returning partial data', async () => {
  const controller = new AbortController();
  let calls = 0;
  const resolver = new OaPersonResolver({ pageSize: 2, async request(_request, options) {
    calls++;
    assert.equal(options?.signal, controller.signal);
    controller.abort(new Error('synthetic private cancellation reason'));
    return firstPage.response.body;
  } });
  await assert.rejects(resolver.resolve({ name }, { signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, 'CANCELLED');
    assert.equal(error.exitCode, 130);
    assert.doesNotMatch(error.message, /private cancellation/);
    return true;
  });
  await assert.rejects(resolver.resolve({ name }, { signal: controller.signal }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(calls, 1);
});

test('a concurrent cancellation preserves an uncertain authentication outcome from the requester', async () => {
  const controller = new AbortController();
  let calls = 0;
  const resolver = new OaPersonResolver({ async request(_request, options) {
    calls++;
    assert.equal(options?.signal, controller.signal);
    controller.abort();
    throw new CliError('AUTH_SESSION_UNCERTAIN', 'The OA authentication result is uncertain.', { exitCode: 11 });
  } });
  await assert.rejects(resolver.resolve({ name }, { signal: controller.signal }), { code: 'AUTH_SESSION_UNCERTAIN', exitCode: 11 });
  assert.equal(calls, 1);
});
