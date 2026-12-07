import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { runOperation } from '../examples/node-process.mjs';

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-harness-write-')); t.after(() => rm(home, { recursive: true, force: true }));
  const entry = join(home, 'literal CLI.mjs');
  await writeFile(entry, `let input='';for await(const chunk of process.stdin)input+=chunk;process.stdout.write(JSON.stringify({schemaVersion:1,ok:true,operation:process.argv[4],data:{args:process.argv.slice(2),input:JSON.parse(input)},error:null,warnings:[],meta:{requestId:'synthetic-process',status:'complete'}})+'\\n');`);
  return { home, entry };
}
test('Node process adapter forwards only explicit execution grants as literal flags and keeps business stdin intact', async t => {
  const f = await fixture(t), marker = join(f.home, 'must-not-exist'), key = `literal;$(touch '${marker}')`;
  const result = await runOperation({ operation: 'oa.expense.amend', input: { targetRequestId: '9007199254740993123' }, cliPath: f.entry,
    configPath: join(f.home, 'configuration with spaces.json'), profile: '--literal-profile', execution: { confirm: true, idempotencyKey: key, dryRun: true } });
  assert.equal(result.issue, null); assert.equal(result.exitCode, 0);
  const data = result.envelope!.data as { args: string[]; input: unknown };
  assert.ok(data.args.includes('--yes')); assert.ok(data.args.includes('--dry-run')); assert.ok(data.args.includes(`--idempotency-key=${key}`));
  assert.ok(data.args.includes('--profile=--literal-profile')); assert.deepEqual(data.input, { targetRequestId: '9007199254740993123' });
  await assert.rejects(access(marker), { code: 'ENOENT' });
});
test('invalid process execution options do not start a child and cannot become arbitrary CLI flags', async t => {
  const f = await fixture(t);
  for (const execution of [{ confirm: false }, { dryRun: false }, { idempotencyKey: '' }, { idempotencyKey: 'x\ny' }, { idempotencyKey: '界'.repeat(100) }, { env: {} }, []]) {
    const result = await runOperation({ operation: 'system.info', cliPath: f.entry, execution } as unknown as Parameters<typeof runOperation>[0]);
    assert.equal(result.started, false); assert.equal(result.issue, 'OPTIONS_INVALID'); assert.equal(result.envelope, null);
  }
});
test('POSIX adapter preserves legacy positions and accepts only delimited execution flags', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t), shell = fileURLToPath(new URL('../examples/shell-process.sh', import.meta.url));
  const marker = join(f.home, 'must-not-exist'), key = `literal;$(touch '${marker}')`;
  const result = spawnSync('/bin/sh', [shell, 'operations.apply', 'config with spaces.json', '--literal-profile', '--', '--yes', '--idempotency-key', key, '--dry-run'], {
    env: { PATH: process.env.PATH, HUAQING_NODE: process.execPath, HUAQING_CLI_ENTRY: f.entry }, input: '{}\n', encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
  const data = JSON.parse(result.stdout).data as { args: string[] };
  assert.ok(data.args.includes('--config=config with spaces.json')); assert.ok(data.args.includes('--profile=--literal-profile'));
  assert.ok(data.args.includes('--yes')); assert.ok(data.args.includes('--dry-run')); assert.ok(data.args.includes(`--idempotency-key=${key}`));
  await assert.rejects(access(marker), { code: 'ENOENT' });
  const bad = spawnSync('/bin/sh', [shell, 'system.info', '--', '--config', 'injected'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(bad.status, 2); assert.equal(bad.stdout, ''); assert.equal(bad.stderr.includes('injected'), false);
});
