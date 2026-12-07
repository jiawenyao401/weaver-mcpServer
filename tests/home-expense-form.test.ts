import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildHomeExpenseForm, homeExpenseFieldMappings as fields, homeExpenseFormId, homeExpenseMissingFacts,
  validateHomeExpenseInput, validateHomeExpenseMetadata, validateHomeExpenseTextLimits, verifyHomeExpenseDraft,
  type HomeExpenseInput, type HomeExpenseForm } from '../src/compat/oa-expense/home-expense-form.js';
import type { FormFieldsResult } from '../src/providers/oa/form.js';

const operatorId = '9007199254740993101', travelerId = '9007199254740993102', requestId = '9007199254740993199';
const workflowId = '1290510326722355255', file = 'synthetic-attachment-1';
const chengdu = { optionId: '691955639858126848,691956554887487506,691956554887487508', content: '中国/四川省/成都市' };
const shenzhen = { optionId: '691955639858126848,691956413153566728,691956421651226644', content: '中国/广东省/深圳市' };
function input(): HomeExpenseInput { return { expenseType: 'home-travel', mode: 'incomplete', reimburseeName: '合成人员', applicationDate: '2026-11-08', reason: '明确的往返居住地事由',
  trips: [{ origin: { ...shenzhen }, destination: { ...chengdu }, residence: { ...shenzhen }, departureTime: '2026-05-18 09', arrivalTime: '2026-05-18 12', transport: '飞机', documentCount: 1, note: '已有明确行程' },
    { origin: { ...chengdu }, residence: { ...shenzhen }, departureTime: '2026-05-20 18', transport: '动车', documentCount: 0 }],
  materials: [{ path: '/fixture/synthetic.pdf', kind: 'support' }] }; }
function metadata(): FormFieldsResult {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/oa/home-travel-draft.json', import.meta.url), 'utf8'));
  return structuredClone(fixture.metadata);
}
function saved(form: HomeExpenseForm = buildHomeExpenseForm(input(), { operatorId, travelerId }, [file])) {
  const raw: { data: { requestId: string; workflowBaseInfo: Record<string, unknown>; formData: { form: { id: string }; dataDetails: Record<string, unknown>[] }; workflowRequestLogs: unknown[] } } = {
    data: { requestId, workflowBaseInfo: { requestId, workflowId, userId: operatorId, flowStatus: { code: 6, desc: '待提交' } },
      formData: { form: { id: homeExpenseFormId }, dataDetails: form.dataDetails.map(row => ({ ...structuredClone(row),
        ...(row.dataIndex === undefined ? {} : { dataIndex: String(row.dataIndex) }), formField: { id: row.fieldId } })) }, workflowRequestLogs: [] } };
  return { raw, target: { requestId, workflowId, form } };
}
function row(value: ReturnType<typeof saved>, fieldId: string, index?: number): Record<string, unknown> {
  return value.raw.data.formData.dataDetails.find(item => item.fieldId === fieldId && (index === undefined ? item.dataIndex === undefined : item.dataIndex === String(index)))!;
}

test('home draft separates operator/reimbursee and ticket destination/residence while preserving every supplied row fact', () => {
  const value = input(), original = structuredClone(value), form = buildHomeExpenseForm(value, { operatorId, travelerId }, [file]);
  assert.equal(form.formId, homeExpenseFormId); assert.equal(form.formId, '1253331513746121491');
  const get = (id: string, index?: number) => form.dataDetails.find(item => item.fieldId === id && item.dataIndex === index);
  assert.deepEqual(get(fields.applicant.fieldId)?.dataOptions, [{ optionId: operatorId }]);
  for (const index of [1, 2]) assert.deepEqual(get(fields.reimbursee.fieldId, index)?.dataOptions, [{ optionId: travelerId }]);
  assert.deepEqual(get(fields.destination.fieldId, 1)?.dataOptions, [chengdu]);
  assert.deepEqual(get(fields.residence.fieldId, 1)?.dataOptions, [shenzhen]);
  assert.equal(get(fields.arrivalTime.fieldId, 1)?.content, '2026-05-18 12');
  assert.equal(get(fields.arrivalTime.fieldId, 2), undefined);
  assert.equal(get(fields.documentCount.fieldId, 2)?.content, '0');
  assert.equal(get(fields.reason.fieldId)?.content, value.reason);
  assert.match(get(fields.pending.fieldId, 2)!.content!, /待补：到达地点、到达时间/u);
  assert.ok(get(fields.pending.fieldId, 1)!.content!.startsWith('已有明确行程；'));
  assert.ok(get(fields.pending.fieldId, 1)!.content!.endsWith('不完整草稿，不得提交'));
  assert.ok(homeExpenseMissingFacts(value, true).some(item => item.includes('住宿')));
  for (const id of [fields.totalAmount.fieldId, fields.paymentAmount.fieldId, fields.bank.fieldId, fields.account.fieldId,
    fields.transportationAmount.fieldId, fields.lodgingAmount.fieldId, fields.otherAmount.fieldId, fields.rowTotal.fieldId, fields.invoice.fieldId]) {
    assert.equal(form.dataDetails.some(item => item.fieldId === id), false);
  }
  assert.deepEqual(value, original);
  assert.deepEqual(verifyHomeExpenseDraft(saved(form).raw, saved(form).target), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
});

test('home draft with no supporting files retains confirmed facts and rejects unexpected stored attachments', () => {
  const value = { ...input(), materials: [] };
  const form = buildHomeExpenseForm(value, { operatorId, travelerId }, []);
  assert.equal(form.dataDetails.some(item => item.fieldId === fields.attachments.fieldId), false);
  const snapshot = saved(form);
  assert.deepEqual(verifyHomeExpenseDraft(snapshot.raw, snapshot.target), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  snapshot.raw.data.formData.dataDetails.push({ fieldId: fields.attachments.fieldId, dataOptions: [], content: null });
  assert.equal(verifyHomeExpenseDraft(snapshot.raw, snapshot.target).serverDefaultsPresent, false);
  snapshot.raw.data.formData.dataDetails.at(-1)!.dataOptions = [{ optionId: 'unexpected-file' }];
  assert.throws(() => verifyHomeExpenseDraft(snapshot.raw, snapshot.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' });
});

test('home input rejects wrong expense type and unimplemented financial or identity overrides instead of silently dropping facts', () => {
  for (const bad of [{ ...input(), expenseType: 'travel' }, { ...input(), mode: 'complete' }, { ...input(), travelerName: '替代身份' },
    { ...input(), operatorId }, { ...input(), amount: '100.00' }, { ...input(), payment: { bank: '合成银行' } },
    { ...input(), trips: [{ ...input().trips[0], lodgingAmount: '0.00' }] }]) {
    assert.throws(() => validateHomeExpenseInput(bad), { code: 'OA_HOME_EXPENSE_INPUT_INVALID', exitCode: 2 });
  }
});

test('home date/hour and row chronology use actual calendar values and never estimate missing arrival', () => {
  for (const bad of [{ ...input(), applicationDate: '2026-02-29' }, { ...input(), applicationDate: '0000-01-01' },
    ...['2026-02-29 09', '2026-05-18 24', '2026-05-18 9', '2026-05-18T09', '2026-05-18 09:00'].map(departureTime => ({ ...input(), trips: [{ departureTime }] })),
    { ...input(), trips: [{ departureTime: '2026-05-19 09', arrivalTime: '2026-05-18 12' }] }]) {
    assert.throws(() => validateHomeExpenseInput(bad), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  }
  const good = { ...input(), applicationDate: '2024-02-29', trips: [{ departureTime: '2024-02-29 23', arrivalTime: '2024-03-01 00' }] };
  assert.doesNotThrow(() => validateHomeExpenseInput(good));
});

test('input snapshot normalization does not mutate caller fields and rejects duplicate files, duplicate rows and getters', () => {
  const value = { ...input(), reimburseeName: '  合成   人员  ', reason: '  明确事由  ' }, original = structuredClone(value);
  const normalized = validateHomeExpenseInput(value);
  assert.equal(normalized.reimburseeName, '合成 人员'); assert.equal(normalized.reason, '明确事由'); assert.deepEqual(value, original);
  for (const bad of [{ ...input(), materials: [{ path: '/same', kind: 'support' }, { path: '/same', kind: 'invoice' }] },
    { ...input(), trips: [input().trips[0], input().trips[0]] }, { ...input(), reason: '\ud800' }]) {
    assert.throws(() => validateHomeExpenseInput(bad), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  }
  let reads = 0; const accessor = { ...input(), get reason() { reads++; return 'hidden'; } };
  assert.throws(() => validateHomeExpenseInput(accessor), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' }); assert.equal(reads, 0);
});

test('home text limits count UTF16 including combined row notice and never truncate facts', () => {
  const base = input(); base.trips = [{ ...base.trips[0]!, note: '注' }];
  const length = buildHomeExpenseForm(base, { operatorId, travelerId }, [file]).dataDetails.at(-1)!.content!.length;
  const limit = 101 - length;
  const exact = { ...base, trips: [{ ...base.trips[0], note: '注'.repeat(limit) }] };
  assert.equal(buildHomeExpenseForm(exact, { operatorId, travelerId }, [file]).dataDetails.at(-1)!.content!.length, 100);
  assert.throws(() => validateHomeExpenseTextLimits({ ...base, trips: [{ ...base.trips[0], note: '注'.repeat(limit + 1) }] }), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  assert.throws(() => validateHomeExpenseTextLimits({ ...input(), reason: '😀'.repeat(51) }), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  assert.doesNotThrow(() => validateHomeExpenseTextLimits({ ...input(), reason: '😀'.repeat(50) }));
});

test('home metadata fixes all 37 observed field identities and fingerprints every optional undeleted field', () => {
  const value = metadata(); assert.equal(value.fields.length, 37);
  const hash = validateHomeExpenseMetadata(value); assert.match(hash, /^[a-f0-9]{64}$/u);
  assert.equal(validateHomeExpenseMetadata({ ...value, fields: [...value.fields].reverse() }), hash);
  for (const name of ['required', 'deleted'] as const) for (const invalid of [true, null, undefined]) {
    const bad = structuredClone(value); (bad.fields[0] as unknown as Record<string, unknown>)[name] = invalid;
    assert.throws(() => validateHomeExpenseMetadata(bad), { code: 'OA_HOME_EXPENSE_METADATA_INVALID' });
  }
  for (const field of [fields.residence, fields.destination, fields.lodgingAmount, fields.account]) {
    for (const name of ['dataKey', 'componentKey', 'subFormId'] as const) {
      const bad = structuredClone(value); bad.fields.find(item => item.fieldId === field.fieldId)![name] = 'wrong';
      assert.throws(() => validateHomeExpenseMetadata(bad), { code: 'OA_HOME_EXPENSE_METADATA_INVALID' });
    }
  }
  assert.throws(() => validateHomeExpenseMetadata({ ...value, formId: '1' }), { code: 'OA_HOME_EXPENSE_METADATA_INVALID' });
  assert.throws(() => validateHomeExpenseMetadata({ ...value, fields: value.fields.slice(1) }), { code: 'OA_HOME_EXPENSE_METADATA_INVALID' });
  assert.throws(() => validateHomeExpenseMetadata({ ...value, fields: [...value.fields, value.fields[0]!] }), { code: 'OA_HOME_EXPENSE_METADATA_INVALID' });
  const extra = { ...value, fields: [...value.fields, { fieldId: '99999', dataKey: 'optionalExtra', componentKey: 'Text', subFormId: '-1', required: false, deleted: false }] };
  assert.notEqual(validateHomeExpenseMetadata(extra), hash);
});

test('home readback rejects identity, target, owner, status, submit evidence and duplicate rows', () => {
  const mutations: ((value: ReturnType<typeof saved>) => void)[] = [
    value => { value.raw.data.workflowBaseInfo.userId = travelerId; },
    value => { value.raw.data.workflowBaseInfo.workflowId = '123'; },
    value => { value.raw.data.requestId = '123'; },
    value => { value.raw.data.formData.form.id = '1253299138274254854'; },
    value => { value.raw.data.workflowBaseInfo.flowStatus = { desc: '审批中' }; },
    value => { value.raw.data.workflowRequestLogs.push({ logType: 'SUBMIT' }); },
    value => { row(value, fields.applicant.fieldId).dataOptions = [{ optionId: travelerId }]; },
    value => { row(value, fields.reimbursee.fieldId, 1).dataOptions = [{ optionId: operatorId }]; },
    value => { value.raw.data.formData.dataDetails.push(structuredClone(row(value, fields.reason.fieldId))); },
    value => { row(value, fields.reason.fieldId).formField = { id: fields.applicationDate.fieldId }; },
    value => { row(value, fields.attachments.fieldId).dataOptions = [{ optionId: file }, { optionId: 'unexpected' }]; },
  ];
  for (const mutate of mutations) { const value = saved(); mutate(value); assert.throws(() => verifyHomeExpenseDraft(value.raw, value.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' }); }
});

test('home readback preserves explicit City labels, residence distinction, times and full pending notice', () => {
  for (const mutate of [
    (value: ReturnType<typeof saved>) => { row(value, fields.residence.fieldId, 1).dataOptions = [chengdu]; },
    (value: ReturnType<typeof saved>) => { row(value, fields.destination.fieldId, 1).dataOptions = [{ ...chengdu, content: shenzhen.content }]; },
    (value: ReturnType<typeof saved>) => { row(value, fields.destination.fieldId, 1).dataOptions = [{ optionId: chengdu.optionId }]; },
    (value: ReturnType<typeof saved>) => { row(value, fields.departureTime.fieldId, 1).content = '2026-05-18 10'; },
    (value: ReturnType<typeof saved>) => { row(value, fields.pending.fieldId, 1).content = String(row(value, fields.pending.fieldId, 1).content).slice(0, -1); },
  ]) { const value = saved(); mutate(value); assert.throws(() => verifyHomeExpenseDraft(value.raw, value.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' }); }
});

test('omitted fields may remain blank or numeric zero but cannot gain bank data, city options, dates or financial values', () => {
  for (const [fieldId, content, meta] of [[fields.totalAmount.fieldId, '0.00', {}], [fields.lodgingAmount.fieldId, '0e0', {}], [fields.invoiceAmount.fieldId, 0, {}]] as const) {
    const value = saved(); value.raw.data.formData.dataDetails.push({ fieldId, content, ...(fieldId === fields.totalAmount.fieldId ? {} : { dataIndex: '1' }), formField: { id: fieldId, ...meta } });
    assert.equal(verifyHomeExpenseDraft(value.raw, value.target).serverDefaultsPresent, true);
  }
  const blank = saved(); blank.raw.data.formData.dataDetails.push({ fieldId: fields.arrivalTime.fieldId, dataIndex: '2', content: null });
  assert.equal(verifyHomeExpenseDraft(blank.raw, blank.target).serverDefaultsPresent, false);
  for (const [fieldId, content, options, fakeType] of [[fields.bank.fieldId, '0', undefined, 'Money'], [fields.legacyAccount.fieldId, '0', undefined, 'Money'],
    [fields.totalAmount.fieldId, '1.00', undefined, 'Money'], [fields.arrivalTime.fieldId, '2026-05-20 20', undefined, 'DateComponent'],
    [fields.destination.fieldId, null, [shenzhen], 'City']] as const) {
    const value = saved(); value.raw.data.formData.dataDetails.push({ fieldId, ...(fieldId === fields.totalAmount.fieldId || fieldId === fields.legacyAccount.fieldId ? {} : { dataIndex: '2' }),
      content, dataOptions: options, formField: { id: fieldId, componentKey: fakeType } });
    assert.throws(() => verifyHomeExpenseDraft(value.raw, value.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' });
  }
});

test('build rejects wrong identity/file count and readback refuses fabricated target rows', () => {
  for (const identities of [{ operatorId: '', travelerId }, { operatorId, travelerId: '01' }, { operatorId, travelerId, arbitraryActor: '123' }]) {
    assert.throws(() => buildHomeExpenseForm(input(), identities, [file]), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  }
  assert.throws(() => buildHomeExpenseForm(input(), { operatorId, travelerId }, []), { code: 'OA_HOME_EXPENSE_INPUT_INVALID' });
  const value = saved(); value.target.form.dataDetails.find(item => item.fieldId === fields.residence.fieldId)!.dataOptions![0]!.content = chengdu.content;
  assert.throws(() => verifyHomeExpenseDraft(value.raw, value.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' });
});

test('current home draft verifies OA date and whole-hour display expansions and rejects a changed minute', () => {
  const data = saved();
  row(data, fields.applicationDate.fieldId).content = '2026-11-08 00:00:00';
  row(data, fields.departureTime.fieldId, 1).content = '2026-05-18 09:00:00';
  row(data, fields.arrivalTime.fieldId, 1).content = '2026-05-18 12:00';
  assert.throws(() => verifyHomeExpenseDraft(data.raw, data.target), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' });
  assert.equal(verifyHomeExpenseDraft(data.raw, data.target, { currentDates: true }).serverDefaultsPresent, false);
  row(data, fields.departureTime.fieldId, 1).content = '2026-05-18 09:01:00';
  assert.throws(() => verifyHomeExpenseDraft(data.raw, data.target, { currentDates: true }), { code: 'OA_HOME_EXPENSE_DRAFT_MISMATCH' });
});
