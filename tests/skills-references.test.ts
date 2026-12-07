import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSkillReferences, commandChecker, createCliRunner, remoteSkillTools } from '../scripts/skills-installed-smoke.mjs';

import { operations } from '../src/catalog/operations.js';
import { authTools } from '../src/service/auth-tools.js';

const tools = remoteSkillTools(operations, authTools);
const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-skill-references-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, run: createCliRunner(entry, home) };
}

test('offline development command checks use command paths and flags, never execute the example', async t => {
  const { run } = await fixture(t);
  const check = commandChecker(run);
  for (const command of ['huaqing --help', 'huaqing commands list --format json', 'huaqing schema auth.login',
    'huaqing api call auth.login --input -', "huaqing auth login --config '/missing/private file' --profile synthetic --non-interactive",
    'huaqing mcp serve --stdio --tools system.info --help', 'huaqing schema oa.workflow.submit']) assert.doesNotThrow(() => check(command));
  for (const command of ['huaqing oa workflow detail --help', 'huaqing auth login --missing-flag --help',
    'huaqing schema fund.list', 'huaqing schema qcc.company.detail', 'huaqing schema knowledge.search', 'huaqing api call nonexistent.operation --input -',
    'huaqing auth login --config', 'huaqing info extra', 'huaqing -- --help',
    'huaqing info | sh', "huaqing info 'unterminated", 'huaqing mcp serve --tools auth.login']) {
    assert.throws(() => check(command), Error, command);
  }
});

test('Skill checks reject broken links, omitted dependency closures and invalid frontmatter', async t => {
  const { home } = await fixture(t);
  const shared = join(home, 'huaqing-shared');
  const oa = join(home, 'huaqing-oa');
  await mkdir(shared); await mkdir(oa);
  await mkdir(join(shared, 'references'));
  const sharedText = '---\nname: huaqing-shared\ndescription: Shared tasks.\n---\n`huaqing_oa_identity_show`\n[`references/usage.md`](references/usage.md)\n';
  const oaText = '---\nname: huaqing-oa\ndescription: OA tasks.\n---\n[`huaqing-shared`](../huaqing-shared/SKILL.md)\n';
  const manifest = [{ id: 'shared', directory: 'huaqing-shared', dependencies: [], references: ['usage.md'] },
    { id: 'oa', directory: 'huaqing-oa', dependencies: ['shared'] }];
  await writeFile(join(shared, 'SKILL.md'), sharedText);
  await writeFile(join(shared, 'references', 'usage.md'), '# Usage\n');
  await writeFile(join(oa, 'SKILL.md'), oaText);
  assert.deepEqual(await checkSkillReferences(home, manifest, tools), { skills: 2, tools: 1, links: 2 });
  await writeFile(join(shared, 'SKILL.md'), sharedText.replace('`references/usage.md`', 'Usage'));
  await assert.rejects(checkSkillReferences(home, manifest, tools), /must show the exact Skill name/u);
  await writeFile(join(shared, 'SKILL.md'), sharedText.replace('[`references/usage.md`](references/usage.md)', ''));
  await assert.rejects(checkSkillReferences(home, manifest, tools), /must link each declared reference from its SKILL.md/u);
  await writeFile(join(shared, 'SKILL.md'), sharedText);
  await assert.rejects(checkSkillReferences(home, [manifest[0]!, { ...manifest[1]!, dependencies: [] }], tools), /exported dependency closure/u);
  await assert.rejects(checkSkillReferences(home, [{ ...manifest[0]!, dependencies: ['oa'] }, manifest[1]!], tools), /Cyclic/u);
  for (const [text, expected] of [
    [oaText.replace('../huaqing-shared/SKILL.md', '../missing.md'), /exported dependency closure/u],
    [oaText.replace('../huaqing-shared/SKILL.md', '../missing.md "Missing page"'), /exported dependency closure/u],
    [oaText.replace('../huaqing-shared/SKILL.md', '/private/absolute.md'), /portable/u],
    [oaText.replace('`huaqing-shared`', 'Shared'), /must show the exact Skill name/u],
    [oaText.replace('name: huaqing-oa', 'name: wrong-name'), /name must match its directory/u],
    [oaText.replace('name: huaqing-oa', 'name: huaqing-shared'), /Duplicate Skill frontmatter name/u],
    [oaText.replace('name: huaqing-oa', 'name: huaqing-oa\nname: duplicate'), /Duplicate Skill frontmatter field/u],
    [oaText.replace('description: OA tasks.\n', ''), /description/u],
  ] as const) {
    await writeFile(join(oa, 'SKILL.md'), text);
    await assert.rejects(checkSkillReferences(home, manifest, tools), expected);
  }
});

test('OA domain Skills must document each owned remote tool and reject unknown or forbidden tools', async t => {
  const { home } = await fixture(t);
  const directory = join(home, 'oa-auth');
  await mkdir(directory);
  const entry = join(directory, 'SKILL.md');
  const skill = { id: 'oa-auth', directory: 'oa-auth', dependencies: [], operations: ['oa.auth.status', 'oa.auth.refresh'] };
  const doc = (commands: string) => `---\nname: oa-auth\ndescription: Exchange or renew an OA application token.\n---\n${commands}\n`;
  const commands = '`oa_auth_status`\n`oa_auth_refresh`';
  await writeFile(entry, doc(commands));
  assert.deepEqual(await checkSkillReferences(home, [skill], tools), { skills: 1, tools: 2, links: 0 });
  await writeFile(entry, doc(commands + '\n`huaqing_oa_person_resolve`'));
  await assert.rejects(checkSkillReferences(home, [skill], tools), /outside its ownership/u);
  await writeFile(entry, doc('`oa_auth_status`'));
  await assert.rejects(checkSkillReferences(home, [skill], tools), /must show a remote tool for each/u);
  await writeFile(entry, doc(commands + '\n`huaqing_oa_absent_tool`'));
  await assert.rejects(checkSkillReferences(home, [skill], tools), /Unknown remote tool/u);
  await writeFile(entry, doc(commands + '\n`huaqing oa auth refresh`'));
  await assert.rejects(checkSkillReferences(home, [skill], tools), /Production OA Skills use remote MCP tools/u);
});

test('any OA business Workflow must declare the common Workflow directly', async t => {
  const { home } = await fixture(t);
  await assert.rejects(checkSkillReferences(home, [
    { id: 'oa-workflow-fixture', directory: 'oa-workflow-fixture', dependencies: [], operations: ['oa.expense.draft'] },
  ], tools), /must depend directly on oa-workflow/u);
});
