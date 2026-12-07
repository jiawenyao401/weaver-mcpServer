import { mkdtemp, rm, mkdir, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { version } from '../src/runtime/version.js';
import type { ExpenseCompleteInput } from '../src/compat/oa-expense/expense-complete-form.js';

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run through npm run smoke:package.');
const tarball = resolve(process.argv[2] ?? `.cache/package/huaqing-cli-${version}.tgz`);
const reportPath = process.argv[3] ? resolve(process.argv[3]) : new URL('../docs/reports/package-smoke.json', import.meta.url);
const digest = createHash('sha256').update(await readFile(tarball)).digest('hex');
const workspace = await mkdtemp(join(tmpdir(), 'huaqing-package-test-'));
const checks: string[] = [];

function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(process.execPath, args, { cwd: workspace, env, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
try {
  const cache = process.env.npm_config_cache;
  run([npmCli, 'install', '--prefix', workspace, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    ...(cache ? ['--cache', cache] : []), tarball]);
  checks.push('offline install into empty directory without copying dependencies');
  const packageRoot = join(workspace, 'node_modules', '@huaqing', 'cli');
  const publishedLock = await readFile(join(packageRoot, 'npm-shrinkwrap.json'));
  assert.deepEqual(publishedLock, await readFile(new URL('../package-lock.json', import.meta.url)));
  checks.push('published CLI includes the authoritative frozen dependency graph as npm-shrinkwrap.json');
  const entry = join(packageRoot, 'dist', 'cli.js');
  const isolatedEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    HUAQING_CONFIG_HOME: join(workspace, 'config'), HUAQING_STATE_HOME: join(workspace, 'state'),
  };
  for (const args of [['info'], ['commands', 'list'], ['schema', 'profile.show'], ['schema', 'auth.login'], ['schema', 'auth.status'], ['schema', 'auth.logout'],
    ['schema', 'oa.auth.code.issue'], ['schema', 'oa.auth.token'], ['schema', 'oa.auth.refresh'],
    ['schema', 'oa.file.upload'], ['schema', 'oa.invoice.upload'], ['schema', 'oa.invoice.recognize'], ['schema', 'oa.workflow.form.fill'],
    ['schema', 'oa.person.resolve'], ['schema', 'oa.identity.show'], ['schema', 'oa.identity.verify'],
    ['schema', 'oa.workflow.travel.application.draft'],
    ['schema', 'oa.workflow.approval.data.list'], ['schema', 'oa.workflow.request.actions'], ['schema', 'oa.workflow.draft.submit'],
    ['schema', 'oa.workflow.request.list.handled'], ['schema', 'oa.workflow.request.list.all'], ['schema', 'oa.workflow.request.logs'],
    ['schema', 'oa.workflow.request.list.mine'], ['schema', 'oa.workflow.draft.list'], ['schema', 'oa.workflow.draft.inspect'],
    ['schema', 'oa.workflow.todo'], ['schema', 'oa.workflow.detail'], ['schema', 'oa.workflow.search'], ['schema', 'oa.workflow.form.resolve'], ['schema', 'oa.workflow.fields'], ['schema', 'oa.workflow.draft.create'], ['schema', 'oa.expense.draft'], ['schema', 'oa.expense.home.draft'], ['schema', 'oa.city.search'], ['schema', 'oa.expense.materials.check'], ['schema', 'oa.invoice.materials.check'],
    ['schema', 'oa.invoice.query'], ['schema', 'oa.invoice.inspect'], ['schema', 'oa.invoice.match'], ['schema', 'oa.expense.invoice.preflight'], ['schema', 'oa.expense.invoice.save'], ['schema', 'oa.expense.invoice.link'], ['schema', 'oa.expense.amend'],
    ['schema', 'oa.expense.inspect'], ['schema', 'oa.expense.complete'], ['schema', 'oa.expense.invoice.verify'], ['schema', 'oa.workflow.submit'],
    ['schema', 'state.inspect'], ['schema', 'state.backup'], ['schema', 'state.migrate'],
    ['schema', 'operations.prepare'], ['schema', 'operations.apply'], ['schema', 'operations.status'], ['schema', 'operations.reconcile'], ['schema', 'api.raw'], ['schema', 'system.doctor'], ['doctor']]) {
    const result = JSON.parse(run([entry, ...args, '--format', 'json', '--non-interactive'], isolatedEnv));
    assert.equal(result.ok, true);
    checks.push(`installed CLI: ${args.join(' ')}`);
  }
  for (const provider of ['oa']) {
    const filtered = JSON.parse(run([entry, 'commands', 'list', '--provider', provider, '--format=json'], isolatedEnv));
    assert.ok(filtered.data.operations.some((operation: { providers?: string[] }) => operation.providers?.includes(provider)));
    assert.ok(filtered.data.operations.every((operation: { providers?: string[] }) => operation.providers === undefined || operation.providers.includes(provider)));
  }
  checks.push('installed provider filtering discovers only shared and selected implemented capabilities without configuration');
  const atomicFilePath = join(workspace, 'not-created.pdf');
  for (const { command, input, completed } of [
    { command: ['oa', 'file', 'upload'], input: { path: atomicFilePath }, completed: 'uploaded' },
    { command: ['oa', 'invoice', 'upload'], input: { kind: 'invoice', path: atomicFilePath, sha256: 'a'.repeat(64) }, completed: 'fileId' },
    { command: ['oa', 'workflow', 'form', 'fill'], input: { workflowId: '1', requestId: '2', fields: [{ fieldId: '3', expected: null, value: 'Synthetic text' }] }, completed: 'saved' },
  ]) {
    const result = JSON.parse(run([entry, ...command, '--dry-run', '--json', JSON.stringify(input), '--format', 'json'], isolatedEnv));
    assert.equal(result.ok, true);
    assert.equal(result.data.dryRun, true);
    assert.equal(result.data.execution, null);
    assert.equal(result.data[completed], completed === 'fileId' ? null : false);
    checks.push(`installed offline preview: ${command.join(' ')}`);
  }
  const draftInput = { mode: 'incomplete', travelerName: 'Synthetic traveler', applicationDate: '2026-11-07', reason: 'Synthetic purpose',
    destination: 'Synthetic destination', travelDates: { start: '2026-05-18', end: '2026-05-21' },
    materials: [{ path: join(workspace, 'not-created.pdf'), kind: 'support' }] };
  const dryRun = JSON.parse(run([entry, 'oa', 'expense', 'draft', '--dry-run', '--json', JSON.stringify(draftInput), '--format', 'json'], isolatedEnv));
  assert.equal(dryRun.ok, true); assert.equal(dryRun.data.dryRun, true);
  assert.equal(dryRun.data.businessComplete, false); assert.equal(dryRun.data.execution, null);
  checks.push('installed expense dry-run is offline and never presents an incomplete draft as completed reimbursement');
  const paymentDryRun = JSON.parse(run([entry, 'oa', 'expense', 'payment', 'fill', '--dry-run', '--json', JSON.stringify({
    targetRequestId: '1234567890123456789', expectedRevision: 'a'.repeat(64),
  }), '--format', 'json', '--non-interactive'], isolatedEnv));
  assert.equal(paymentDryRun.ok, true);
  assert.equal(paymentDryRun.data.paymentSaved, false);
  assert.equal(paymentDryRun.data.execution, null);
  checks.push('installed payment fill dry-run requires neither an OA session nor raw bank values');
  const paymentAllocations = Array.from({ length: 21 }, (_, index) => ({
    payee: `Synthetic payee ${index}`, bank: 'Synthetic bank', account: String(123456700 + index), amount: '1.00',
  }));
  for (const command of [['oa', 'expense', 'payment', 'fill'], ['oa', 'expense', 'home-travel', 'fill']]) {
    const args = [...command, '--dry-run', '--format', 'json', '--non-interactive'];
    const paymentInput = { targetRequestId: '1234567890123456789', expectedRevision: 'a'.repeat(64), payments: paymentAllocations.slice(0, 20) };
    const preview = JSON.parse(run([entry, ...args, '--json', JSON.stringify(paymentInput)], isolatedEnv));
    assert.equal(preview.ok, true);
    assert.equal(preview.data.dryRun, true);
    assert.equal(preview.data.execution, null);
    const excess = spawnSync(process.execPath, [entry, ...args, '--json', JSON.stringify({ ...paymentInput, payments: paymentAllocations })],
      { cwd: workspace, env: isolatedEnv, encoding: 'utf8', timeout: 10000 });
    assert.equal(excess.error, undefined);
    assert.equal(excess.status, 2);
    assert.equal(JSON.parse(excess.stdout).ok, false);
    assert.doesNotMatch(JSON.stringify(preview), /Synthetic payee/u);
    checks.push(`installed ${command.join(' ')} accepts 20 confirmed allocations and rejects 21 offline`);
  }
  const cities = JSON.parse(run([entry, 'oa', 'city', 'search', '--query', '四川省 成都市', '--format', 'json'], isolatedEnv));
  assert.equal(cities.ok, true); assert.equal(cities.data.matchedCount, 1);
  assert.equal(cities.data.items[0].content, '中国/四川省/成都市');
  assert.equal(cities.data.catalogSha256, '71c6ecf1773f32cab7303de8acb4718b3458e8f9eba7dbbab4d07c7c03b2e73d');
  checks.push('installed city search reads the independent packaged OA snapshot without credentials or a legacy runtime');
  const homeDryRun = JSON.parse(run([entry, 'oa', 'expense', 'home-travel', 'draft', '--dry-run', '--json', JSON.stringify({
    expenseType: 'home-travel', mode: 'incomplete', reimburseeName: 'Synthetic reimbursee', applicationDate: '2026-11-08',
    reason: 'Synthetic home trip', trips: [{ destination: cities.data.items[0] && { optionId: cities.data.items[0].optionId, content: cities.data.items[0].content } }],
    materials: draftInput.materials,
  }), '--format', 'json'], isolatedEnv));
  assert.equal(homeDryRun.ok, true); assert.equal(homeDryRun.data.dryRun, true);
  assert.equal(homeDryRun.data.businessComplete, false); assert.equal(homeDryRun.data.draftSaved, false);
  assert.equal(homeDryRun.data.execution, null); assert.ok(homeDryRun.data.missingFacts.length > 0);
  checks.push('installed independent home-travel draft has its own schema and offline preview while preserving the travel draft');
  const homeFill = JSON.parse(run([entry, 'oa', 'expense', 'home-travel', 'fill', '--dry-run', '--json', JSON.stringify({
    targetRequestId: '101', expectedRevision: 'a'.repeat(64), fillApplicantOrganization: true,
  }), '--format', 'json'], isolatedEnv));
  assert.equal(homeFill.ok, true); assert.equal(homeFill.operation, 'oa.expense.home.fill');
  assert.equal(homeFill.data.draftSaved, false); assert.equal(homeFill.data.execution, null);
  checks.push('installed CLI exposes home-travel same-draft fill and previews it without OA credentials');
  const original = join(workspace, 'synthetic-invoice.pdf');
  const originalBytes = Buffer.from('%PDF-1.7\nSynthetic material check\n%%EOF\n');
  await writeFile(original, originalBytes);
  const fact = (value: string) => ({ value, evidence: [{ page: 1, quote: value }] });
  const materialInput = { materials: [{ path: original, sha256: createHash('sha256').update(originalBytes).digest('hex'), kind: 'invoice',
    invoice: { format: 'cn-20-digit', currency: 'CNY', number: fact('12345678901234567890'), date: fact('2026-05-18'),
      buyer: fact('Synthetic buyer'), totalAmount: fact('0.30'), netAmount: fact('0.10'), taxAmount: fact('0.20') } }] };
  const materialCheck = JSON.parse(run([entry, 'oa', 'expense', 'materials', 'check', '--json', JSON.stringify(materialInput), '--format', 'json'], isolatedEnv));
  assert.equal(materialCheck.ok, true); assert.equal(materialCheck.data.status, 'consistent');
  assert.equal(materialCheck.data.totalAmount, '0.30'); assert.equal(materialCheck.data.assessment.oaRegistered, false);
  assert.equal(materialCheck.data.assessment.visualContentVerified, false);
  checks.push('installed offline Harness material check binds original bytes and exact sums without claiming visual verification or OA registration');
  const workflowDryRun = JSON.parse(run([entry, 'oa', 'expense', 'draft', '--dry-run', '--json',
    JSON.stringify({ ...draftInput, materials: [...draftInput.materials, ...materialInput.materials] }), '--format', 'json'], isolatedEnv));
  assert.equal(workflowDryRun.ok, true); assert.equal(workflowDryRun.data.dryRun, true);
  assert.equal(workflowDryRun.data.workflowComplete, false); assert.equal(workflowDryRun.data.invoicesLinkedToDraft, false);
  assert.equal(workflowDryRun.data.businessComplete, false); assert.equal(workflowDryRun.data.execution, null);
  assert.equal(workflowDryRun.data.pendingClaimCount, 1); assert.deepEqual(workflowDryRun.data.invoiceInfoIds, []);
  checks.push('installed default draft accepts one mixed support and structured invoice task without credentials, file reads, guessed claim amounts or false completion');
  const invoiceDryRun = JSON.parse(run([entry, 'oa', 'expense', 'invoice', 'save', '--dry-run', '--json',
    JSON.stringify({ targetRequestId: '9007199254740993123', material: materialInput.materials[0] }), '--format', 'json'], isolatedEnv));
  assert.equal(invoiceDryRun.ok, true); assert.equal(invoiceDryRun.data.dryRun, true);
  assert.equal(invoiceDryRun.data.invoiceSaved, false); assert.equal(invoiceDryRun.data.linkedToDraft, false);
  assert.equal(invoiceDryRun.data.authenticityVerified, false); assert.equal(invoiceDryRun.data.execution, null);
  checks.push('installed invoice-save dry-run remains offline without implying saved entities, draft links or authenticity');
  const scannedInvoice = JSON.parse(run([entry, 'oa', 'expense', 'invoice', 'save', '--dry-run', '--json',
    JSON.stringify({ expenseType: 'home-travel', targetRequestId: '101',
      material: { kind: 'invoice', source: 'oa-ocr', path: original, sha256: materialInput.materials[0]!.sha256 } }), '--format', 'json'], isolatedEnv));
  assert.equal(scannedInvoice.ok, true); assert.equal(scannedInvoice.data.source, 'oa-ocr');
  assert.equal(scannedInvoice.data.facts, null); assert.equal(scannedInvoice.data.infoId, null);
  assert.equal(scannedInvoice.data.invoiceSaved, false); assert.equal(scannedInvoice.data.execution, null);
  checks.push('installed home-travel invoice admission accepts a scanned original and reports an offline preview');
  const amendDryRun = JSON.parse(run([entry, 'oa', 'expense', 'amend', '--dry-run', '--json', JSON.stringify({
    targetRequestId: '9007199254740993123', updates: { reason: { expected: 'Original reason', value: 'Revised known reason' } },
  }), '--format', 'json'], isolatedEnv));
  assert.equal(amendDryRun.ok, true); assert.equal(amendDryRun.data.dryRun, true);
  assert.equal(amendDryRun.data.amendmentObserved, false); assert.equal(amendDryRun.data.execution, null);
  assert.equal(amendDryRun.data.businessComplete, false); assert.equal(amendDryRun.data.preservedFieldsMatched, null);
  checks.push('installed amendment dry-run is offline and does not claim preserved or saved form values');
  const linkDryRun = JSON.parse(run([entry, 'oa', 'expense', 'invoice', 'link', '--dry-run', '--json', JSON.stringify({
    mode: 'invoice-link', targetRequestId: '9007199254740993123', expectedRevision: 'a'.repeat(64),
    invoices: [{ infoId: '9007199254740993127', number: '12345678901234567890', date: '2026-05-18', buyer: 'Synthetic buyer',
      totalAmount: '0.30', claimedAmount: '0.30', description: 'Synthetic confirmed invoice claim' }],
  }), '--format', 'json'], isolatedEnv));
  assert.equal(linkDryRun.ok, true); assert.equal(linkDryRun.data.dryRun, true); assert.equal(linkDryRun.data.linkedToDraft, false);
  assert.equal(linkDryRun.data.execution, null); assert.equal(linkDryRun.data.businessComplete, false); assert.equal(linkDryRun.data.invoiceCount, 1);
  assert.equal(dryRun.data.invoicesLinkedToDraft, false); assert.equal(homeDryRun.data.invoicesLinkedToDraft, false);
  checks.push('installed dedicated invoice-link preview needs no bank or full itinerary and material-only drafts explicitly report no invoice association');
  const bankCanary = 'SYNTHETIC_PACKAGE_BANK_ACCOUNT';
  const completeInput: ExpenseCompleteInput = {
    targetRequestId: '9007199254740993123', expectedRevision: 'a'.repeat(64), travelerId: '9007199254740993124',
    departmentId: '17', subcompanyId: '18', applicationDate: '2026-05-21', reason: 'Synthetic confirmed trip purpose', destination: 'Synthetic destination',
    payments: [{ payee: 'Synthetic payee', bank: 'Synthetic bank', account: bankCanary, amount: '0.30' }],
    days: [{ date: '2026-05-18', departureTime: '2026-05-18 10', arrivalTime: '2026-05-18 12',
      origin: { optionId: '1,2,3', content: 'Country/Province/City A' }, destination: { optionId: '1,2,4', content: 'Country/Province/City B' },
      transport: 'Synthetic confirmed train', documentCount: 1, transportationAmount: '0.30', lodgingAmount: '0.00', localTransportAmount: '0.00', otherAmount: '0.00',
      subsidy: { amount: '0.00', policyBasis: 'Synthetic explicit zero subsidy policy' }, note: 'Synthetic confirmed itinerary and allocation' }],
    attachmentIds: ['package:invoice', 'package:support'],
    materialDecisions: [{ attachmentId: 'package:invoice', kind: 'invoice', decision: 'include', infoId: '9007199254740993127' },
      { attachmentId: 'package:support', kind: 'support', decision: 'support' }],
    invoices: [{ infoId: '9007199254740993127', number: '12345678901234567890', date: '2026-05-18', buyer: 'Synthetic buyer', totalAmount: '0.30', claimedAmount: '0.30',
      description: 'Synthetic transport allocation', allocations: [{ date: '2026-05-18', category: 'transportation', amount: '0.30' }] }],
  };
  const noNetwork = join(workspace, 'offline-write-guard.mjs');
  await writeFile(noNetwork, `let attempted=false; globalThis.fetch=async()=>{attempted=true;throw new Error('Unexpected offline network attempt');};
    process.on('exit',()=>{if(attempted)process.exitCode=99;});\n`, { mode: 0o600 });
  const offlineWrite = (command: string[], input: unknown) => JSON.parse(run(['--import', noNetwork, entry, ...command, '--dry-run', '--json', JSON.stringify(input), '--format', 'json'], isolatedEnv));
  const completeDryRun = offlineWrite(['oa', 'expense', 'complete'], completeInput);
  assert.equal(completeDryRun.ok, true); assert.equal(completeDryRun.data.dryRun, true); assert.equal(completeDryRun.data.execution, null);
  assert.equal(completeDryRun.data.completeDraftObserved, false); assert.equal(completeDryRun.data.businessComplete, false);
  assert.equal(completeDryRun.data.revision, null); assert.equal(completeDryRun.data.preservedFieldsMatched, null);
  assert.equal(completeDryRun.data.invoiceCount, 1); assert.equal(completeDryRun.data.totalAmount, '0.30');
  const verifyDryRun = offlineWrite(['oa', 'expense', 'invoice', 'verify'], { targetRequestId: completeInput.targetRequestId, invoice: {
    infoId: completeInput.invoices[0]!.infoId, number: '12345678901234567890', date: '2026-05-18', buyer: 'Synthetic buyer', totalAmount: '0.30',
  } });
  assert.equal(verifyDryRun.ok, true); assert.equal(verifyDryRun.data.dryRun, true); assert.equal(verifyDryRun.data.execution, null);
  assert.equal(verifyDryRun.data.verificationObserved, false); assert.equal(verifyDryRun.data.authenticityVerified, null); assert.equal(verifyDryRun.data.businessComplete, false);
  const submitDryRun = offlineWrite(['oa', 'workflow', 'submit'], { expense: completeInput, remark: 'Synthetic first submission preview' });
  assert.equal(submitDryRun.ok, true); assert.equal(submitDryRun.data.dryRun, true); assert.equal(submitDryRun.data.execution, null);
  assert.equal(submitDryRun.data.submissionObserved, false); assert.equal(submitDryRun.data.fullFormMatched, null); assert.equal(submitDryRun.data.flowStatus, null);
  for (const envelope of [completeDryRun, verifyDryRun, submitDryRun]) { assert.equal(envelope.data.readback, 'not-run'); assert.ok(!JSON.stringify(envelope).includes(bankCanary)); }
  await assert.rejects(lstat(isolatedEnv.HUAQING_CONFIG_HOME), { code: 'ENOENT' });
  await assert.rejects(lstat(isolatedEnv.HUAQING_STATE_HOME), { code: 'ENOENT' });
  checks.push('installed complete, invoice-verify and formal-submit dry-runs need no configuration, credentials, network or state and expose no synthetic bank account');
  for (const path of ['docs/harness-process.md', 'docs/contracts/cli.md', 'docs/contracts/material-facts.md', 'docs/contracts/invoice-read.md',
    'docs/contracts/invoice-save.md', 'docs/contracts/invoice-link.md', 'docs/contracts/expense-amend.md', 'docs/contracts/expense-complete.md',
    'docs/contracts/travel-expense.md', 'docs/contracts/home-travel-expense.md', 'docs/contracts/oa.md', 'docs/state-maintenance.md', 'examples/shell-process.sh',
    'skills/manifest.json', 'skills/huaqing-shared/SKILL.md', 'skills/oa-workflow/SKILL.md', 'skills/oa-workflow/references/execution.md',
    'skills/oa-workflow-travel-expense-reimbursement/SKILL.md', 'skills/oa-workflow-commuting-expense-reimbursement/SKILL.md']) {
    assert.ok((await readFile(join(packageRoot, path))).byteLength > 0);
  }
  const harnessUrl = pathToFileURL(join(packageRoot, 'examples', 'node-process.mjs')).href;
  run(['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runOperation } from ${JSON.stringify(harnessUrl)};
    const info = await runOperation({operation:'system.info',input:{}});
    assert.equal(info.issue,null); assert.equal(info.exitCode,0);
    assert.equal(info.envelope.data.version,${JSON.stringify(version)});
    assert.equal(typeof info.envelope.meta.requestId,'string');
    const invalid = await runOperation({operation:'system.info',input:{unexpected:true}});
    assert.equal(invalid.issue,null); assert.equal(invalid.exitCode,2);
    assert.equal(invalid.envelope.ok,false);
    const missing = await runOperation({operation:'not.implemented',input:{}});
    assert.equal(missing.issue,null); assert.equal(missing.exitCode,6);
    assert.equal(missing.envelope.operation,'api.call');
    assert.equal(missing.envelope.error.code,'CAPABILITY_UNAVAILABLE');
  `], isolatedEnv);
  checks.push('installed Node Harness adapter resolves its own CLI and preserves success, schema failure and unknown-operation envelopes');
  if (process.platform !== 'win32') {
    const shell = spawnSync('/bin/sh', [join(packageRoot, 'examples', 'shell-process.sh'), 'system.info'], {
      cwd: workspace, env: { ...isolatedEnv, HUAQING_NODE: process.execPath },
      input: '{}', encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
    });
    assert.equal(shell.error, undefined); assert.equal(shell.status, 0, shell.stderr);
    assert.equal(JSON.parse(shell.stdout).data.version, version);
    checks.push('installed POSIX shell adapter resolves its own CLI and forwards JSON stdin and stdout');
  }
  checks.push('package contains the Harness process and CLI contract guides');
  const mcpSmoke = JSON.parse(run([fileURLToPath(new URL('./mcp-installed-smoke.mjs', import.meta.url)), entry, version], isolatedEnv));
  assert.equal(mcpSmoke.result, 'passed');
  assert.equal(mcpSmoke.version, version);
  assert.ok(Array.isArray(mcpSmoke.checks) && mcpSmoke.checks.every((check: unknown) => typeof check === 'string'));
  checks.push(...mcpSmoke.checks);
  const skillsSmoke = JSON.parse(run([fileURLToPath(new URL('./skills-installed-smoke.mjs', import.meta.url)), entry, version], isolatedEnv));
  assert.equal(skillsSmoke.result, 'passed');
  assert.equal(skillsSmoke.version, version);
  assert.ok(Array.isArray(skillsSmoke.checks) && skillsSmoke.checks.every((check: unknown) => typeof check === 'string'));
  checks.push(...skillsSmoke.checks);
  const stateUrl = pathToFileURL(join(packageRoot, 'dist', 'runtime', 'state.js')).href;
  const stateDir = join(workspace, 'state');
  run(['--input-type=module', '-e', `import { LocalState } from ${JSON.stringify(stateUrl)}; const state = new LocalState(${JSON.stringify(stateDir)}); state.close();`], isolatedEnv);
  checks.push('installed native SQLite opens and closes a fresh private database');
  const inspected = JSON.parse(run([entry, 'state', 'inspect', '--format', 'json'], isolatedEnv));
  assert.equal(inspected.ok, true); assert.equal(inspected.data.schemaVersion, 5); assert.equal(inspected.data.currentSchemaVersion, 5);
  assert.equal(inspected.data.supported, true); assert.equal(inspected.data.upgradeRequired, false);
  const snapshotPath = join(workspace, 'installed-state-backup.sqlite3');
  const snapshot = JSON.parse(run([entry, 'state', 'backup', '--json', JSON.stringify({ targetPath: snapshotPath }), '--format', 'json'], isolatedEnv));
  assert.equal(snapshot.ok, true); assert.equal(snapshot.data.schemaVersion, 5); assert.equal(snapshot.data.path, await realpath(snapshotPath));
  const snapshotBytes = await readFile(snapshotPath);
  assert.equal(snapshot.data.bytes, snapshotBytes.byteLength); assert.equal(snapshot.data.sha256, createHash('sha256').update(snapshotBytes).digest('hex'));
  if (process.platform !== 'win32') assert.equal((await lstat(snapshotPath)).mode & 0o077, 0);
  const migration = JSON.parse(run([entry, 'state', 'migrate', '--json', JSON.stringify({ backupPath: join(workspace, 'installed-pre-migration.sqlite3') }), '--format', 'json'], isolatedEnv));
  assert.equal(migration.ok, true); assert.equal(migration.data.schemaVersion, 5); assert.equal(migration.data.previousSchemaVersion, 5);
  assert.equal(migration.data.changed, false); assert.equal(migration.data.backup.schemaVersion, 5);
  assert.equal(migration.data.backup.sha256, createHash('sha256').update(await readFile(migration.data.backup.path)).digest('hex'));
  checks.push('installed state inspect, exclusive native backup with SHA-256/private mode and backup-before-migrate work offline on a fresh fixture');
  const authUrl = pathToFileURL(join(packageRoot, 'dist', 'providers', 'oa', 'auth.js')).href;
  const transportUrl = pathToFileURL(join(packageRoot, 'dist', 'providers', 'oa', 'transport.js')).href;
  const sessionUrl = pathToFileURL(join(packageRoot, 'dist', 'providers', 'oa', 'session.js')).href;
  const identityUrl = pathToFileURL(join(packageRoot, 'dist', 'providers', 'oa', 'identity.js')).href;
  const workflowUrl = pathToFileURL(join(packageRoot, 'dist', 'providers', 'oa', 'workflow.js')).href;
  const credentialsUrl = pathToFileURL(join(packageRoot, 'dist', 'runtime', 'credentials.js')).href;
  run(['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { OaAuth } from ${JSON.stringify(authUrl)};
    import { OaTransport } from ${JSON.stringify(transportUrl)};
    import { OaSessionManager, OaBudget } from ${JSON.stringify(sessionUrl)};
    import { verifyOaOperator } from ${JSON.stringify(identityUrl)};
    import { OaWorkflowReader } from ${JSON.stringify(workflowUrl)};
    import { LocalState } from ${JSON.stringify(stateUrl)};
    import { EncryptedFileCredentialStore } from ${JSON.stringify(credentialsUrl)};
    let calls = 0;
    const transport = new OaTransport({baseUrl:'https://oa.example.invalid/papi/openapi',environment:'test',fetch:async () => {
      calls++;
      return Response.json(calls === 1 ? {errcode:0,code:'PACK_CODE'} :
        {errcode:0,accessToken:'PACK_ACCESS',refreshToken:'PACK_REFRESH',expires_in:7200});
    }});
    const session = await new OaAuth(transport,{corpId:'PACK_CORP',appKey:'PACK_KEY',appSecret:'PACK_SECRET'}).login();
    assert.equal(calls,2); assert.equal(session.accessToken,'PACK_ACCESS');
    const state = new LocalState(${JSON.stringify(stateDir)});
    const budget = new OaBudget(3000);
    try {
      const store = new EncryptedFileCredentialStore(${JSON.stringify(join(stateDir, 'credentials'))},Buffer.alloc(32,42));
      const scope = 'f'.repeat(64), binding = 'd'.repeat(64), operatorId = '9007199254740993123';
      const manager = new OaSessionManager({state,scope,binding,
        loadStore:async()=>({store,id:'e'.repeat(64)}),
        auth:{login:async()=>session,refresh:async()=>assert.fail('Unexpected refresh')}});
      assert.equal((await manager.login()).status,'active');
      assert.equal(await manager.getToken(),'PACK_ACCESS');
      const actor = await verifyOaOperator({state,scope,budget,markCommitted(){},
        profile:{binding,contextHash:'c'.repeat(64),connection:{operatorId}},
        request:async request => {
          assert.deepEqual(request.json.ids,[operatorId]);
          return {data:{current:1,pageSize:100,total:1,data:[{id:operatorId,username:'Synthetic employee'}]}};
        }});
      assert.equal(state.getOperatorVerification(binding).operatorId,operatorId);
      assert.equal(actor.query().userid,operatorId);
      assert.equal(JSON.stringify(actor.json()),'{"userid":'+operatorId+'}');
      const reader = new OaWorkflowReader({operator:actor,budget,contextKey:'package-smoke',request:async request => {
        if(request.method==='POST') {
          assert.equal(JSON.stringify(request.json),'{"pageNo":1,"pageSize":20,"condition":{"resultDataParam":{"needCurrentNode":true}},"userid":'+operatorId+'}');
          return {data:[{requestId:operatorId,requestName:'Synthetic request'}]};
        }
        assert.equal(request.query.userid,operatorId);
        return {data:{workflowBaseInfo:{requestId:operatorId,flowStatus:{code:'0',desc:'Synthetic state'}},
          formData:{dataDetails:[{fieldId:'amount',content:'0.100000000000000001'}]}}};
      }});
      const todo = await reader.todo();
      assert.equal(todo.items[0].requestId,operatorId);
      assert.equal(todo.pagination.hasMore,false);
      const detail = await reader.detail({requestId:operatorId});
      assert.equal(detail.status.code,'0');
      assert.equal(detail.formData.dataDetails[0].content,'0.100000000000000001');
      assert.equal((await manager.logout()).status,'logged-out');
      assert.equal(state.getAuth(scope).secretRef,null);
      assert.equal(state.getOperatorVerification(binding),undefined);
      assert.throws(()=>actor.query(),{code:'OA_OPERATOR_VERIFICATION_STALE'});
    } finally { budget.dispose(); state.close(); }
  `], isolatedEnv);
  checks.push('installed OA auth, encrypted session persistence, cached token and logout work without legacy sources or network');
  checks.push('installed personnel verification persists its proof, encodes an exact 19-digit operator ID and invalidates on logout');
  checks.push('installed workflow reader projects todo pagination and detail fields using the verified operator');
  const doctorConfig = join(workspace, 'doctor-config.json');
  await writeFile(doctorConfig, JSON.stringify({schemaVersion:1,defaultProfile:'package',
    profiles:{package:{connections:{oa:'package-oa'}}},connections:{'package-oa':{
      provider:'oa',environment:'test',baseUrl:'https://oa.example.invalid/papi/openapi',tenantKey:'PACK_TENANT',corpId:'PACK_CORP',
      operatorId:'9007199254740993123',appKeyRef:'env:PACK_KEY',appSecretRef:'env:PACK_SECRET',
    }}}), {mode:0o600});
  const executeUrl = pathToFileURL(join(packageRoot, 'dist', 'runtime', 'execute.js')).href;
  run(['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { execute } from ${JSON.stringify(executeUrl)};
    const paths = [];
    globalThis.fetch = async (url,init) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if(path.endsWith('/oauth2/authorize')) return Response.json({errcode:0,code:'PACK_CODE'});
      if(path.endsWith('/oauth2/access_token')) return Response.json({errcode:0,accessToken:'PACK_ACCESS',refreshToken:'PACK_REFRESH',expires_in:7200});
      if(path.endsWith('/queryEmployee')) return Response.json({errcode:0,data:{current:1,pageSize:100,total:1,
        data:[{id:'9007199254740993123',username:'PACK_PRIVATE_NAME'}]}});
      if(path.endsWith('/getFieldById')) {
        assert.equal(new URL(String(url)).searchParams.get('id'),'9007199254740994005');
        assert.equal(new URL(String(url)).searchParams.get('userid'),'9007199254740993123');
        return Response.json({errcode:0,formFields:[{id:'9007199254740994001',dataKey:'amount',componentKey:'Money',private:'PACK_PRIVATE_NAME'}]});
      }
      assert.ok(path.endsWith('/getToDoWorkflowRequestList'));
      assert.equal(init.body,'{"pageNo":1,"pageSize":1,"condition":{"resultDataParam":{"needCurrentNode":true}},"userid":9007199254740993123}');
      return Response.json({errcode:0,data:[{requestId:'9007199254740993999',requestName:'PACK_PRIVATE_TITLE'}]});
    };
    const context = {signal:new AbortController().signal,config:{configPath:${JSON.stringify(doctorConfig)},env:{
      HUAQING_STATE_HOME:${JSON.stringify(join(workspace, 'doctor-state'))},HUAQING_CREDENTIAL_STORE:'encrypted-file',
      HUAQING_CREDENTIAL_MASTER_KEY:Buffer.alloc(32,43).toString('base64'),PACK_KEY:'PACK_KEY',PACK_SECRET:'PACK_SECRET',
    }}};
    assert.equal((await execute('system.doctor',{provider:'oa',live:false},context)).remoteVerified,false);
    assert.equal(paths.length,0);
    await execute('auth.login',{},context);
    const probe = await execute('system.doctor',{provider:'oa',live:true},context);
    assert.equal(probe.remoteVerified,true); assert.equal(probe.permissionsVerified,false);
    assert.deepEqual(probe.probe,{operation:'oa.workflow.todo',page:1,pageSize:1,checkedAt:probe.probe.checkedAt});
    assert.equal(paths.length,4);
    assert.doesNotMatch(JSON.stringify(probe),/PACK_PRIVATE|PACK_SECRET|PACK_ACCESS|9007199254740993999/);
    const fields = await execute('oa.workflow.fields',{formId:'9007199254740994005'},context);
    assert.deepEqual(fields,{formId:'9007199254740994005',fields:[{fieldId:'9007199254740994001',dataKey:'amount',
      componentKey:'Money',required:null,deleted:null,subFormId:null}]});
    assert.equal(paths.length,6);
    await execute('auth.logout',{},context);
  `], isolatedEnv);
  checks.push('installed doctor stays local by default and an explicit synthetic live probe returns only scoped evidence');
  checks.push('installed form metadata reader uses the same actor and preserves field IDs without legacy sources');
  const report = { version, platform: process.platform, arch: process.arch, node: process.version, artifactSha256: digest, checks, result: 'passed' };
  await mkdir(typeof reportPath === 'string' ? dirname(reportPath) : new URL('.', reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(workspace, { recursive: true, force: true });
}
