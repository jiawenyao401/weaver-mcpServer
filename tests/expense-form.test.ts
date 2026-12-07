import { parseCreatedRequestId } from '../src/providers/oa/workflow.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildExpenseForm, buildLegacyExpenseForm, expenseFieldMappings, expenseFormId, expensePendingFacts, validateExpenseInput, validateExpenseMetadata, validateExpenseTextLimits, verifyExpenseDraft } from '../src/compat/oa-expense/expense-form.js';
import type { FormFieldsResult } from '../src/providers/oa/form.js';

const operatorId = '9007199254740993101';
const travelerId = '9007199254740993102';
const attachmentId = 'synthetic-file-1';
const requestId = '9007199254740993199';
const workflowId = '1302769933046546435';
const input = () => ({ mode: 'incomplete' as const, travelerName: '合成人员', applicationDate: '2026-11-07',
  reason: '已明确的差旅事由', destination: '已明确的目的地', travelDates: { start: '2026-05-18', end: '2026-05-20' },
  materials: [{ path: '/fixture/support.pdf', kind: 'support' as const }] });

function metadata(): FormFieldsResult {
  const source = JSON.parse(readFileSync(new URL('./fixtures/oa/travel-expense.json', import.meta.url), 'utf8')) as {
    template: { fieldGroups: Record<string, { subFormId?: string; fields: { fieldId: string; dataKey: string | null; component: string }[] }> };
  };
  const fields = Object.values(source.template.fieldGroups).flatMap(group => group.fields.map(field => ({
    fieldId: field.fieldId, dataKey: field.dataKey, componentKey: field.component,
    required: false, deleted: false, subFormId: group.subFormId ?? '-1',
  })));
  for (let i = 0; i < 8; i++) fields.push({ fieldId: '99000000000000000' + String(i), dataKey: 'syntheticExtra' + String(i),
    componentKey: 'Text', required: false, deleted: false, subFormId: '-1' });
  return { formId: expenseFormId, fields };
}

function draft(form = buildExpenseForm(input(), { operatorId, travelerId }, [attachmentId])) {
  const raw = { message: { errcode: 0, requestId: 'IGNORED_READ_TRACE' }, data: {
    requestId, workflowBaseInfo: { requestId, workflowId, userId: operatorId, flowStatus: { code: 6, desc: '待提交' } },
    formData: { form: { id: expenseFormId }, dataDetails: form.dataDetails.map(row => ({ ...structuredClone(row),
      ...(row.dataIndex ? { dataIndex: String(row.dataIndex) } : {}), formField: { id: row.fieldId }, privateValue: 'private-response-canary' })) },
    workflowRequestLogs: [],
  } };
  return { form, raw: raw as unknown as { message: Record<string, unknown>; data: Record<string, unknown> }, options: { requestId, workflowId, form } };
}

test('incomplete expense preserves known facts and separate identities without inventing financial or itinerary fields', () => {
  const result = buildExpenseForm(input(), { operatorId, travelerId }, [attachmentId]);
  assert.equal(result.formId, '1253299138274254854');
  assert.equal(expenseFormId, result.formId);
  assert.equal(result.module, 'workflow');
  assert.equal(result.dataDetails.length, 7);
  const rows = new Map(result.dataDetails.map(row => [row.fieldId, row]));
  assert.deepEqual(rows.get('1253299610586439685'), { fieldId: '1253299610586439685', dataOptions: [{ optionId: operatorId }] });
  assert.deepEqual(rows.get('1253299885531455493'), { fieldId: '1253299885531455493', dataIndex: 1, dataOptions: [{ optionId: travelerId }] });
  assert.deepEqual(rows.get('1253299885531455490'), { fieldId: '1253299885531455490', dataOptions: [{ optionId: attachmentId }] });
  assert.equal(rows.get('1253299610586439687')?.content, '2026-11-07');
  assert.equal(rows.get('1302769739714297858')?.content, '已明确的目的地');
  const reason = rows.get('1253299610586439688')?.content;
  assert.equal(reason, '用户提供日期范围：2026-05-18至2026-05-20；事由：已明确的差旅事由');
  assert.ok(typeof reason === 'string' && reason.length <= 100);
  assert.equal(reason.includes('合成人员'), false);
  assert.ok(expensePendingFacts.length > 0);
  assert.ok(expensePendingFacts.every(fact => !reason.includes(fact)));
  assert.equal(rows.get('1253301307157241868')?.content, expensePendingFacts.join('；'));
  assert.equal(JSON.stringify(result).includes('180.00'), false);
  assert.equal(rows.has('1253299610586439689'), false);
  assert.equal(rows.has('1266384292806893594'), false);
  assert.equal(rows.has('1253300757384650752'), false);
  assert.equal(rows.has('1261248478487396360'), false);
  assert.deepEqual(validateExpenseInput(input()), input());
});

test('confirmed expense notes use the existing trip note and retain the incomplete warning and exact readback', () => {
  const confirmedNotes = '餐补周一50元、周二100元、周三50元；机票和住宿本人报销，用车归指定人员';
  const source = { ...input(), confirmedNotes };
  assert.deepEqual(validateExpenseInput(source), source);
  const form = buildExpenseForm(source, { operatorId, travelerId }, [attachmentId]);
  const noteId = expenseFieldMappings.pending.fieldId;
  assert.deepEqual(form.dataDetails.find(row => row.fieldId === noteId), {
    fieldId: noteId, dataIndex: 1, content: `${confirmedNotes}；本单为不完整草稿，尚未完成报销，不得据此提交`,
  });
  const value = draft(form);
  const target = { ...value.options, confirmedNotes };
  assert.deepEqual(verifyExpenseDraft(value.raw, target), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  const row = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails.find(row => row.fieldId === noteId)!;
  row.content = '餐补周一50元；本单为不完整草稿，尚未完成报销，不得据此提交';
  assert.throws(() => verifyExpenseDraft(value.raw, target), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  assert.throws(() => verifyExpenseDraft(value.raw, { ...target, confirmedNotes: '其他安排' }), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  assert.equal(form.dataDetails.length, 7);
});

test('confirmed expense notes fit the OA UTF-16 limit without normalization or truncation', () => {
  const confirmedNotes = '😀'.repeat(37) + 'e\u0301字';
  assert.equal(confirmedNotes.length, 77);
  const source = { ...input(), confirmedNotes };
  const form = buildExpenseForm(source, { operatorId, travelerId }, [attachmentId]);
  const content = form.dataDetails.find(row => row.fieldId === expenseFieldMappings.pending.fieldId)!.content!;
  assert.equal(content.length, 100);
  assert.ok(content.startsWith(confirmedNotes));
  for (const bad of ['', '  ', '餐补\n住宿', '餐补\u2028住宿', '\ud800', '😀'.repeat(39), '字'.repeat(78)]) {
    assert.throws(() => validateExpenseInput({ ...input(), confirmedNotes: bad }), { code: 'OA_EXPENSE_INPUT_INVALID' });
  }
});

test('unknown travel dates can be omitted from an incomplete draft without adding a date range or changing the old renderer', () => {
  const { travelDates: _unknown, ...source } = input();
  assert.deepEqual(validateExpenseInput(source), source);
  const form = buildExpenseForm(source, { operatorId, travelerId }, [attachmentId]);
  assert.equal(form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)?.content, source.reason);
  const value = draft(form);
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  assert.throws(() => buildLegacyExpenseForm(source, { operatorId, travelerId }, [attachmentId]), { code: 'OA_EXPENSE_INPUT_INVALID' });
  for (const travelDates of [null, {}, { start: '2026-05-18' }, { end: '2026-05-20' }]) {
    assert.throws(() => validateExpenseInput({ ...source, travelDates }), { code: 'OA_EXPENSE_INPUT_INVALID' });
  }
});

test('an invoice-only intake can omit ordinary attachments while exact empty readbacks reject any unplanned attachment', () => {
  const source = { ...input(), materials: [] };
  assert.deepEqual(validateExpenseInput(source).materials, []);
  const form = buildExpenseForm(source, { operatorId, travelerId }, []);
  assert.equal(form.dataDetails.length, 6);
  assert.equal(form.dataDetails.some(row => row.fieldId === expenseFieldMappings.attachments.fieldId), false);
  const value = draft(form);
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  const rows = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails;
  rows.push({ fieldId: expenseFieldMappings.attachments.fieldId, dataOptions: [], content: null });
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  rows.at(-1)!.dataOptions = [{ optionId: 'unplanned-invoice-file' }];
  assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  rows.at(-1)!.dataOptions = []; rows.at(-1)!.content = 'unexpected attachment data';
  assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
});

test('legacy recovery accepts only the exact observed 100-character repeated notice truncation by explicit choice', () => {
  const form = buildLegacyExpenseForm(input(), { operatorId, travelerId }, [attachmentId]);
  const legacyReason = '被报销人：合成人员；用户提供日期范围：2026-05-18至2026-05-20；已知事由：已明确的差旅事由；待补充声明：实际行程及起止时刻待核实；票据归属、费用分类及可报金额待核实；补贴政策及领取情况待核实；收款人、开户行及账号待补充；结构化发票记录及验真尚未完成；本单为不完整草稿，尚未完成报销，不得据此提交';
  assert.equal(form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)?.content, legacyReason);
  const value = draft(form);
  const rows = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails;
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options, { allowLegacyRepeatedNoticeTruncation: true }),
    { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  rows.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content = legacyReason.slice(0, 100);
  assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options, { allowLegacyRepeatedNoticeTruncation: true }),
    { serverDefaultsPresent: false, repeatedNoticeTruncated: true });
});

test('new draft text limits reject oversized facts locally without truncating or changing legacy normalization', () => {
  for (const [count, length] of [[65, 99], [66, 100]] as const) {
    const value = { ...input(), reason: '事'.repeat(count), destination: '地'.repeat(100) };
    validateExpenseTextLimits(value);
    const form = buildExpenseForm(value, { operatorId, travelerId }, [attachmentId]);
    const reason = form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content!;
    assert.equal(reason.length, length);
    assert.ok(reason.endsWith(value.reason));
    assert.equal(form.dataDetails.find(row => row.fieldId === expenseFieldMappings.destination.fieldId)!.content, value.destination);
  }
  for (const value of [{ ...input(), reason: '事'.repeat(67) }, { ...input(), destination: '地'.repeat(101) },
    { ...input(), reason: '😀'.repeat(34) }, { ...input(), destination: '😀'.repeat(51) }]) {
    const before = structuredClone(value);
    assert.throws(() => validateExpenseTextLimits(value), { code: 'OA_EXPENSE_INPUT_INVALID', exitCode: 2 });
    assert.throws(() => buildExpenseForm(value, { operatorId, travelerId }, [attachmentId]), { code: 'OA_EXPENSE_INPUT_INVALID', exitCode: 2 });
    assert.deepEqual(validateExpenseInput(value), value);
    assert.doesNotThrow(() => buildLegacyExpenseForm(value, { operatorId, travelerId }, [attachmentId]));
    assert.deepEqual(value, before);
  }
  assert.doesNotThrow(() => validateExpenseTextLimits({ ...input(), reason: '😀'.repeat(33), destination: '😀'.repeat(50) }));
});

test('legacy notice compatibility rejects any unobserved truncation or loss of user facts and independent pending evidence', () => {
  for (const mutation of ['99', '101', 'different-prefix', 'missing-pending', 'changed-pending', 'truncated-pending', 'extra-file'] as const) {
    const value = draft(buildLegacyExpenseForm(input(), { operatorId, travelerId }, [attachmentId]));
    const rows = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails;
    const reason = rows.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!;
    reason.content = String(reason.content).slice(0, mutation === '99' ? 99 : mutation === '101' ? 101 : 100);
    if (mutation === 'different-prefix') reason.content = '变' + String(reason.content).slice(1);
    if (mutation === 'missing-pending') rows.splice(rows.findIndex(row => row.fieldId === expenseFieldMappings.pending.fieldId), 1);
    if (mutation === 'changed-pending') rows.find(row => row.fieldId === expenseFieldMappings.pending.fieldId)!.content = '已确认全部事实';
    if (mutation === 'truncated-pending') rows.find(row => row.fieldId === expenseFieldMappings.pending.fieldId)!.content = expensePendingFacts.join('；').slice(0, -1);
    if (mutation === 'extra-file') rows.find(row => row.fieldId === expenseFieldMappings.attachments.fieldId)!.dataOptions = [{ optionId: attachmentId }, { optionId: 'extra-file' }];
    assert.throws(() => verifyExpenseDraft(value.raw, value.options, { allowLegacyRepeatedNoticeTruncation: true }),
      { code: 'OA_EXPENSE_DRAFT_MISMATCH', exitCode: 6 });
  }
  for (const reason of ['用户事实'.repeat(20), '业务讨论；待补充声明：这仍是用户事实' + '用户事实'.repeat(20), '事'.repeat(51)]) {
    const value = draft(buildLegacyExpenseForm({ ...input(), reason }, { operatorId, travelerId }, [attachmentId]));
    const rows = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails;
    rows.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content =
      value.form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content!.slice(0, 100);
    assert.throws(() => verifyExpenseDraft(value.raw, value.options, { allowLegacyRepeatedNoticeTruncation: true }),
      { code: 'OA_EXPENSE_DRAFT_MISMATCH', exitCode: 6 });
  }
  const current = draft();
  current.form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content =
    '用户提供日期范围：2026-05-18至2026-05-20；事由：' + '事实'.repeat(40) + '；待补充声明：' + expensePendingFacts.join('；');
  (current.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails
    .find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content =
      current.form.dataDetails.find(row => row.fieldId === expenseFieldMappings.reason.fieldId)!.content!.slice(0, 100);
  assert.throws(() => verifyExpenseDraft(current.raw, current.options, { allowLegacyRepeatedNoticeTruncation: true }),
    { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
});

test('metadata fingerprint covers the full optional undeleted schema while fixing the seven selected fields', () => {
  const source = metadata();
  assert.equal(source.fields.length, 49);
  const fingerprint = validateExpenseMetadata(source);
  assert.match(fingerprint, /^[0-9a-f]{64}$/u);
  assert.equal(validateExpenseMetadata({ ...source, fields: [...source.fields].reverse() }), fingerprint);
  const changed = structuredClone(source);
  changed.fields.at(-1)!.componentKey = 'Money';
  assert.notEqual(validateExpenseMetadata(changed), fingerprint);
  for (const property of ['required', 'deleted'] as const) {
    for (const value of [true, null, undefined, 0, 'false']) {
      const bad = structuredClone(source);
      (bad.fields.at(-1)! as unknown as Record<string, unknown>)[property] = value;
      assert.throws(() => validateExpenseMetadata(bad), { code: 'OA_EXPENSE_METADATA_INVALID', exitCode: 6 });
    }
  }
  for (const property of ['fieldId', 'dataKey', 'componentKey', 'subFormId'] as const) {
    const bad = structuredClone(source);
    bad.fields.find(field => field.fieldId === '1253299885531455493')![property] = property === 'fieldId' ? '999' : 'wrong';
    assert.throws(() => validateExpenseMetadata(bad), { code: 'OA_EXPENSE_METADATA_INVALID', exitCode: 6 });
  }
  assert.throws(() => validateExpenseMetadata({ ...source, formId: '1' }), { code: 'OA_EXPENSE_METADATA_INVALID' });
  assert.throws(() => validateExpenseMetadata({ ...source, fields: source.fields.slice(1) }), { code: 'OA_EXPENSE_METADATA_INVALID' });
  assert.throws(() => validateExpenseMetadata({ ...source, fields: [...source.fields, source.fields[0]!] }), { code: 'OA_EXPENSE_METADATA_INVALID' });
});

test('create response uses only a canonical business request ID and rejects conflicting or invalid aliases', () => {
  const requestId = '9007199254740993199';
  assert.equal(parseCreatedRequestId({ message: { errcode: '0', requestId } }), requestId);
  assert.equal(parseCreatedRequestId({ requestId }), requestId);
  assert.equal(parseCreatedRequestId({ message: { requestId }, requestId }), requestId);
  for (const response of [null, {}, { message: { requestId: '0' } }, { requestId: 42 },
    { message: { requestId }, requestId: '2' }, { message: { requestId: 'invalid' }, requestId },
    { message: { requestId: null }, requestId }, { requestId: requestId + '\n' },
    { requestId: '01' }, { requestId: '1e3' }, { requestId: '1'.repeat(129) }]) {
    assert.throws(() => parseCreatedRequestId(response), { code: 'OA_EXPENSE_CREATE_RESPONSE_INVALID', exitCode: 6 });
  }
});

test('direct input calls reject fabricated financial fields, invalid calendar dates, paths and identity overrides', () => {
  for (const value of [{ ...input(), amount: '1.00' }, { ...input(), payment: { account: 'private-value' } },
    { ...input(), applicationDate: '2026-02-29' }, { ...input(), applicationDate: '0000-01-01' },
    { ...input(), travelDates: { start: '2026-05-21', end: '2026-05-20' } },
    { ...input(), travelDates: { start: '2026-04-31', end: '2026-05-20' } },
    { ...input(), travelDates: { ...input().travelDates, arrivalHour: '10' } },
    { ...input(), reason: '  ' }, { ...input(), travelerName: 'x\n' },
    { ...input(), materials: Array.from({ length: 11 }, (_, index) => ({ kind: 'support', path: `/fixture/${index}.pdf` })) },
    { ...input(), materials: [{ path: '/fixture/a.pdf', kind: 'ocr' }] },
    { ...input(), materials: [{ path: '/fixture/a.pdf', kind: 'support', fileId: 'fake' }] },
    { ...input(), materials: [{ path: '/fixture/a.pdf', kind: 'support' }, { path: '/fixture/a.pdf', kind: 'invoice' }] },
    { ...input(), userid: operatorId }, { ...input(), workflowId: '1279393955010846720' },
    { ...input(), applicationDate: '2026-11-07\n' }]) {
    assert.throws(() => validateExpenseInput(value), { code: 'OA_EXPENSE_INPUT_INVALID', exitCode: 2 });
    assert.throws(() => buildExpenseForm(value, { operatorId, travelerId }, [attachmentId]), { code: 'OA_EXPENSE_INPUT_INVALID', exitCode: 2 });
  }
  assert.equal(validateExpenseInput({ ...input(), applicationDate: '2024-02-29', travelerName: '  合成   人员 ' }).travelerName, '合成 人员');
  const original = input(); const copy = validateExpenseInput(original);
  copy.materials[0]!.path = 'different';
  assert.equal(original.materials[0]!.path, '/fixture/support.pdf');
  assert.ok(buildExpenseForm(input(), { operatorId, travelerId }, ['x'.repeat(256)]));
  for (const files of [[], [attachmentId, 'extra'], ['bad id'], ['bad\n'], ['x'.repeat(257)], ['path/id'], ['中文id']]) {
    assert.throws(() => buildExpenseForm(input(), { operatorId, travelerId }, files), { code: 'OA_EXPENSE_INPUT_INVALID' });
  }
  for (const identities of [{ operatorId: '1\n', travelerId }, { operatorId, travelerId: '01' },
    { operatorId, travelerId, userid: '1' }]) {
    assert.throws(() => buildExpenseForm(input(), identities, [attachmentId]), { code: 'OA_EXPENSE_INPUT_INVALID' });
  }
});

test('public field mappings are immutable and legacy single-option readbacks remain exact', () => {
  assert.ok(Object.isFrozen(expenseFieldMappings) && Object.values(expenseFieldMappings).every(Object.isFrozen));
  const value = draft();
  const form = value.raw.data.formData as { formId?: string; module?: string; dataDetails: Record<string, unknown>[] };
  form.formId = expenseFormId; form.module = 'workflow';
  for (const row of form.dataDetails) {
    delete row.fieldId;
    const options = row.dataOptions;
    if (Array.isArray(options) && options.length === 1) row.dataOptions = options[0];
  }
  assert.deepEqual(verifyExpenseDraft(value.raw, value.options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  form.module = 'fna';
  assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
});

test('full readback verifies the exact incomplete target and reports only harmless numeric server defaults', () => {
  const { raw, options } = draft();
  const before = structuredClone(raw);
  assert.deepEqual(verifyExpenseDraft(raw, options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  assert.deepEqual(raw, before);
  const form = raw.data.formData as { dataDetails: unknown[] };
  form.dataDetails.push({ formField: { id: '1253299610586439689', componentKey: 'Money' }, content: '0.00' });
  form.dataDetails.push({ formField: { id: '990000000000000001', componentKey: 'Text' }, content: null, dataOptions: [] });
  assert.deepEqual(verifyExpenseDraft(raw, options), { serverDefaultsPresent: true, repeatedNoticeTruncated: false });
  assert.equal('businessComplete' in verifyExpenseDraft(raw, options), false);
  for (const status of ['草稿', ' DRAFT ', 'pending', 'pending submission']) {
    const row = draft();
    (row.raw.data.workflowBaseInfo as Record<string, unknown>).flowStatus = status;
    assert.deepEqual(verifyExpenseDraft(row.raw, row.options), { serverDefaultsPresent: false, repeatedNoticeTruncated: false });
  }
});

test('readback rejects wrong objects, conflicting IDs and unproved pending states', () => {
  const changes: ((raw: ReturnType<typeof draft>['raw']) => void)[] = [
    raw => { raw.data.requestId = '2'; },
    raw => { (raw.data.workflowBaseInfo as Record<string, unknown>).requestId = '2'; },
    raw => { (raw.data.workflowBaseInfo as Record<string, unknown>).workflowId = '1279393955010846720'; },
    raw => { (raw.data.workflowBaseInfo as Record<string, unknown>).userId = travelerId; },
    raw => { (raw.data.formData as Record<string, unknown>).formId = '2'; },
    raw => { (raw.data.formData as Record<string, unknown>).form = { id: '1e3' }; },
    raw => { (raw.data.workflowBaseInfo as Record<string, unknown>).flowStatus = { code: 6 }; },
    raw => { (raw.data.workflowBaseInfo as Record<string, unknown>).flowStatus = { code: 6, desc: '审批中' }; },
    raw => { raw.data.workflowRequestLogs = [{ logType: 'SUBMIT' }]; },
  ];
  for (const change of changes) {
    const value = draft(); change(value.raw);
    assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH', exitCode: 6 });
  }
  for (const raw of [null, {}, { data: {} }, { data: { workflowBaseInfo: {}, formData: { dataDetails: [] } } }]) {
    assert.throws(() => verifyExpenseDraft(raw, draft().options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  }
});

test('readback never accepts a partial field match, duplicate rows, extra material or unrequested financial facts', () => {
  const extras = [
    { fieldId: '1253299610586439689', content: '0.01', formField: { componentKey: 'Money' } },
    { fieldId: '1253299610586439689', content: '1e-9999', formField: { componentKey: 'Money' } },
    { fieldId: '1266384292806893594', dataIndex: 1, content: 'private-bank-account', formField: { componentKey: 'Text' } },
    { fieldId: '1253300757384650752', dataIndex: 1, content: '2026-05-18 08', formField: { componentKey: 'DateComponent' } },
    { fieldId: '1253299885531455493', dataIndex: 2, dataOptions: [{ optionId: travelerId }] },
    { fieldId: '1261248478487396360', dataIndex: 1, dataOptions: [{ optionId: '999' }] },
    { fieldId: '990000000000000001', content: 'unrequested-value' },
  ];
  for (const extra of extras) {
    const value = draft();
    (value.raw.data.formData as { dataDetails: unknown[] }).dataDetails.push(extra);
    assert.throws(() => verifyExpenseDraft(value.raw, value.options), error => {
      assert.equal((error as { code: string }).code, 'OA_EXPENSE_DRAFT_MISMATCH');
      assert.doesNotMatch(JSON.stringify(error), /private-bank-account|unrequested-value|private-response-canary/);
      return true;
    });
  }
  for (const fault of ['missing', 'duplicate', 'attachment', 'reason', 'index', 'alias']) {
    const value = draft();
    const rows = (value.raw.data.formData as { dataDetails: Record<string, unknown>[] }).dataDetails;
    if (fault === 'missing') rows.shift();
    if (fault === 'duplicate') rows.push(structuredClone(rows[0]!));
    if (fault === 'attachment') rows.find(row => row.fieldId === '1253299885531455490')!.dataOptions = [{ optionId: attachmentId }, { optionId: 'extra-file' }];
    if (fault === 'reason') rows.find(row => row.fieldId === '1253299610586439688')!.content = 'changed';
    if (fault === 'index') rows.find(row => row.fieldId === '1253299885531455493')!.dataIndex = '1e0';
    if (fault === 'alias') rows[0]!.formField = { id: '999' };
    assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
  }
  const value = draft();
  value.form.dataDetails.push({ fieldId: '1253299610586439689', content: '0.00' });
  assert.throws(() => verifyExpenseDraft(value.raw, value.options), { code: 'OA_EXPENSE_DRAFT_MISMATCH' });
});
