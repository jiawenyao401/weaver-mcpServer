import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { version } from '../src/runtime/version.js';
import manifest from '../skills/manifest.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function fixture(t: { after: (fn: () => Promise<unknown>) => void }) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-skills-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, 'malformed-config.json');
  await writeFile(config, 'this must never be read');
  return {
    home,
    run(args: string[], input?: string) {
      const result = spawnSync(process.execPath, [entry, '--config', config, ...args, '--format', 'json', '--non-interactive'], {
        cwd: home, shell: false, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, input,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
          HOME: home, USERPROFILE: home, HUAQING_STATE_HOME: join(home, 'state') },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout.trim().split('\n').length, 1);
      return { code: result.status, envelope: JSON.parse(result.stdout) };
    },
  };
}

test('Skills CLI discovery and schema work with malformed config and have no MCP opt-in', async t => {
  const f = await fixture(t);
  const list = f.run(['skills', 'list']);
  assert.equal(list.code, 0);
  assert.equal(list.envelope.operation, 'skills.list');
  assert.equal(list.envelope.data.version, version);
  assert.deepEqual(list.envelope.data.skills.map((skill: { id: string }) => skill.id), manifest.skills.map(skill => skill.id));
  assert.ok(list.envelope.data.skills.find((skill: { id: string }) => skill.id === 'oa-auth').operations.includes('oa.auth.login'));
  assert.deepEqual(f.run(['api', 'call', 'skills.list']).envelope.data, list.envelope.data);
  const schema = f.run(['schema', 'skills.export']);
  assert.equal(schema.code, 0);
  assert.deepEqual(schema.envelope.data.effects, ['local-file-write']);
  assert.equal(schema.envelope.data.mcp, undefined);
  assert.deepEqual(await readdir(f.home), ['malformed-config.json']);
});

test('Skills CLI export and API export preserve the same dependency closure and file bytes', async t => {
  const f = await fixture(t);
  for (const [skill, dependencies] of [
    ['oa-auth', ['shared', 'oa-auth']], ['oa-person', ['shared', 'oa-person']], ['oa-invoice-upload', ['shared', 'oa-invoice']],
    ['oa-approval', ['shared', 'oa-auth', 'oa-person', 'oa-file', 'oa-workflow']],
    ['workflow-expense', ['shared', 'oa-auth', 'oa-person', 'oa-file', 'oa-workflow', 'oa-invoice', 'oa-workflow-travel-expense-reimbursement', 'oa-workflow-commuting-expense-reimbursement']],
  ] as const) {
    const targetDir = `技能 with spaces ${skill}`;
    const command = f.run(['skills', 'export', skill, '--target-dir', targetDir]);
    assert.equal(command.code, 0);
    assert.equal(command.envelope.operation, 'skills.export');
    assert.equal(command.envelope.meta.status, 'complete');
    assert.equal(command.envelope.data.skill, skill);
    const canonical = dependencies.at(-1)!;
    const selected = manifest.skills.find(entry => entry.id === canonical)!;
    assert.deepEqual(command.envelope.data.skills, dependencies);
    assert.deepEqual((await readdir(command.envelope.data.targetDir)).sort(),
      dependencies.map(id => manifest.skills.find(entry => entry.id === id)!.directory).sort());
    if (dependencies.some(id => id === 'oa-person')) {
      const paths = command.envelope.data.files.map((file: { path: string }) => file.path);
      assert.ok(paths.includes('oa-person/references/read-person-query.md'));
      assert.ok(paths.includes('oa-person/references/operator-identity.md'));
    }
    if (canonical === 'oa-workflow-commuting-expense-reimbursement') {
      const paths = command.envelope.data.files.map((file: { path: string }) => file.path);
      assert.ok(paths.includes('oa-workflow-travel-expense-reimbursement/references/travel.md'));
      assert.ok(paths.includes('oa-workflow-commuting-expense-reimbursement/references/home-travel.md'));
      assert.ok(paths.includes('oa-auth/SKILL.md'));
      assert.ok(paths.includes('oa-person/SKILL.md'));
      assert.ok(paths.includes('oa-workflow/SKILL.md'));
      assert.ok(paths.includes('oa-workflow/references/execution.md'));
      assert.equal(paths.filter((path: string) => path === 'huaqing-shared/SKILL.md').length, 1);
      assert.ok(!paths.includes('huaqing-oa/SKILL.md'));
    }
    const api = f.run(['api', 'call', 'skills.export', '--input', '-'], JSON.stringify({ skill, targetDir: `api-export-${skill}` }));
    assert.equal(api.code, 0);
    assert.deepEqual(api.envelope.data.files, command.envelope.data.files);
    for (const file of command.envelope.data.files) {
      const content = await readFile(join(command.envelope.data.targetDir, file.path));
      assert.deepEqual(content, await readFile(join(api.envelope.data.targetDir, file.path)));
      assert.deepEqual(content, await readFile(new URL(`../skills/${file.path}`, import.meta.url)));
    }
    const unchanged = await readFile(join(command.envelope.data.targetDir, selected.directory, 'SKILL.md'));
    const repeat = f.run(['skills', 'export', skill, '--target-dir', targetDir]);
    assert.equal(repeat.code, 2);
    assert.equal(repeat.envelope.ok, false);
    assert.deepEqual(await readFile(join(command.envelope.data.targetDir, selected.directory, 'SKILL.md')), unchanged);
  }
});

test('Skills export rejects output redirection, missing fields, unknown skills and duplicate input before writing', async t => {
  const f = await fixture(t);
  for (const args of [
    ['skills', 'export', 'oa', '--target-dir', 'target', '--output', 'result.json'],
    ['skills', 'export', 'oa'],
    ['skills', 'export', 'unknown', '--target-dir', 'target'],
    ['skills', 'export', 'oa', '--target-dir', 'target', '--json', '{"skill":"oa"}'],
    ['api', 'call', 'skills.export', '--json', '{"skill":"oa","targetDir":"target","force":true}'],
  ]) {
    const result = f.run(args);
    assert.equal(result.code, 2);
    assert.equal(result.envelope.ok, false);
    assert.equal(result.envelope.meta.status, 'failed');
  }
  assert.deepEqual(await readdir(f.home), ['malformed-config.json']);
});
