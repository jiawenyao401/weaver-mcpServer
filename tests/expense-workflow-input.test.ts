import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { defaultExpenseInputSchema, hasWorkflowInvoices, validateExpenseWorkflowInput } from '../src/compat/oa-expense/expense-workflow-input.js';

const fact = (value: string) => ({ value, evidence: [{ page: 1, quote: value }] });
function input() {
  return { mode: 'incomplete', travelerName: ' Synthetic traveler ', applicationDate: '2026-11-08', reason: ' Confirmed trip ',
    destination: ' Confirmed destination ', travelDates: { start: '2026-05-18', end: '2026-05-21' },
    materials: [{ kind: 'support', path: '/fixture/application.pdf' },
      { kind: 'invoice', path: '/fixture/invoice.pdf', sha256: 'a'.repeat(64), invoice: { format: 'cn-20-digit', currency: 'CNY',
        number: fact('26317000000000000017'), date: fact('2026-05-18'), buyer: fact('Synthetic buyer'), totalAmount: fact('10.00') } }],
  };
}
const valid = new Ajv({ strict: true }).compile(defaultExpenseInputSchema);
function rejected(value: unknown) { assert.throws(() => validateExpenseWorkflowInput(value), { code: 'OA_EXPENSE_WORKFLOW_INPUT_INVALID' }); }

test('the default draft schema retains legacy headers and support-only inputs while accepting fact-bound invoices in the same entry', () => {
  assert.ok(defaultExpenseInputSchema.properties.materials);
  assert.ok(defaultExpenseInputSchema.required.includes('materials'));
  assert.equal(valid(input()), true);
  for (const materials of [[], [{ kind: 'support', path: '/fixture/support.pdf' }], [{ kind: 'invoice', path: '/fixture/legacy.pdf' }]]) {
    const value = { ...input(), materials }; assert.equal(valid(value), true); assert.equal(hasWorkflowInvoices(value), false);
  }
  const prepared = { ...input(), operation: 'oa.expense.draft' }; assert.equal(valid(prepared), false);
});

test('mixed drafts accept Word only in the support attachment role', () => {
  for (const extension of ['doc', 'docx']) {
    const source = input();
    const word = `/fixture/support.${extension}`;
    source.materials[0]!.path = word;
    assert.equal(valid(source), true);
    assert.equal(validateExpenseWorkflowInput(source).materials[0]!.path, word);
    source.materials[1]!.path = word;
    assert.equal(valid(source), false);
    rejected(source);
  }
});

test('fact-bound invoices select the workflow even when malformed, instead of falling back into ordinary attachments', () => {
  const value = input(); assert.equal(hasWorkflowInvoices(value), true);
  assert.equal(hasWorkflowInvoices({ materials: [{ kind: 'invoice', path: '/fixture/a.pdf', invoice: null }] }), true);
  assert.equal(hasWorkflowInvoices({ materials: [{ kind: 'invoice', path: '/fixture/a.pdf', sha256: 'bad' }] }), true);
  assert.equal(hasWorkflowInvoices({ materials: [{ kind: 'support', path: '/fixture/a.pdf' }] }), false);
  let reads = 0; const getter = Object.defineProperty({}, 'materials', { get() { reads++; return value.materials; } });
  assert.equal(hasWorkflowInvoices(getter), false); assert.equal(reads, 0);
});

test('workflow parsing copies source facts, normalizes known headers and defaults an omitted invoice description from the confirmed reason', () => {
  const value = input(), parsed = validateExpenseWorkflowInput(value);
  assert.equal(parsed.travelerName, 'Synthetic traveler'); assert.equal(parsed.destination, 'Confirmed destination'); assert.equal(parsed.reason, 'Confirmed trip');
  const invoice = parsed.materials.find(material => material.kind === 'invoice')!;
  assert.equal(invoice.description, 'Confirmed trip'); assert.equal(invoice.claimedAmount, undefined);
  assert.equal(invoice.invoice.number!.value, '26317000000000000017'); assert.equal(invoice.sha256, 'a'.repeat(64));
  value.materials[1]!.invoice!.number.value = '26317000000000000018';
  assert.equal(invoice.invoice.number!.value, '26317000000000000017');
});

test('only explicit positive claimed amounts are retained and cannot exceed the original total', () => {
  const value = input(); Object.assign(value.materials[1]!, { claimedAmount: '8.00', description: ' Confirmed transport ' });
  const parsed = validateExpenseWorkflowInput(value), invoice = parsed.materials.find(material => material.kind === 'invoice')!;
  assert.equal(invoice.claimedAmount, '8.00'); assert.equal(invoice.description, 'Confirmed transport');
  for (const claimedAmount of ['0.00', '10.01', '8', '-1.00', '1.001', '1e1', null]) {
    rejected({ ...value, materials: [value.materials[0], { ...value.materials[1], claimedAmount }] });
  }
});

test('workflow validation rejects missing invoice facts, invalid originals, unsupported additions and fallback legacy invoice rows', () => {
  const source = input(), invoice = source.materials[1]!;
  const invalid: unknown[] = [
    { ...source, userid: '1001' }, { ...source, mode: 'complete' }, { ...source, materials: [] },
    { ...source, materials: [source.materials[0]] }, { ...source, materials: [{ ...invoice, sha256: undefined }] },
    { ...source, materials: [{ ...invoice, path: 'relative.pdf' }] }, { ...source, materials: [{ ...invoice, path: '/fixture/invoice.png' }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, format: 'unknown' } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, number: null } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, number: fact('00000000000000000000') } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, date: fact('2026-02-30') } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, date: fact('0999-01-01') } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, totalAmount: fact('0.00') } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, buyer: fact('X'.repeat(101)) } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, buyer: fact('\ud800') } }] },
    { ...source, materials: [{ ...invoice, invoice: { ...invoice.invoice, buyer: { value: 'Synthetic buyer', evidence: [] } } }] },
    { ...source, materials: [{ ...invoice, infoId: '1001' }] },
    { ...source, materials: [{ ...invoice, description: 'X'.repeat(101) }] },
    { ...source, materials: [invoice, { kind: 'invoice', path: '/fixture/legacy.pdf' }] },
    { ...source, materials: [invoice, { kind: 'unknown', path: '/fixture/unknown.pdf' }] },
  ];
  for (const value of invalid) rejected(value);
});

test('duplicate paths, source digests or normalized invoice numbers stop the workflow before it can upload anything', () => {
  const value = input(), invoice = value.materials[1]!;
  rejected({ ...value, materials: [invoice, structuredClone(invoice)] });
  rejected({ ...value, materials: [invoice, { ...structuredClone(invoice), path: '/fixture/other.pdf' }] });
  const duplicateNumber = { ...structuredClone(invoice), path: '/fixture/other.pdf', sha256: 'b'.repeat(64) };
  rejected({ ...value, materials: [invoice, duplicateNumber] });
  rejected({ ...value, materials: [invoice, { kind: 'support', path: '/fixture/invoice.pdf' }] });
  const distinct = { ...duplicateNumber, invoice: { ...duplicateNumber.invoice, number: fact('26317000000000000018') } };
  assert.equal(validateExpenseWorkflowInput({ ...value, materials: [invoice, distinct] }).materials.length, 2);
});
