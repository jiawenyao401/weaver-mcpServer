import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { exportSkills, listSkills } from '../src/skills/bundle.js';
import { findOperation } from '../src/catalog/operations.js';
import { CliError } from '../src/runtime/errors.js';
import { version } from '../src/runtime/version.js';
import manifest from '../skills/manifest.json' with { type: 'json' };

const oaBundle = ['shared', 'oa-auth', 'oa-person', 'oa-file', 'oa-invoice', 'oa-workflow'];
const workflowBundle = ['shared', 'oa-auth', 'oa-person', 'oa-file', 'oa-workflow'];
const expenseBundle = [...workflowBundle, 'oa-invoice', 'oa-workflow-travel-expense-reimbursement'];
const homeBundle = [...expenseBundle, 'oa-workflow-commuting-expense-reimbursement'];

test('skills list reads the shipped manifest and frontmatter without business configuration', async () => {
  const listed = await listSkills();
  assert.equal(listed.version, version);
  assert.deepEqual(listed.skills.map(({ description, name, ...entry }) => ({ ...entry, name })),
    manifest.skills.map(({ references, ...entry }) => ({ ...entry, name: entry.directory })));
  assert.deepEqual(listed.skills.map(skill => skill.id), [...oaBundle, 'oa-workflow-travel-expense-reimbursement', 'oa-workflow-commuting-expense-reimbursement']);
  assert.ok(listed.skills.find(skill => skill.id === 'oa-auth')?.operations?.includes('oa.auth.login'));
  const workflow = listed.skills.find(skill => skill.id === 'oa-workflow');
  assert.deepEqual(workflow?.dependencies, ['shared', 'oa-auth', 'oa-person', 'oa-file']);
  assert.ok(workflow?.operations?.includes('oa.workflow.detail'));
  assert.deepEqual(listed.skills.find(skill => skill.id === 'oa-workflow-travel-expense-reimbursement')?.dependencies, ['oa-workflow', 'oa-invoice', 'oa-file']);
  assert.ok(listed.skills.find(skill => skill.id === 'oa-workflow-travel-expense-reimbursement')?.operations?.includes('oa.expense.invoice.save'));
  const home = listed.skills.find(skill => skill.id === 'oa-workflow-commuting-expense-reimbursement');
  assert.deepEqual(home?.dependencies, ['oa-workflow', 'oa-workflow-travel-expense-reimbursement']);
  assert.deepEqual(home?.operations, ['oa.expense.home.draft', 'oa.expense.home.fill']);
  assert.ok(workflow?.operations?.includes('oa.workflow.travel.application.draft'));
  assert.equal(listed.skills.find(skill => skill.id === 'shared')?.operations, undefined);
  assert.ok(listed.skills.every(skill => typeof skill.description === 'string' && skill.description.length > 0));
});

test('OA task routes survive the host’s 60-character Skill index preview', async () => {
  const { skills } = await listSkills();
  const routes = [
    ['oa-workflow', 'oa.workflow.todo', 'oa.workflow.form.context'],
    ['oa-workflow-travel-expense-reimbursement', 'oa.expense.inspect', 'includeFillStatus:true'],
    ['oa-workflow-commuting-expense-reimbursement', 'oa.expense.inspect', 'home-travel'],
  ] as const;
  for (const [skillId, operation, qualifier] of routes) {
    assert.ok(findOperation(operation)?.mcp);
    const desc = skills.find(skill => skill.id === skillId)!.description;
    const preview = desc.length > 60 ? desc.slice(0, 57) + '...' : desc;
    assert.ok(preview.includes(operation), skillId);
    assert.ok(preview.includes(qualifier), skillId);
  }
});

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'huaqing-skills-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('explicit skills exports contain exact source files and only their declared dependencies', async (t) => {
  const parent = await directory(t);
  for (const [skill, ids] of [
    ['shared', ['shared']], ['oa-auth', ['shared', 'oa-auth']], ['oa-auth-token', ['shared', 'oa-auth']],
    ['oa-identity-verify', ['shared', 'oa-person']], ['oa-file-upload', ['shared', 'oa-file']],
    ['oa-invoice-upload', ['shared', 'oa-invoice']], ['oa-workflow', workflowBundle],
    ['oa-approval', workflowBundle], ['oa-workflow-detail', workflowBundle], ['oa-workflow-travel-expense-reimbursement', expenseBundle],
    ['oa-expense-invoice-save', expenseBundle], ['workflow-expense', homeBundle], ['oa-workflow-expense', homeBundle],
    ['oa-workflow-travel-application', workflowBundle],
    ['oa-workflow-commuting-expense-reimbursement', homeBundle],
    ['oa', oaBundle],
  ] as const) {
    const entries = ids.map(id => manifest.skills.find(entry => entry.id === id)!);
    const target = join(parent, `${skill} 导出 with spaces`);
    const result = await exportSkills({ skill, targetDir: target });
    assert.equal(result.version, version);
    assert.equal(result.skill, skill);
    assert.equal(result.targetDir, await realpath(target));
    assert.deepEqual(result.skills, ids);
    assert.deepEqual((await readdir(result.targetDir)).sort(), entries.map(entry => entry.directory).sort());
    assert.deepEqual(result.files.map(file => file.path), entries.flatMap(entry => [
      `${entry.directory}/SKILL.md`,
      ...(entry.references ?? []).map(name => `${entry.directory}/references/${name}`),
    ]));
    for (const file of result.files) {
      const content = await readFile(join(result.targetDir, file.path));
      assert.deepEqual(content, await readFile(new URL(`../skills/${file.path}`, import.meta.url)));
      assert.equal(file.bytes, content.length);
      assert.equal(file.sha256, createHash('sha256').update(content).digest('hex'));
    }
  }
});

function failsWith(code: string, exitCode: number): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.equal(error.retryable, false);
    return true;
  };
}

async function handlePrototype(parent: string): Promise<FileHandle> {
  const handle = await open(join(parent, 'handle-probe'), 'wx');
  try { return Object.getPrototypeOf(handle) as FileHandle; } finally { await handle.close(); }
}

test('existing files, directories and symlinks are preserved; symlink parents resolve canonically', async (t) => {
  const parent = await directory(t);
  const existing = join(parent, 'existing');
  await mkdir(existing);
  await writeFile(join(existing, 'keep.txt'), 'caller-owned');
  const file = join(parent, 'file');
  await writeFile(file, 'original');
  for (const targetDir of [existing, file]) {
    await assert.rejects(exportSkills({ skill: 'oa', targetDir }), failsWith('SKILLS_TARGET_EXISTS', 2));
  }
  assert.equal(await readFile(join(existing, 'keep.txt'), 'utf8'), 'caller-owned');
  assert.equal(await readFile(file, 'utf8'), 'original');
  await assert.rejects(exportSkills({ skill: 'shared', targetDir: join(parent, 'missing', 'target') }), failsWith('SKILLS_TARGET_INVALID', 2));
  if (process.platform !== 'win32') {
    const existingLink = join(parent, 'existing-link');
    await symlink(existing, existingLink);
    await assert.rejects(exportSkills({ skill: 'oa', targetDir: existingLink }), failsWith('SKILLS_TARGET_EXISTS', 2));
    assert.equal(await readlink(existingLink), existing);
    const parentLink = join(parent, 'parent-link');
    await symlink(parent, parentLink);
    const result = await exportSkills({ skill: 'shared', targetDir: join(parentLink, 'new export') });
    assert.equal(result.targetDir, join(await realpath(parent), 'new export'));
    assert.equal(await readFile(join(result.targetDir, result.files[0]!.path), 'utf8'), await readFile(new URL('../skills/huaqing-shared/SKILL.md', import.meta.url), 'utf8'));
  }
});

test('two concurrent exports claim one new target without merging or overwriting', async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'concurrent');
  const attempts = await Promise.allSettled([
    exportSkills({ skill: 'oa', targetDir }), exportSkills({ skill: 'oa', targetDir }),
  ]);
  const success = attempts.filter(item => item.status === 'fulfilled');
  const failure = attempts.filter(item => item.status === 'rejected');
  assert.equal(success.length, 1);
  assert.equal(failure.length, 1);
  failsWith('SKILLS_TARGET_EXISTS', 2)((failure[0] as PromiseRejectedResult).reason);
  const result = (success[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof exportSkills>>>).value;
  assert.deepEqual(result.skills, oaBundle);
  for (const item of result.files) {
    const content = await readFile(join(result.targetDir, item.path));
    assert.equal(createHash('sha256').update(content).digest('hex'), item.sha256);
  }
});

test('cancellation before target claim does not create or modify any directory', async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'cancelled');
  const controller = new AbortController();
  controller.abort(new Error('private caller reason'));
  await assert.rejects(exportSkills({ skill: 'oa', targetDir, signal: controller.signal }), failsWith('CANCELLED', 130));
  await assert.rejects(lstat(targetDir), { code: 'ENOENT' });
  assert.deepEqual(await readdir(parent), []);
});

test('a write failure retains partial files and unknown caller contents without exposing the cause', async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'partial');
  const prototype = await handlePrototype(parent);
  const original = prototype.writeFile;
  t.mock.method(prototype, 'writeFile', async function (this: FileHandle, ...args: Parameters<FileHandle['writeFile']>) {
    await original.call(this, ...args);
    writeFileSync(join(targetDir, 'caller-owned.txt'), 'preserve me');
    throw new Error('canary-private-write-failure');
  });
  await assert.rejects(exportSkills({ skill: 'oa', targetDir }), error => {
    failsWith('SKILLS_EXPORT_PARTIAL', 11)(error);
    assert.doesNotMatch(JSON.stringify(error), /canary-private-write-failure/u);
    assert.doesNotMatch((error as Error).message, /canary-private-write-failure/u);
    return true;
  });
  assert.equal(await readFile(join(targetDir, 'caller-owned.txt'), 'utf8'), 'preserve me');
  assert.deepEqual(await readFile(join(targetDir, 'huaqing-shared/SKILL.md')), await readFile(new URL('../skills/huaqing-shared/SKILL.md', import.meta.url)));
  await assert.rejects(lstat(join(targetDir, 'oa-auth')), { code: 'ENOENT' });
  await assert.rejects(exportSkills({ skill: 'shared', targetDir }), failsWith('SKILLS_TARGET_EXISTS', 2));
});

test('cancellation during a file write reports retained partial export', async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'cancel-during-write');
  const controller = new AbortController();
  const prototype = await handlePrototype(parent);
  const original = prototype.writeFile;
  t.mock.method(prototype, 'writeFile', async function (this: FileHandle, ...args: Parameters<FileHandle['writeFile']>) {
    await original.call(this, ...args);
    controller.abort();
  });
  await assert.rejects(exportSkills({ skill: 'oa', targetDir, signal: controller.signal }), failsWith('SKILLS_EXPORT_PARTIAL', 11));
  assert.ok((await lstat(targetDir)).isDirectory());
  assert.deepEqual(await readFile(join(targetDir, 'huaqing-shared/SKILL.md')), await readFile(new URL('../skills/huaqing-shared/SKILL.md', import.meta.url)));
  await assert.rejects(lstat(join(targetDir, 'oa-auth')), { code: 'ENOENT' });
});

test('cancellation after the final file sync preserves the known completed result', async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'committed');
  const controller = new AbortController();
  const prototype = await handlePrototype(parent);
  const original = prototype.sync;
  const fileCount = 1 + (manifest.skills.find(skill => skill.id === 'shared')?.references?.length ?? 0);
  let filesSynced = 0;
  t.mock.method(prototype, 'sync', async function (this: FileHandle) {
    await original.call(this);
    if ((await this.stat()).isFile() && ++filesSynced === fileCount) controller.abort();
  });
  const result = await exportSkills({ skill: 'shared', targetDir, signal: controller.signal });
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(result.skills, ['shared']);
  assert.equal(result.files.length, fileCount);
  assert.equal(createHash('sha256').update(await readFile(join(result.targetDir, result.files[0]!.path))).digest('hex'), result.files[0]!.sha256);
});

test('directory durability failure reports committed uncertainty and preserves every complete file', { skip: process.platform === 'win32' }, async (t) => {
  const parent = await directory(t);
  const targetDir = join(parent, 'uncertain');
  const prototype = await handlePrototype(parent);
  const original = prototype.sync;
  t.mock.method(prototype, 'sync', async function (this: FileHandle) {
    if ((await this.stat()).isDirectory()) throw new Error('private-directory-sync-failure');
    await original.call(this);
  });
  await assert.rejects(exportSkills({ skill: 'oa', targetDir }), error => {
    failsWith('SKILLS_EXPORT_COMMIT_UNCERTAIN', 11)(error);
    assert.doesNotMatch(JSON.stringify(error), /private-directory-sync-failure/u);
    return true;
  });
  for (const path of ['huaqing-shared', 'oa-auth', 'oa-workflow']) {
    assert.deepEqual(await readFile(join(targetDir, `${path}/SKILL.md`)), await readFile(new URL(`../skills/${path}/SKILL.md`, import.meta.url)));
  }
});
