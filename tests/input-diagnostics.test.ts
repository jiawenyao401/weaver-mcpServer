import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultExpenseInputSchema, validateExpenseWorkflowInput } from '../src/compat/oa-expense/expense-workflow-input.js';
import { checkInvoiceMaterials, invoiceMaterialIssues, invoiceMaterialsInputSchema } from '../src/providers/oa/invoice-materials.js';
import { execute } from '../src/runtime/execute.js';
import { readInputIssues, makeInputIssues, schemaInputIssues, inputIssueDetailsSchema } from '../src/runtime/input-issues.js';

const fact = (value: string) => ({ value, evidence: [{ page: 1, quote: value }] });
function input() {
  return { mode: 'incomplete', travelerName: 'Synthetic employee', applicationDate: '2026-11-08', reason: 'Synthetic trip',
    destination: 'Synthetic city', travelDates: { start: '2026-10-26', end: '2026-10-28' },
    materials: [{ path: '/fixture/original.pdf', kind: 'invoice', sha256: 'a'.repeat(64), invoice: {
      format: 'cn-20-digit', currency: 'CNY', number: fact('12345678901234567890'), date: fact('2026-11-02'),
      buyer: fact('Synthetic buyer'), totalAmount: fact('900.00'),
    } }] };
}
const ajv = new Ajv({ strict: true, allErrors: true });
const accepts = ajv.compile(defaultExpenseInputSchema), diagnostic = ajv.compile(inputIssueDetailsSchema);

test('the public draft schema distinguishes PDF and OFD invoices from Word support attachments', () => {
  assert.equal(accepts(input()), true);
  for (const [field, value] of [['number', 'Invoice: 12345678901234567890'], ['date', '2026年11月02日'], ['totalAmount', 'CNY900.00']] as const) {
    const valueInput = input();valueInput.materials[0]!.invoice[field].value = value;
    assert.equal(accepts(valueInput), false, `${field} must advertise its canonical value format, separate from evidence.`);
  }
  const nullFact = input() as any;nullFact.materials[0].invoice.number = null;assert.equal(accepts(nullFact), false);
  const noEvidence = input();noEvidence.materials[0]!.invoice.date.evidence = [];assert.equal(accepts(noEvidence), false);
  const ofd = input();ofd.materials[0]!.path = '/fixture/original.ofd';assert.equal(accepts(ofd), true);
  assert.equal(accepts({ ...input(), materials: [...input().materials, { kind: 'support', path: '/fixture/original.ofd' }] }), false);
  assert.equal(accepts({ ...input(), materials: [...input().materials, { kind: 'support', path: '/fixture/approval.docx' }] }), true);
  const wordInvoice = input();wordInvoice.materials[0]!.path = '/fixture/invoice.docx';assert.equal(accepts(wordInvoice), false);
  assert.equal(accepts({ ...input(), materials: [{ kind: 'support', path: '/fixture/legacy.ofd' }] }), true, 'The legacy support-only schema stays unchanged.');
  const general = ajv.compile(invoiceMaterialsInputSchema);
  const image = input().materials[0]!;image.path = '/fixture/image.png';assert.equal(general({ materials: [image] }), true);
});

test('semantic workflow validation identifies the failing field without reflecting any supplied values', () => {
  const value = input();value.materials[0]!.invoice.number.value = 'PRIVATE_INVOICE_QUOTE_AND_NUMBER';
  assert.throws(() => validateExpenseWorkflowInput(value), (failure: any) => {
    assert.equal(failure.code, 'OA_EXPENSE_WORKFLOW_INPUT_INVALID');
    const details = readInputIssues(failure.details);assert.ok(details);
    assert.ok(details.issues.some(issue => issue.path === '/materials/0/invoice/number/value' && issue.code === 'INVALID_INVOICE_NUMBER'));
    assert.equal(JSON.stringify(details).includes('PRIVATE_INVOICE_QUOTE_AND_NUMBER'), false);assert.equal(diagnostic(details), true);return true;
  });
});

test('unsupported invoice formats report the material index and accepted originals', async () => {
  const value = input();value.materials[0]!.path = '/private/SECRET_ORIGINAL_FILENAME.zip';
  await assert.rejects(execute('oa.expense.draft', value, { config: { env: {} }, signal: new AbortController().signal, execution: { dryRun: true } }), (failure: any) => {
    const details = readInputIssues(failure.details);assert.ok(details);
    assert.ok(details.issues.some(issue => issue.path === '/materials/0/path' && issue.code === 'UNSUPPORTED_FILE_TYPE'));
    assert.match(failure.hint, /original PDF or OFD invoices/u);
    assert.equal(JSON.stringify(details).includes('SECRET_ORIGINAL_FILENAME'), false);return true;
  });
});

test('input details are closed, bounded, immutable and cannot be manufactured by attaching raw error details', () => {
  const details = makeInputIssues(Array.from({ length: 25 }, (_, index) => ({ path: `/materials/${index}/invoice/number/value`, code: 'INVALID_INVOICE_NUMBER' as const, expected: 'twenty-digit-invoice-number' as const })));
  assert.equal(details.issues.length, 20);assert.equal(details.truncated, true);assert.equal(diagnostic(details), true);
  assert.ok(Object.isFrozen(details) && Object.isFrozen(details.issues) && Object.isFrozen(details.issues[0]));
  assert.equal(readInputIssues(structuredClone(details)), undefined);
  let getters = 0;assert.equal(readInputIssues(Object.defineProperty({}, 'issues', { get() { getters++;throw Error('PRIVATE'); } })), undefined);assert.equal(getters, 0);
  const schema = { type: 'object', properties: { materials: { type: 'array', items: { type: 'object', properties: { invoice: { type: 'object' } }, additionalProperties: false } } } };
  const projected = schemaInputIssues([{ keyword: 'additionalProperties', instancePath: '/materials/0', schemaPath: '#/additionalProperties', params: { additionalProperty: 'PRIVATE_UNKNOWN_KEY' } }], schema);
  assert.equal(JSON.stringify(projected).includes('PRIVATE_UNKNOWN_KEY'), false);assert.equal(diagnostic(projected), true);
  const nested = schemaInputIssues([{ keyword: 'type', instancePath: '/materials/0/PRIVATE_UNKNOWN_KEY/value', schemaPath: '#/type', params: { type: 'string' } }], schema);
  assert.deepEqual(nested.issues, [{ path: '/materials/0', code: 'INVALID_TYPE', expected: 'string' }]);
});

test('calendar and claim limits retain an actionable private-safe field even after structural validation passes', () => {
  for (const [value, expectedPath, expectedCode] of [
    [{ ...input(), materials: [{ ...input().materials[0], invoice: { ...input().materials[0]!.invoice, date: fact('2026-02-30') } }] }, '/materials/0/invoice/date/value', 'INVALID_DATE'],
    [{ ...input(), materials: [{ ...input().materials[0], claimedAmount: '900.01' }] }, '/materials/0/claimedAmount', 'INVALID_AMOUNT'],
  ] as const) assert.throws(() => validateExpenseWorkflowInput(value), (failure: any) => {
    const details = readInputIssues(failure.details);assert.ok(details);
    assert.ok(details.issues.some(issue => issue.path === expectedPath && issue.code === expectedCode));return true;
  });
});

test('material review diagnostics preserve the actual failing invoice field without carrying the original, facts or excerpts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huaqing-diagnostics-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('%PDF-1.7\nSynthetic private material\n%%EOF\n'), path = join(dir, 'PRIVATE_ORIGINAL.pdf');await writeFile(path, bytes);
  const material = { ...input().materials[0]!, path, sha256: createHash('sha256').update(bytes).digest('hex'), invoice: {
    ...input().materials[0]!.invoice, netAmount: fact('697.25'), taxAmount: fact('70.18'),
  } };
  const reviewed = await checkInvoiceMaterials({ materials: [material] });assert.equal(reviewed.status, 'needs-review');
  const details = invoiceMaterialIssues(reviewed);assert.ok(readInputIssues(details));assert.equal(diagnostic(details), true);
  assert.deepEqual(details.issues, [{ path: '/materials/0/invoice/totalAmount', code: 'AMOUNT_MISMATCH', expected: 'net-plus-tax-equals-total' }]);
  const serialized = JSON.stringify(details);for (const value of [path, material.invoice.number.value, '697.25', '70.18']) assert.equal(serialized.includes(value), false);
});
