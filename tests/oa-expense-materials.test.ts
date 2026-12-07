import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkInvoiceMaterials, type InvoiceMaterialsInput } from '../src/providers/oa/invoice-materials.js';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { syntheticDocx } from './fixtures/oa/word.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const operation = 'oa.expense.materials.check';
const buyer = '合成购买方 PRIVATE_BUYER';
const seller = '合成销售方 PRIVATE_SELLER';
const firstNumber = '12345678901234567890';
const secondNumber = '00000000000000000001';
const quoteMarker = 'PRIVATE_QUOTE';
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const fact = (value: string, page = 1) => ({ value, evidence: [{ page, quote: `${quoteMarker} ${value}` }] });
function invoice(number = firstNumber, amount = '0.10') {
  return { format: 'cn-20-digit' as const, currency: 'CNY' as const,
    number: fact(number), date: fact('2026-05-18'), buyer: fact(buyer), seller: fact(seller), totalAmount: fact(amount) };
}
function issues(result: Awaited<ReturnType<typeof checkInvoiceMaterials>>) {
  return result.materials.flatMap(material => material.issues.map(issue => `${issue.field}:${issue.code}`));
}
function privateOutput(value: unknown, paths: string[] = []) {
  const text = JSON.stringify(value);
  for (const forbidden of [buyer, seller, firstNumber, secondNumber, quoteMarker, ...paths]) {
    assert.equal(text.includes(forbidden), false, `Output contains private input ${forbidden}`);
  }
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-material-check-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sources = [
    { name: 'invoice one.pdf', bytes: Buffer.from('%PDF-1.7\nSynthetic invoice one\n%%EOF\n') },
    { name: 'invoice two.pdf', bytes: Buffer.from('%PDF-1.7\nSynthetic invoice two\n%%EOF\n') },
    { name: 'invoice.png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') },
    { name: 'invoice.jpg', bytes: Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]) },
  ];
  await Promise.all(sources.map(source => writeFile(join(home, source.name), source.bytes)));
  const materials = sources.map(source => ({ path: join(home, source.name), sha256: digest(source.bytes),
    kind: 'invoice' as const, invoice: invoice() }));
  const input = (indexes: number[] = [0]): InvoiceMaterialsInput => ({ materials: indexes.map(index => structuredClone(materials[index]!)) });
  const malformedConfig = join(home, 'malformed-config.json');
  await writeFile(malformedConfig, 'this configuration must not be read');
  const context: ExecutionContext = { config: { configPath: malformedConfig,
    env: { HUAQING_CONFIG_HOME: join(home, 'absent-config'), HUAQING_STATE_HOME: join(home, 'absent-state') } },
  profile: 'missing-profile', signal: new AbortController().signal };
  function cli(args: string[], value: unknown = input()) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, '--config', malformedConfig,
      '--profile', 'missing-profile', ...args, '--input', '-', '--format', 'json', '--non-interactive'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), shell: false, input: JSON.stringify(value), encoding: 'utf8',
      timeout: 15000, maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: join(home, 'absent-config'), HUAQING_STATE_HOME: join(home, 'absent-state') },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.trim().split('\n').length, 1);
    const envelope = JSON.parse(result.stdout);
    privateOutput(envelope, materials.map(material => material.path));
    return { code: result.status, envelope };
  }
  return { home, materials, input, context, cli };
}

test('Harness facts bind original bytes and retain twenty-digit IDs while exact money totals use decimal strings', async t => {
  const f = await fixture(t);
  const input = f.input([0, 1]);
  input.materials[1]!.invoice = invoice(secondNumber, '0.20');
  const result = await checkInvoiceMaterials(input);
  assert.equal(result.status, 'consistent');
  assert.equal(result.sourceCount, 2);
  assert.equal(result.invoiceCount, 2);
  assert.equal(result.totalAmount, '0.30');
  assert.deepEqual(result.materials.map(material => material.sha256), input.materials.map(material => material.sha256));
  assert.deepEqual(result.materials.map(material => material.issues), [[], []]);
  assert.deepEqual(result.assessment, { extractedBy: 'harness', sourceBytesMatched: true, visualContentVerified: false,
    authenticityVerified: false, oaRegistered: false, reimbursementEligibilityVerified: false });
  privateOutput(result, input.materials.map(material => material.path));
});

test('optional net and tax facts must be paired and reconcile exactly without rounding', async t => {
  const f = await fixture(t);
  const input = f.input();
  input.materials[0]!.invoice = { ...invoice(firstNumber, '0.30'), netAmount: fact('0.10'), taxAmount: fact('0.20') };
  assert.equal((await checkInvoiceMaterials(input)).status, 'consistent');
  input.materials[0]!.invoice!.taxAmount = fact('0.21');
  const mismatch = await checkInvoiceMaterials(input);
  assert.equal(mismatch.status, 'needs-review');
  assert.equal(mismatch.totalAmount, null);
  assert.ok(issues(mismatch).includes('totalAmount:AMOUNT_MISMATCH'));
  delete input.materials[0]!.invoice!.taxAmount;
  assert.ok(issues(await checkInvoiceMaterials(input)).includes('taxAmount:MISSING_FACT'));
});

test('missing facts, missing evidence and contradictory excerpts remain unresolved instead of inventing a value', async t => {
  const f = await fixture(t);
  for (const field of ['number', 'date', 'buyer', 'totalAmount'] as const) {
    const input = f.input(); input.materials[0]!.invoice![field] = null;
    const result = await checkInvoiceMaterials(input);
    assert.equal(result.status, 'needs-review'); assert.equal(result.totalAmount, null);
    assert.ok(issues(result).includes(`${field}:MISSING_FACT`));
  }
  const input = f.input();
  input.materials[0]!.invoice!.buyer!.evidence = [];
  input.materials[0]!.invoice!.totalAmount!.evidence[0]!.quote = '票面合计 0.99';
  const result = await checkInvoiceMaterials(input);
  assert.equal(result.status, 'needs-review'); assert.equal(result.totalAmount, null);
  assert.ok(issues(result).includes('buyer:MISSING_EVIDENCE'));
  assert.ok(issues(result).includes('totalAmount:EVIDENCE_VALUE_MISMATCH'));
  privateOutput(result, [input.materials[0]!.path]);
});

test('impossible dates, malformed invoice numbers and noncanonical amounts produce review issues', async t => {
  const f = await fixture(t);
  for (const [field, value] of [
    ['date', '2026-02-29'], ['date', '2026-04-31'], ['number', '1234567890123456789'],
    ['number', '00000000000000000000'], ['totalAmount', '1e2'], ['totalAmount', '1.001'],
    ['totalAmount', '-0.10'], ['totalAmount', '01.00'], ['totalAmount', '0.00'],
  ] as const) {
    const input = f.input(); input.materials[0]!.invoice![field] = fact(value);
    const result = await checkInvoiceMaterials(input);
    assert.equal(result.status, 'needs-review'); assert.equal(result.totalAmount, null);
    assert.ok(issues(result).includes(`${field}:INVALID_VALUE`), `${field} ${value}`);
  }
  const leap = f.input(); leap.materials[0]!.invoice!.date = fact('2024-02-29');
  assert.equal((await checkInvoiceMaterials(leap)).status, 'consistent');
});

test('evidence matches whole date and money tokens, including valid Chinese dates and grouped money', async t => {
  const f = await fixture(t);
  const input = f.input();
  input.materials[0]!.invoice!.totalAmount = fact('1000.00');
  for (const quote of ['1,1000.00', '1000.000', '-1000.00', '11,000.00']) {
    input.materials[0]!.invoice!.totalAmount!.evidence[0]!.quote = quote;
    assert.ok(issues(await checkInvoiceMaterials(input)).includes('totalAmount:EVIDENCE_VALUE_MISMATCH'), quote);
  }
  input.materials[0]!.invoice!.totalAmount!.evidence[0]!.quote = '价税合计 ￥1,000.00';
  assert.equal((await checkInvoiceMaterials(input)).status, 'consistent');
  for (const quote of ['12026-05-18', '2026-05-180']) {
    input.materials[0]!.invoice!.date!.evidence[0]!.quote = quote;
    assert.ok(issues(await checkInvoiceMaterials(input)).includes('date:EVIDENCE_VALUE_MISMATCH'), quote);
  }
  input.materials[0]!.invoice!.date!.evidence[0]!.quote = '开票日期：2026年5月18日';
  assert.equal((await checkInvoiceMaterials(input)).status, 'consistent');
});

test('PDF and image facts share the receipt but image evidence cannot claim a second page', async t => {
  const f = await fixture(t);
  const input = f.input([2, 3]); input.materials[1]!.invoice = invoice(secondNumber, '0.20');
  const result = await checkInvoiceMaterials(input);
  assert.equal(result.status, 'consistent');
  assert.deepEqual(result.materials.map(material => material.mediaType), ['image/png', 'image/jpeg']);
  input.materials[0]!.invoice!.number!.evidence[0]!.page = 2;
  const invalid = await checkInvoiceMaterials(input);
  assert.equal(invalid.status, 'needs-review'); assert.equal(invalid.totalAmount, null);
  assert.ok(issues(invalid).includes('number:IMAGE_PAGE_INVALID'));
  const pdf = f.input(); pdf.materials[0]!.invoice!.number!.evidence[0]!.page = 2;
  assert.equal((await checkInvoiceMaterials(pdf)).assessment.visualContentVerified, false);
});

test('offline material checking binds Word document bytes only in the supporting role', async t => {
  const f = await fixture(t);
  const path = join(f.home, 'travel-report.docx');
  const word = syntheticDocx();
  await writeFile(path, word);
  const support = { kind: 'support' as const, path, sha256: digest(word) };
  const checked = await checkInvoiceMaterials({ materials: [f.materials[0]!, support] });
  assert.equal(checked.status, 'consistent');
  assert.equal(checked.invoiceCount, 1);
  assert.deepEqual(checked.materials[1]?.issues, []);
  assert.equal(checked.materials[1]?.mediaType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  await assert.rejects(checkInvoiceMaterials({ materials: [{ ...f.materials[0]!, path, sha256: support.sha256 }] }),
    { code: 'OA_ATTACHMENT_FORMAT_INVALID' });
});

test('duplicate content and duplicate invoice numbers are separate conflicts, including different PDF bytes', async t => {
  const f = await fixture(t);
  const duplicateInvoice = f.input([0, 1]);
  const result = await checkInvoiceMaterials(duplicateInvoice);
  assert.equal(result.status, 'needs-review'); assert.equal(result.totalAmount, null);
  assert.deepEqual(result.materials.map(material => material.issues), [
    [{ field: 'number', code: 'DUPLICATE_INVOICE' }], [{ field: 'number', code: 'DUPLICATE_INVOICE' }],
  ]);
  const repeated = f.input([0, 0]); repeated.materials[1]!.invoice = invoice(secondNumber);
  const sameBytes = await checkInvoiceMaterials(repeated);
  assert.equal(sameBytes.status, 'needs-review');
  assert.deepEqual(sameBytes.materials.map(material => material.issues), [
    [{ field: 'source', code: 'DUPLICATE_SOURCE' }], [{ field: 'source', code: 'DUPLICATE_SOURCE' }],
  ]);
});

test('support-only sets and unclassified materials cannot claim invoice completeness', async t => {
  const f = await fixture(t);
  const support: InvoiceMaterialsInput = { materials: [{ path: f.materials[0]!.path, sha256: f.materials[0]!.sha256, kind: 'support' }] };
  const result = await checkInvoiceMaterials(support);
  assert.equal(result.status, 'needs-review'); assert.equal(result.invoiceCount, 0); assert.equal(result.totalAmount, null);
  assert.ok(issues(result).includes('kind:NO_INVOICES'));
  const unknown: InvoiceMaterialsInput = { materials: [{ ...support.materials[0]!, kind: 'unknown' }] };
  const unclassified = await checkInvoiceMaterials(unknown);
  assert.equal(unclassified.status, 'needs-review');
  assert.ok(issues(unclassified).includes('kind:UNKNOWN_KIND'));
});

test('changed source bytes fail with a fixed code and never echo facts or source paths', async t => {
  const f = await fixture(t);
  const input = f.input();
  await writeFile(input.materials[0]!.path, '%PDF-1.7\nChanged synthetic original\n%%EOF\n');
  await assert.rejects(checkInvoiceMaterials(input), error => {
    assert.equal((error as { code: string }).code, 'OA_MATERIAL_SOURCE_MISMATCH');
    assert.equal((error as { exitCode: number }).exitCode, 6);
    privateOutput(String(error), [input.materials[0]!.path]);
    return true;
  });
  const cli = f.cli(['oa', 'expense', 'materials', 'check'], input);
  assert.equal(cli.code, 6); assert.equal(cli.envelope.data, null);
  assert.equal(cli.envelope.error.code, 'OA_MATERIAL_SOURCE_MISMATCH');
});

test('Module rejects malformed facts and pre-cancelled work without returning private inputs', async t => {
  const f = await fixture(t);
  const badPage = f.input(); badPage.materials[0]!.invoice!.number!.evidence[0]!.page = 0;
  await assert.rejects(checkInvoiceMaterials(badPage), { code: 'OA_MATERIALS_INPUT_INVALID', exitCode: 2 });
  await assert.rejects(checkInvoiceMaterials({ materials: [] }), { code: 'OA_MATERIALS_INPUT_INVALID', exitCode: 2 });
  const abort = new AbortController(); abort.abort();
  await assert.rejects(checkInvoiceMaterials(f.input(), { signal: abort.signal }), { code: 'CANCELLED', exitCode: 130 });
});

test('execute and CLI/API remain offline with invalid configuration, absent credentials and no state', async t => {
  const f = await fixture(t);
  let networkCalls = 0;
  t.mock.method(globalThis, 'fetch', () => { networkCalls++; throw new Error('Network is forbidden for material checking'); });
  const input = f.input();
  const moduleResult = await checkInvoiceMaterials(input);
  const executed = await execute(operation, input as unknown as Record<string, unknown>, f.context);
  assert.deepEqual(executed, moduleResult);
  assert.equal(networkCalls, 0);
  const cli = f.cli(['oa', 'expense', 'materials', 'check'], input);
  const canonical = f.cli(['oa', 'invoice', 'materials', 'check'], input);
  const api = f.cli(['api', 'call', operation], input);
  assert.equal(cli.code, 0); assert.equal(api.code, 0);
  assert.equal(cli.envelope.operation, operation); assert.equal(api.envelope.operation, operation);
  assert.deepEqual(cli.envelope.data, moduleResult); assert.deepEqual(api.envelope.data, moduleResult);
  assert.equal(canonical.code, 0);
  assert.equal(canonical.envelope.operation, 'oa.invoice.materials.check');
  assert.deepEqual(canonical.envelope.data, moduleResult);
  assert.deepEqual((await readdir(f.home)).sort(), ['invoice one.pdf', 'invoice two.pdf', 'invoice.jpg', 'invoice.png', 'malformed-config.json'].sort());
  for (const option of [{ confirm: true }, { idempotencyKey: 'not-a-write' }, { dryRun: true }]) {
    await assert.rejects(execute(operation, input as unknown as Record<string, unknown>, { ...f.context, execution: option }),
      { code: 'INVALID_EXECUTION_OPTIONS', exitCode: 2 });
  }
  for (const flags of [['--yes'], ['--idempotency-key', 'not-a-write'], ['--dry-run']]) {
    const rejected = f.cli(['oa', 'expense', 'materials', 'check', ...flags], input);
    assert.equal(rejected.code, 2); assert.equal(rejected.envelope.error.code, 'INVALID_EXECUTION_OPTIONS');
  }
});
