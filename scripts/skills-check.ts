import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { checkSkillReferences, remoteSkillTools } from './skills-installed-smoke.mjs';
import { operations } from '../src/catalog/operations.js';
import { authTools } from '../src/service/auth-tools.js';
import { listSkills } from '../src/skills/bundle.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'skills', 'manifest.json'), 'utf8'));
assert.equal(manifest.schemaVersion, 1);
const listed = await listSkills();
assert.deepEqual(listed.skills.map(({ name, description, ...entry }) => entry),
  manifest.skills.map(({ references, ...entry }: { references?: string[] }) => entry));
const directories = (await readdir(join(root, 'skills'), { withFileTypes: true })).filter(entry => entry.isDirectory());
// Empty workspace directories contain no Skill and are absent from release archives.
const packagedDirectories = [];
for (const entry of directories) {
  if ((await readdir(join(root, 'skills', entry.name))).length > 0) packagedDirectories.push(entry.name);
}
assert.deepEqual(packagedDirectories.sort(),
  manifest.skills.map((entry: { directory: string }) => entry.directory).sort(), 'Every top-level Skill directory must be registered.');
const toolOperations = remoteSkillTools(operations, authTools);
const oaOperations = [...new Set(toolOperations.values())].filter(operation => operation.startsWith('oa.')).sort();
assert.deepEqual(manifest.skills.flatMap((entry: { operations?: string[] }) => entry.operations ?? []).sort(),
  oaOperations, 'Each remotely callable OA operation must have exactly one owning Skill.');
console.log(JSON.stringify(await checkSkillReferences(join(root, 'skills'), manifest.skills, toolOperations)));
