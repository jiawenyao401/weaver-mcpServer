import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { OaExpenseInvoiceGuard, type ExpenseInvoiceGuardInput } from '../src/providers/oa/invoice-eligibility.js';
import { OaInvoiceReader } from '../src/providers/oa/invoice.js';
import { OaBudget, type OaClient } from '../src/providers/oa/session.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import type { OaRequest } from '../src/providers/oa/transport.js';
import { failureEnvelope } from '../src/runtime/envelope.js';
import { CliError } from '../src/runtime/errors.js';

const actor = '9007199254740993123', entity = '9007199254740993124', number = '26317000000000000017';
const facts: ExpenseInvoiceGuardInput = { infoId: entity, number, date: '2026-05-21', buyer: 'Synthetic buyer', totalAmount: '1218.00' };
const CANARY = 'PRIVATE_UPSTREAM_INVOICE_GUARD';
const info = () => ({ id: entity, number, comm_info: { pro: { date: facts.date, sreim: '0', valid: true },
  price: { total: '1218.00000', treim: '0.00', zreim: '0' } as Record<string, unknown>, buyer: { company: facts.buyer } }, modify_info: { del: '0' }, private: CANARY });
function blankAmounts(row: ReturnType<typeof info>): void {
  row.comm_info.price.treim = '';
  row.comm_info.price.zreim = '';
}
const payload = (data: unknown) => ({ message: { errcode: '0' }, data, private: CANARY });
function fixture(t: TestContext, change?: (value: ReturnType<typeof info>) => void, extra: {
  duplicate?: boolean; incomplete?: boolean; failure?: boolean; stale?: boolean; changeVisible?: (value: ReturnType<typeof info>) => void;
} = {}) {
  const budget = new OaBudget(3000); t.after(() => budget.dispose());
  const calls: OaRequest[] = []; let active = true;
  const operator: VerifiedOaOperator = { operatorId: actor, verifiedAt: 1, expiresAt: 2,
    query: (fields = {}) => { if (!active) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', CANARY); return { ...fields, userid: actor }; }, json: () => { throw Error('Numeric userid is not the read protocol'); } };
  const request: OaClient['request'] = async (request, options) => {
    assert.equal(options?.signal, budget.signal); assert.equal(options?.preserveNumbers, true); calls.push(request);
    assert.equal(request.tenantKey, 'test-tenant'); assert.equal(request.query?.userid, actor); assert.equal(request.json?.userid, actor);
    if (request.path.endsWith('/sync')) {
      const row = info();
      extra.changeVisible?.(row);
      return payload({ total: extra.incomplete ? 1001 : extra.duplicate ? 2 : 1,
        infos: extra.incomplete ? Array.from({ length: 100 }, (_, i) => ({ ...row, id: String(1000 + (calls.length - 1) * 100 + i) }))
          : extra.duplicate ? [row, { ...row, id: '19' }] : [row] });
    }
    const row = info(); change?.(row); if (extra.stale) active = false;
    return payload({ infos: [{ ret: { ret: extra.failure ? '1705' : '0', message: CANARY }, info: row }] });
  };
  const guard = new OaExpenseInvoiceGuard({ client: { request, budget, profile: { connection: { tenantKey: 'test-tenant' } } }, operator });
  const reader = new OaInvoiceReader({ request, budget, operator, tenantKey: 'test-tenant' });
  return { guard, reader, calls };
}
function failure(code?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError); if (code) assert.equal(error.code, code);
    assert.equal((error.message + JSON.stringify(error)).includes(CANARY), false); assert.equal(error.retryable, false); return true;
  };
}

test('guard establishes complete unique visible identity, exact facts, explicit unused/deletion and genuine validity', async t => {
  const f = fixture(t); const result = await f.guard.check([facts]);
  assert.deepEqual(result.invoices, [{ infoId: entity, number, usage: 'unused', authenticityVerified: true }]);
  assert.equal(result.allAuthentic, true); assert.equal(result.scope, 'operator-visible'); assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(result).includes(CANARY), false); assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1]?.json, { ids: [entity], userid: actor }); assert.equal(Object.isFrozen(result), true);
});

test('the verified blank amount dialect requires exact corroboration from the pool and invoice detail', async t => {
  const f = fixture(t, blankAmounts, { changeVisible: blankAmounts });
  assert.equal(await f.guard.match(facts), entity);
  assert.equal((await f.guard.check([facts])).invoices[0]?.usage, 'unused');
  assert.equal(f.calls.length, 4);
  const publicResult = await f.reader.query({ number });
  assert.equal(publicResult.eligibility, 'unknown');
  assert.deepEqual(publicResult.items[0]?.reimbursement, { sreim: '0', treim: null, zreim: null, reimingMoney: null, reimedMoney: null });
  assert.equal(JSON.stringify(publicResult).includes(CANARY), false);
});

test('blank amounts cannot bypass unsupported values, unavailable state, deletion or alternate amount evidence', async t => {
  type Change = (row: ReturnType<typeof info>) => void;
  const changes: [Change | undefined, Change | undefined, string][] = [
    [blankAmounts, undefined, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { row.comm_info.price.treim = ''; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); delete row.comm_info.price.zreim; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); row.comm_info.price.zreim = null; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); delete (row.comm_info.pro as Record<string, unknown>).sreim; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); row.modify_info.del = '1'; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); row.comm_info.price.reimedMoney = null; }, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [blankAmounts, row => { blankAmounts(row); row.comm_info.price.reimingMoney = '0.01'; }, 'OA_EXPENSE_INVOICE_IN_USE'],
    [row => { row.comm_info.price.treim = ''; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [row => { blankAmounts(row); row.comm_info.price.treim = null; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [row => { blankAmounts(row); delete row.comm_info.price.treim; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [row => { blankAmounts(row); row.comm_info.price.treim = ' '; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [row => { blankAmounts(row); row.comm_info.price.reimedMoney = null; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
    [row => { blankAmounts(row); row.comm_info.price.reimingMoney = '0.01'; }, blankAmounts, 'OA_EXPENSE_INVOICE_IN_USE'],
    [row => { blankAmounts(row); row.comm_info.pro.sreim = '1'; }, blankAmounts, 'OA_EXPENSE_INVOICE_IN_USE'],
    [row => { blankAmounts(row); row.modify_info.del = '1'; }, blankAmounts, 'OA_EXPENSE_INVOICE_DELETED'],
    [row => { blankAmounts(row); row.modify_info = {} as { del: string }; }, blankAmounts, 'OA_EXPENSE_INVOICE_USAGE_UNKNOWN'],
  ];
  for (const [changeDetail, changeVisible, code] of changes) {
    const f = fixture(t, changeDetail, changeVisible === undefined ? {} : { changeVisible });
    await assert.rejects(f.guard.match(facts), failure(code));
  }
});

test('missing required usage amounts, nonzero state, unsupported decimal and missing deletion evidence never become unused', async t => {
  const variations: ((value: ReturnType<typeof info>) => void)[] = [
    value => { delete value.comm_info.price.treim; }, value => { delete value.comm_info.price.zreim; },
    value => { value.comm_info.price.treim = null; }, value => { value.comm_info.price.zreim = '0.001'; },
    value => { value.comm_info.pro.sreim = '1'; }, value => { value.comm_info.pro.sreim = '2'; },
    value => { value.comm_info.price.treim = '1.00'; }, value => { value.comm_info.price.zreim = '0.01'; },
    value => { value.comm_info.price.treim = '-0'; }, value => { value.comm_info.price.treim = '0e0'; },
    value => { value.modify_info = {} as { del: string }; }, value => { value.modify_info.del = '1'; },
    value => { value.comm_info.price.reimingMoney = '0.01'; }, value => { value.comm_info.price.reimedMoney = null; },
  ];
  for (const change of variations) await assert.rejects(fixture(t, change).guard.check([facts]), failure());
});

test('unknown invoice usage returns only fixed missing or invalid OA field paths in the public error', async t => {
  const f = fixture(t, row => {
    delete (row.comm_info.pro as Record<string, unknown>).sreim;
    row.comm_info.price.treim = '0.01';
    row.comm_info.price.zreim = CANARY;
    row.comm_info.price.reimedMoney = null;
    row.modify_info = {} as { del: string };
  });
  await assert.rejects(f.guard.match(facts), (error: unknown) => {
    failure('OA_EXPENSE_INVOICE_USAGE_UNKNOWN')(error);
    const { envelope, exitCode } = failureEnvelope('oa.invoice.match', error, 'local-request');
    assert.equal(exitCode, 6);
    assert.deepEqual(envelope.error.details, { issues: [
      { path: '/comm_info/pro/sreim', code: 'MISSING_FIELD', expected: 'required-field' },
      { path: '/comm_info/price/zreim', code: 'INVALID_VALUE', expected: 'schema-defined-value' },
      { path: '/comm_info/price/reimedMoney', code: 'INVALID_VALUE', expected: 'schema-defined-value' },
      { path: '/modify_info/del', code: 'MISSING_FIELD', expected: 'required-field' },
    ], truncated: false });
    for (const value of [actor, entity, number, facts.buyer, CANARY, '0.01']) assert.ok(!JSON.stringify(envelope).includes(value));
    return true;
  });
  assert.equal(f.calls.length, 2);

  const visible = fixture(t, undefined, { changeVisible: row => { row.comm_info.pro.sreim = CANARY; } });
  await assert.rejects(visible.guard.match(facts), (error: unknown) => {
    failure('OA_EXPENSE_INVOICE_USAGE_UNKNOWN')(error);
    const { envelope } = failureEnvelope('oa.invoice.match', error, 'local-request');
    assert.deepEqual(envelope.error.details?.issues, [
      { path: '/comm_info/pro/sreim', code: 'INVALID_VALUE', expected: 'schema-defined-value' },
    ]);
    return true;
  });
  assert.equal(visible.calls.length, 1);

  const occupied = fixture(t, row => { row.comm_info.pro.sreim = '1'; delete row.comm_info.price.treim; });
  await assert.rejects(occupied.guard.match(facts), failure('OA_EXPENSE_INVOICE_IN_USE'));
});

test('optional aliases may be absent, but every provided alias must explicitly equal zero', async t => {
  const f = fixture(t, value => { value.comm_info.price.reimingMoney = '0.0000'; value.comm_info.price.reimedMoney = '0'; });
  assert.equal((await f.guard.check([facts])).allAuthentic, true);
});

test('per-item success, arbitrary success words and guessed flags cannot stand in for authenticity', async t => {
  for (const value of [undefined, false, '0', 'success', 'valid', 'TRUE', ' true ', '1.0']) {
    const f = fixture(t, row => { (row.comm_info.pro as Record<string, unknown>).valid = value; });
    await assert.rejects(f.guard.check([facts]), failure('OA_EXPENSE_INVOICE_AUTHENTICITY_REQUIRED'));
    const observation = await f.guard.check([facts], { requireAuthenticity: false });
    assert.equal(observation.allAuthentic, false); assert.equal(observation.invoices[0]?.authenticityVerified, false);
  }
  for (const value of [true, 1, '1', 'true']) {
    const f = fixture(t, row => { (row.comm_info.pro as Record<string, unknown>).valid = value; });
    assert.equal((await f.guard.check([facts])).allAuthentic, true);
  }
});

test('facts, unique identity and per-item receipt are independently mandatory', async t => {
  for (const change of [
    (value: ReturnType<typeof info>) => { value.id = '17'; },
    (value: ReturnType<typeof info>) => { value.number = '26317000000000000018'; },
    (value: ReturnType<typeof info>) => { value.comm_info.pro.date = '2026-05-20'; },
    (value: ReturnType<typeof info>) => { value.comm_info.buyer.company = 'Other buyer'; },
    (value: ReturnType<typeof info>) => { value.comm_info.price.total = '1218.001'; },
  ]) await assert.rejects(fixture(t, change).guard.check([facts]), failure('OA_EXPENSE_INVOICE_FACT_MISMATCH'));
  await assert.rejects(fixture(t, undefined, { duplicate: true }).guard.check([facts]), failure('OA_EXPENSE_INVOICE_NOT_UNIQUE'));
  await assert.rejects(fixture(t, undefined, { incomplete: true }).guard.check([facts]), failure('OA_EXPENSE_INVOICE_VISIBILITY_INCOMPLETE'));
  await assert.rejects(fixture(t, undefined, { failure: true }).guard.check([facts]), failure('OA_EXPENSE_INVOICE_GUARD_RESPONSE_INVALID'));
});

test('invalid batch input fails before requests and empty invoices do not invent a remote check', async t => {
  const f = fixture(t);
  for (const value of [[facts, facts], [{ ...facts, infoId: '0' }], [{ ...facts, number: '0'.repeat(20) }], [{ ...facts, totalAmount: '0.00' }], [{ ...facts, date: '2026-02-30' }]]) {
    await assert.rejects(f.guard.check(value), failure('OA_EXPENSE_INVOICE_GUARD_INPUT_INVALID'));
  }
  assert.equal(f.calls.length, 0); assert.equal((await f.guard.check([])).invoices.length, 0); assert.equal(f.calls.length, 0);
});
