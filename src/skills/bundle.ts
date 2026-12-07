import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../runtime/errors.js';
import { version } from '../runtime/version.js';

const oaDomainSkillIds = ['oa-auth', 'oa-person', 'oa-file', 'oa-invoice', 'oa-workflow'] as const;
export const skillIds = ['shared', ...oaDomainSkillIds, 'oa-workflow-travel-expense-reimbursement', 'oa-workflow-commuting-expense-reimbursement'] as const;
export type SkillId = typeof skillIds[number];
const legacySkillAliases = {
  'oa-auth-get-code': 'oa-auth',
  'oa-auth-token': 'oa-auth',
  'oa-auth-refresh': 'oa-auth',
  'oa-auth-status': 'oa-auth',
  'oa-auth-logout': 'oa-auth',
  'oa-auth-login': 'oa-auth',
  'oa-identity-show': 'oa-person',
  'oa-identity-verify': 'oa-person',
  'oa-person-resolve': 'oa-person',
  'oa-file-upload': 'oa-file',
  'oa-invoice-upload': 'oa-invoice',
  'oa-invoice-query': 'oa-invoice',
  'oa-invoice-inspect': 'oa-invoice',
  'oa-approval': 'oa-workflow',
  'oa-workflow-todo': 'oa-workflow',
  'oa-workflow-detail': 'oa-workflow',
  'oa-workflow-fields': 'oa-workflow',
  'oa-workflow-draft-create': 'oa-workflow',
  'oa-workflow-form-fill': 'oa-workflow',
  'oa-invoice-match': 'oa-workflow-travel-expense-reimbursement',
  'oa-invoice-materials-check': 'oa-workflow-travel-expense-reimbursement',
  'oa-city-search': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-materials-check': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-draft': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-home-draft': 'oa-workflow-commuting-expense-reimbursement',
  'oa-expense-invoice-preflight': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-invoice-save': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-invoice-link': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-amend': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-inspect': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-complete': 'oa-workflow-travel-expense-reimbursement',
  'oa-expense-invoice-verify': 'oa-workflow-travel-expense-reimbursement',
  'oa-workflow-submit': 'oa-workflow-travel-expense-reimbursement',
  'oa-workflow-expense': 'oa-workflow-commuting-expense-reimbursement',
  'workflow-expense': 'oa-workflow-commuting-expense-reimbursement',
  'oa-workflow-travel-application': 'oa-workflow',
} as const satisfies Record<string, SkillId>;
export type SkillExportId = SkillId | 'oa' | keyof typeof legacySkillAliases;
export const skillExportIds: readonly string[] = [...skillIds, 'oa', ...Object.keys(legacySkillAliases)];
function skillId(value: unknown): value is SkillId { return typeof value === 'string' && (skillIds as readonly string[]).includes(value); }
export interface SkillInfo {
  id: SkillId; name: string; description: string; directory: string; dependencies: SkillId[]; operations?: string[];
}
export interface SkillsList { version: string; skills: SkillInfo[] }
export interface SkillsExport {
  version: string; skill: SkillExportId; targetDir: string; skills: SkillId[];
  files: { path: string; bytes: number; sha256: string }[];
}
interface BundledFile { path: string; content: Buffer }
interface BundledSkill { info: SkillInfo; files: BundledFile[] }
const sourceRoot = fileURLToPath(new URL('../../skills/', import.meta.url));

function invalidBundle(): never {
  throw new CliError('SKILLS_BUNDLE_INVALID', 'The packaged skills bundle is incomplete or invalid.', {
    exitCode: 70, hint: 'Verify the installed package version and reinstall its complete skills bundle.',
  });
}
function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliError('CANCELLED', 'Skills export was cancelled.', { exitCode: 130 });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...expected].sort().join(',');
}

function closure(skills: BundledSkill[], ids: readonly SkillId[]): BundledSkill[] {
  const ordered: BundledSkill[] = [];
  const visiting = new Set<SkillId>();
  function visit(current: SkillId): void {
    const skill = skills.find(item => item.info.id === current);
    if (!skill || visiting.has(current)) invalidBundle();
    if (ordered.includes(skill)) return;
    visiting.add(current);
    for (const dependency of skill.info.dependencies) visit(dependency);
    visiting.delete(current);
    ordered.push(skill);
  }
  for (const id of ids) visit(id);
  return ordered;
}

async function readSource(path: string, maximum: number, signal?: AbortSignal): Promise<Buffer> {
  checkCancelled(signal);
  if (!(await lstat(path)).isFile()) invalidBundle();
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maximum) invalidBundle();
    const bytes = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < bytes.length) {
      checkCancelled(signal);
      const read = await file.read(bytes, size, bytes.length - size, null);
      if (read.bytesRead === 0) break;
      size += read.bytesRead;
    }
    if (size > maximum) invalidBundle();
    return bytes.subarray(0, size);
  } finally { await file.close(); }
}

function scalar(value: string): string {
  let parsed: unknown = value;
  if (value.startsWith('"')) parsed = JSON.parse(value);
  else if (value.startsWith("'")) {
    if (!value.endsWith("'")) invalidBundle();
    parsed = value.slice(1, -1).replaceAll("''", "'");
  } else if (/^[|>\[{&*!]/u.test(value)) invalidBundle();
  if (typeof parsed !== 'string' || !parsed.length || parsed.trim() !== parsed || /[\u0000-\u001f\u007f]/u.test(parsed)) invalidBundle();
  return parsed;
}

function frontmatter(content: Buffer): { name: string; description: string } {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(content).replaceAll('\r\n', '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(text);
  if (!match) invalidBundle();
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const field = /^(name|description|version|name_zh|description_zh):[ \t]*(.*)$/u.exec(line);
    if (!field || Object.hasOwn(fields, field[1]!)) invalidBundle();
    const key = field[1]!, value = field[2]!;
    fields[key] = !value && (key === 'name_zh' || key === 'description_zh') ? '' : scalar(value);
  }
  if (!fields.name || !fields.description) invalidBundle();
  return { name: fields.name, description: fields.description };
}

async function loadBundle(signal?: AbortSignal): Promise<BundledSkill[]> {
  try {
    if (!(await lstat(sourceRoot)).isDirectory()) invalidBundle();
    const manifest: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readSource(join(sourceRoot, 'manifest.json'), 64 * 1024, signal)));
    if (!object(manifest) || !keys(manifest, ['schemaVersion', 'skills']) || manifest.schemaVersion !== 1 ||
        !Array.isArray(manifest.skills) || manifest.skills.length !== skillIds.length) invalidBundle();
    const skills: BundledSkill[] = [];
    const operations = new Set<string>();
    for (const entry of manifest.skills) {
      if (!object(entry) || !keys(entry, ['id', 'directory', 'dependencies',
        ...(Object.hasOwn(entry, 'references') ? ['references'] : []), ...(Object.hasOwn(entry, 'operations') ? ['operations'] : [])]) ||
          !skillId(entry.id) || entry.directory !== (entry.id.startsWith('oa-') ? entry.id : `huaqing-${entry.id}`) ||
          !Array.isArray(entry.dependencies) ||
          entry.dependencies.some(id => !skillId(id) || id === entry.id) ||
          new Set(entry.dependencies).size !== entry.dependencies.length) invalidBundle();
      const operationIds = entry.operations;
      if (entry.id.startsWith('oa-')) {
        if (!Array.isArray(operationIds) || !operationIds.length ||
            (entry.id.startsWith('oa-workflow-') && !entry.dependencies.includes('oa-workflow'))) invalidBundle();
        for (const operation of operationIds) {
          if (typeof operation !== 'string' || !/^(?:oa|auth)(?:\.[a-z][a-z0-9]*){1,5}(?![\s\S])/u.test(operation) || operations.has(operation)) invalidBundle();
          operations.add(operation);
        }
      } else if (operationIds !== undefined) invalidBundle();
      const directory = join(sourceRoot, entry.directory);
      if (skills.some(skill => skill.info.id === entry.id) || !(await lstat(directory)).isDirectory()) invalidBundle();
      const references = Object.hasOwn(entry, 'references') ? entry.references : [];
      if (!Array.isArray(references) || references.length > 32 || new Set(references).size !== references.length ||
        references.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}\.md(?![\s\S])/u.test(name))) invalidBundle();
      if (references.length && !(await lstat(join(directory, 'references'))).isDirectory()) invalidBundle();
      const content = await readSource(join(directory, 'SKILL.md'), 256 * 1024, signal);
      const metadata = frontmatter(content);
      if (metadata.name !== entry.directory) invalidBundle();
      const files: BundledFile[] = [{ path: 'SKILL.md', content }];
      for (const name of references) {
        files.push({ path: `references/${name}`, content: await readSource(join(directory, 'references', name), 256 * 1024, signal) });
      }
      skills.push({ info: { id: entry.id, directory: entry.directory, dependencies: entry.dependencies as SkillId[], ...metadata,
        ...(Array.isArray(operationIds) ? { operations: operationIds as string[] } : {}) }, files });
    }
    for (const skill of skills) {
      const dependencies = closure(skills, [skill.info.id]);
      if (skill.info.id.startsWith('oa-') && !dependencies.some(item => item.info.id === 'shared')) invalidBundle();
    }
    checkCancelled(signal);
    return skills;
  } catch (error) {
    if (error instanceof CliError) throw error;
    invalidBundle();
  }
}

export async function listSkills(): Promise<SkillsList> {
  return { version, skills: (await loadBundle()).map(skill => skill.info) };
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** The parent directory is controlled by the caller. New targets are claimed atomically, never merged. */
export async function exportSkills(options: { skill: SkillExportId; targetDir: string; signal?: AbortSignal }): Promise<SkillsExport> {
  const { skill, targetDir, signal } = options;
  checkCancelled(signal);
  if (!skillExportIds.includes(skill)) throw new CliError('SKILLS_SELECTION_INVALID', 'Select a packaged skill ID.');
  if (typeof targetDir !== 'string' || !targetDir.trim().length || /[\u0000-\u001f\u007f]/u.test(targetDir)) {
    throw new CliError('SKILLS_TARGET_INVALID', 'Provide an explicit new target directory with an existing parent.');
  }
  const ids = skillId(skill) ? [skill] : skill === 'oa' ? oaDomainSkillIds : [legacySkillAliases[skill]];
  const selected = closure(await loadBundle(signal), ids);
  const requested = resolve(targetDir);
  let parent: string;
  try {
    if (requested === parse(requested).root) throw new Error();
    parent = await realpath(dirname(requested));
    if (!(await lstat(parent)).isDirectory()) throw new Error();
  } catch {
    checkCancelled(signal);
    throw new CliError('SKILLS_TARGET_INVALID', 'Provide an explicit new target directory with an existing parent.');
  }
  const target = join(parent, basename(requested));
  const files = selected.flatMap(item => item.files.map(file => ({ path: `${item.info.directory}/${file.path}`,
    bytes: file.content.length, sha256: createHash('sha256').update(file.content).digest('hex') })));
  let claimed = false;
  let committed = false;
  try {
    checkCancelled(signal);
    await mkdir(target, { mode: 0o755 });
    claimed = true;
    for (const item of selected) {
      checkCancelled(signal);
      const directory = join(target, item.info.directory);
      await mkdir(directory, { mode: 0o755 });
      if (item.files.length > 1) await mkdir(join(directory, 'references'), { mode: 0o755 });
      for (const file of item.files) {
        checkCancelled(signal);
        const output = await open(join(directory, file.path), 'wx', 0o644);
        try {
          checkCancelled(signal);
          await output.writeFile(file.content, signal === undefined ? undefined : { signal });
          checkCancelled(signal);
          await output.sync();
        } finally { await output.close(); }
      }
    }
    // Every published file is complete. Cancellation cannot undo that known result.
    committed = true;
    if (process.platform !== 'win32') {
      for (const item of selected) {
        const directory = join(target, item.info.directory);
        if (item.files.length > 1) await syncDirectory(join(directory, 'references'));
        await syncDirectory(directory);
      }
      await syncDirectory(target);
      await syncDirectory(parent);
    }
    return { version, skill, targetDir: target, skills: selected.map(item => item.info.id), files };
  } catch (error) {
    if (committed) throw new CliError('SKILLS_EXPORT_COMMIT_UNCERTAIN', 'Skill files are complete, but durability could not be confirmed.', {
      exitCode: 11, hint: 'Inspect the explicit target directory before deciding what to do next. Do not assume the export did not occur.',
    });
    if (claimed) throw new CliError('SKILLS_EXPORT_PARTIAL', 'The skill export is incomplete and its target directory has been retained.', {
      exitCode: 11, hint: 'Inspect the explicit target directory and choose a new directory before retrying. Unknown contents were preserved.',
    });
    checkCancelled(signal);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CliError('SKILLS_TARGET_EXISTS', 'The skill export target already exists.', { hint: 'Choose a new target directory. Existing paths are never overwritten or merged.' });
    }
    throw new CliError('SKILLS_EXPORT_FAILED', 'The skill export target could not be created.', { exitCode: 70,
      hint: 'Check the parent directory permissions and available disk space.' });
  }
}
