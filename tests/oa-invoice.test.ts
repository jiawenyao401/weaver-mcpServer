import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { OaInvoiceReader, runOaInvoiceQuery, runOaInvoiceInspect, type InvoiceQueryInput, type InvoiceInspectInput } from '../src/providers/oa/invoice.js';
import { OaBudget } from '../src/providers/oa/session.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaTransport } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';

const number = '26317000001832847861';
const entity = '9007199254740993123';
const operatorId = '9007199254740993999';
const privateMarker = 'PRIVATE_INVOICE_UPSTREAM_BODY';
const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;
const invoice = (id = entity, invoiceNumber = number) => ({ id, number: invoiceNumber, code: '',
  comm_info: { pro: { date: '2026-05-21', sreim: 0 }, price: { total: '1218.00' } } });
const reply = (data: unknown, extra: object = {}) => new Response(JSON.stringify({ message: { errcode: '0' }, data, ...extra }));
interface Options { timeoutMs?: number; signal?: AbortSignal }
function setup(t: TestContext, replies: (() => Response | Promise<Response>)[], options: Options = {}) {
  const budget = new OaBudget(options.timeoutMs ?? 3000, options.signal);
  t.after(() => budget.dispose());
  let current = true;
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 1, expiresAt: 2,
    query(fields = {}) { if (!current) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'Synthetic stale operator.', { exitCode: 6 }); return { ...fields, userid: operatorId }; },
    json() { throw new Error('Invoice reads require string userid, not numeric operator encoding.'); } };
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const transport = new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test', fetch: async (url, init) => {
    const response = replies[calls.length]; assert.ok(response, 'Unexpected extra invoice request');
    calls.push({ url: new URL(String(url)), init }); return response();
  } });
  const reader = new OaInvoiceReader({ budget, operator, tenantKey: 'SYNTHETIC_INVOICE_TENANT', request: (request, options) => {
    assert.equal(options?.signal, budget.signal); assert.equal(options?.preserveNumbers, true);
    return transport.request(request, async () => 'SYNTHETIC_ACCESS_TOKEN', options);
  } });
  return { reader, calls, invalidate: () => { current = false; } };
}
function safeFailure(error: unknown): boolean {
  assert.ok(error instanceof CliError); assert.equal(error.exitCode, 6); assert.equal(error.retryable, false);
  assert.equal(JSON.stringify(error).includes(privateMarker), false); return true;
}

test('versioned invoice query encodes the fixed OpenAPI body and preserves IDs and money source tokens', async t => {
  const f = setup(t, [() => reply({ total: 1, infos: [{ id: raw(entity), number, comm_info: {
    pro: { date: '2026-05-21', sreim: 2 }, price: { total: raw('123456789012345.1234567'), treim: '0.00', zreim: '1.00', reimingMoney: '2.50', reimedMoney: '3.75' },
  }, privateField: privateMarker }] })]);
  const result = await f.reader.query({ number });
  assert.deepEqual(result, { number, items: [{ id: entity, number, code: null, date: '2026-05-21', totalAmount: '123456789012345.1234567',
    reimbursement: { sreim: '2', treim: '0.00', zreim: '1.00', reimingMoney: '2.50', reimedMoney: '3.75' } }],
  coverage: { pagesRead: 1, recordsRead: 1, total: 1, complete: true, nextStart: null, scope: 'operator-visible', allReimbursementStates: true }, eligibility: 'unknown' });
  assert.equal(JSON.stringify(result).includes(privateMarker), false);
  const sent = f.calls[0]!;
  assert.equal(sent.url.pathname, '/papi/openapi/api/inc/biz/v1/sync');
  assert.equal(sent.url.searchParams.get('userid'), operatorId); assert.equal(sent.url.searchParams.get('access_token'), 'SYNTHETIC_ACCESS_TOKEN');
  assert.deepEqual(JSON.parse(String(sent.init?.body)), { content: number, sreim: '0', mask: 281474976710655, mext: 524287,
    page_size: 100, start_pos: 0, bill_type: 0, req_type: 1, flag: 0, userid: operatorId });
  const headers = new Headers(sent.init?.headers);
  assert.equal(headers.get('tenantKey'), 'SYNTHETIC_INVOICE_TENANT'); assert.equal(headers.get('cookie'), null); assert.equal(headers.get('token'), null);
});

test('confirmed zero-total responses normalize absent or null infos, but never positive missing pages', async t => {
  for (const data of [{ total: 0 }, { total: '0', infos: null }, { total: 0, infos: [] }]) {
    const result = await setup(t, [() => reply(data)]).reader.query({ number });
    assert.deepEqual(result.items, []); assert.equal(result.coverage.complete, true); assert.equal(result.eligibility, 'unknown');
  }
  for (const data of [{ total: 1 }, { total: '1', infos: null }, { total: 0, infos: {} }, {}, { total: '-1', infos: [] },
    { total: '01', infos: [] }, { total: '0\n', infos: [] }, { total: raw('1.0'), infos: [] }, { total: true, infos: [] }]) {
    await assert.rejects(setup(t, [() => reply(data)]).reader.query({ number }), safeFailure);
  }
});

test('query scans fuzzy matches for coverage but projects only the exact invoice number', async t => {
  const other = { ...invoice('17', 'other-fuzzy-number'), comm_info: { privateField: privateMarker, pro: [] } };
  const f = setup(t, [() => reply({ total: 2, infos: [other, invoice()] })]);
  const result = await f.reader.query({ number, pageSize: 2 });
  assert.equal(result.items.length, 1); assert.equal(result.items[0]?.id, entity); assert.equal(result.coverage.recordsRead, 2);
  assert.equal(JSON.stringify(result).includes('other-fuzzy-number'), false); assert.equal(JSON.stringify(result).includes(privateMarker), false);
});

test('query completes stable bounded pages and returns explicit incomplete coverage at the page budget', async t => {
  const first = () => reply({ total: 3, infos: [invoice('17'), invoice('18', 'other-number')] });
  const second = () => reply({ total: '3', infos: [invoice('19')] });
  const f = setup(t, [first, second]); const result = await f.reader.query({ number, pageSize: 2, maxPages: 2 });
  assert.deepEqual(result.items.map(row => row.id), ['17', '19']); assert.equal(result.coverage.complete, true);
  assert.equal(JSON.parse(String(f.calls[1]?.init?.body)).start_pos, 2);
  const bounded = setup(t, [first]); const partial = await bounded.reader.query({ number, pageSize: 2, maxPages: 1 });
  assert.deepEqual(partial.coverage, { pagesRead: 1, recordsRead: 2, total: 3, complete: false, nextStart: 2, scope: 'operator-visible', allReimbursementStates: true });
  assert.equal(bounded.calls.length, 1); assert.equal(partial.eligibility, 'unknown');
});

test('query rejects changing totals, repeated IDs, short conflicting pages and surplus rows without partial success', async t => {
  const good = () => reply({ total: 3, infos: [invoice('17'), invoice('18')] });
  for (const responses of [
    [good, () => reply({ total: 4, infos: [invoice('19'), invoice('20')] })],
    [good, () => reply({ total: 3, infos: [invoice('17')] })],
    [() => reply({ total: 3, infos: [invoice('17')] })],
    [() => reply({ total: 0, infos: [invoice('17')] })],
    [() => reply({ total: 3, infos: [invoice('17'), invoice('18'), invoice('19')] })],
  ]) await assert.rejects(setup(t, responses).reader.query({ number, pageSize: 2 }), safeFailure);
});

test('inspect reads one exact entity through the versioned path and leaves absent state fields unknown', async t => {
  const f = setup(t, [() => reply({ infos: [{ ret: { ret: 0 }, info: { id: raw(entity), number } }] })]);
  const result = await f.reader.inspect({ infoId: entity });
  assert.deepEqual(result, { item: { id: entity, number, code: null, date: null, totalAmount: null,
    reimbursement: { sreim: null, treim: null, zreim: null, reimingMoney: null, reimedMoney: null } }, eligibility: 'unknown' });
  assert.equal(f.calls[0]?.url.pathname, '/papi/openapi/api/inc/biz/v1/get');
  assert.deepEqual(JSON.parse(String(f.calls[0]?.init?.body)), { ids: [entity], userid: operatorId });
});

test('inspect requires unique matching info.id and explicit per-item success and does not use fid as fallback', async t => {
  const valid = { ret: { ret: 0 }, info: invoice() };
  for (const infos of [[], [valid, valid], [{ info: invoice() }], [{ ret: { ret: 403, message: privateMarker }, info: invoice() }],
    [{ ret: { ret: 0 }, info: invoice('17') }], [{ ret: { ret: 0 }, info: { fid: entity, number } }],
    [{ ret: { ret: 0 }, info: { ...invoice(), fid: '17' } }]]) {
    await assert.rejects(setup(t, [() => reply({ infos })]).reader.inspect({ infoId: entity }), safeFailure);
  }
});

test('source numeric identifiers are not normalized from exponents or fractions and malformed scalar fields fail safely', async t => {
  for (const row of [{ ...invoice(), id: raw('1e3') }, { ...invoice(), id: raw('1.0') }, { ...invoice(), id: '01' },
    { ...invoice(), id: '17\n' }, { ...invoice(), code: [] }, { ...invoice(), comm_info: { price: { total: true } } },
    { ...invoice(), comm_info: { pro: { sreim: {} } } }, { ...invoice(), comm_info: [] }]) {
    await assert.rejects(setup(t, [() => reply({ total: 1, infos: [row] })]).reader.query({ number }), safeFailure);
  }
});

test('data-level rejection, malformed success receipts and failure flags are never empty success', async t => {
  for (const data of [{ total: 0, res_base: { ret: 7, message: privateMarker } }, { total: 0, res_base: {} },
    { total: 0, fail: true }, { total: 0, fail: 'false' }, { total: 1, infos: [{ ...invoice(), ret: { ret: 7 } }] }]) {
    await assert.rejects(setup(t, [() => reply(data)]).reader.query({ number }), safeFailure);
  }
});

test('invalid query and inspect input is rejected before credentials, configuration or HTTP', async t => {
  const f = setup(t, []);
  for (const value of [null, {}, { number: '0'.repeat(20) }, { number: '1'.repeat(19) }, { number: number + '\n' },
    { number, userid: operatorId }, { number, pageSize: '2' }, { number, pageSize: 0 }, { number, pageSize: 101 },
    { number, maxPages: 11 }, { number, maxPages: 0 }]) {
    await assert.rejects(f.reader.query(value as InvoiceQueryInput), { code: 'OA_INVOICE_INPUT_INVALID', exitCode: 2 });
    await assert.rejects(runOaInvoiceQuery(value as InvoiceQueryInput, { config: { env: {} }, signal: new AbortController().signal }), { code: 'OA_INVOICE_INPUT_INVALID' });
  }
  for (const value of [null, {}, { infoId: '0' }, { infoId: '01' }, { infoId: '17\n' }, { infoId: entity, number }]) {
    await assert.rejects(f.reader.inspect(value as InvoiceInspectInput), { code: 'OA_INVOICE_INPUT_INVALID', exitCode: 2 });
    await assert.rejects(runOaInvoiceInspect(value as InvoiceInspectInput, { config: { env: {} }, signal: new AbortController().signal }), { code: 'OA_INVOICE_INPUT_INVALID' });
  }
  assert.equal(f.calls.length, 0);
});

test('permission and transient HTTP failures are dispatched only once without retries', async t => {
  for (const response of [() => new Response(JSON.stringify({ message: { errcode: '100010', errmsg: privateMarker } })),
    () => new Response(privateMarker, { status: 503 })]) {
    const f = setup(t, [response]); await assert.rejects(f.reader.query({ number })); assert.equal(f.calls.length, 1);
  }
});

test('operator invalidation and cancellation suppress late invoice data and stop subsequent pages', async t => {
  const staleBefore = setup(t, []); staleBefore.invalidate();
  await assert.rejects(staleBefore.reader.query({ number }), { code: 'OA_OPERATOR_VERIFICATION_STALE' }); assert.equal(staleBefore.calls.length, 0);
  const staleAfter = setup(t, [() => { staleAfter.invalidate(); return reply({ total: 0 }); }]);
  await assert.rejects(staleAfter.reader.query({ number }), { code: 'OA_OPERATOR_VERIFICATION_STALE' });
  const controller = new AbortController(); controller.abort(); const cancelled = setup(t, [], { signal: controller.signal });
  await assert.rejects(cancelled.reader.query({ number }), { code: 'CANCELLED', exitCode: 130 }); assert.equal(cancelled.calls.length, 0);
  const during = new AbortController(); const inFlight = setup(t, [() => { during.abort(); return reply({ total: 0 }); }], { signal: during.signal });
  await assert.rejects(inFlight.reader.query({ number }), { code: 'CANCELLED', exitCode: 130 }); assert.equal(inFlight.calls.length, 1);
});
