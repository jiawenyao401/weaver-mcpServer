// Only Node builtins are required. Copy this file to an offline host and run:
// node skills-installed-smoke.mjs /absolute/installed/dist/cli.js [expectedVersion]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** @typedef {{id:string,directory:string,dependencies:string[],references?:string[],operations?:string[]}} Skill */
/** @typedef {(args:string[],expectedExit?:number)=>string} RunCli */

/** @param {string} entry @param {string} home @param {string[]} [nodeArgs] @returns {RunCli} */
export function createCliRunner(entry, home, nodeArgs = []) {
  return (args, expectedExit = 0) => {
    const result = spawnSync(process.execPath, [...nodeArgs, entry, ...args], {
      cwd: home, shell: false, input: '', encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: join(home, 'config'), HUAQING_STATE_HOME: join(home, 'state') },
    });
    assert.equal(result.error, undefined, 'The isolated CLI process failed or exceeded its budget.');
    assert.equal(result.status, expectedExit, 'The isolated CLI returned an unexpected exit code.');
    assert.equal(result.stderr, '', 'The isolated CLI wrote unexpected stderr.');
    return result.stdout;
  };
}

/** @param {RunCli} run @param {string[]} args @param {number} [exit] */
function jsonCall(run, args, exit = 0) {
  const envelope = JSON.parse(run([...args, '--format=json', '--non-interactive'], exit));
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.ok, exit === 0);
  return envelope;
}

/** A deliberately limited single-line format, never evaluated as shell code.
 * @param {string} text @returns {string[]}
 */
function commandTokens(text) {
  assert.ok(!/[`$;|&<>\\\n\r]/u.test(text), 'Skill commands must be literal single-line argument lists.');
  const tokens = [...text.matchAll(/'([^']*)'|"([^"]*)"|([^\s'"]+)/gu)].map(match => match[1] ?? match[2] ?? match[3]);
  const remainder = text.replace(/'[^']*'|"[^"]*"|[^\s'"]+/gu, '').trim();
  assert.equal(remainder, '', 'Unterminated command quoting.');
  assert.ok(tokens.every(token => typeof token === 'string' && token.length > 0));
  assert.equal(tokens.shift(), 'huaqing');
  assert.ok(!tokens.includes('--'), 'Skill commands cannot end option parsing.');
  return /** @type {string[]} */ (tokens);
}

/** @param {RunCli} run */
export function commandChecker(run) {
  const catalog = jsonCall(run, ['commands', 'list']).data;
  assert.ok(Array.isArray(catalog.operations));
  /** @type {{id:string,command:string[],argument?:{required:boolean},mcp?:unknown}[]} */
  const operations = catalog.operations;
  const ids = new Set(operations.map(operation => operation.id));
  const commands = [...operations.map(operation => ({ parts: operation.command, positional: operation.argument ? 1 : 0,
    required: operation.argument?.required ? 1 : 0, operation: operation.id })),
    { parts: ['schema'], positional: 1, required: 1 }, { parts: ['api', 'call'], positional: 1, required: 1 },
    { parts: ['commands', 'list'], positional: 0, required: 0 }, { parts: ['mcp', 'serve'], positional: 0, required: 0 },
    { parts: [], positional: 0, required: 0 }].sort((a, b) => b.parts.length - a.parts.length);
  /** @type {Map<string,Map<string,boolean>>} */
  const helpCache = new Map();
  /** @param {string[]} parts */
  function flags(parts) {
    const key = parts.join(' ');
    let value = helpCache.get(key);
    if (!value) {
      // Only known command segments reach the subprocess; no example business args are executed.
      const help = run([...parts, '--help']);
      assert.match(help, /^Usage: huaqing/u);
      value = new Map();
      for (const match of help.matchAll(/^\s+(?:-\w,\s+)?(--[a-z][a-z-]*)(?:\s+(<[^>]+>|\[[^\]]+\]))?/gmu)) {
        assert.ok(match[1]);
        value.set(match[1], match[2] !== undefined);
      }
      helpCache.set(key, value);
    }
    return value;
  }
  const globalFlags = flags([]);
  /** @param {string} text */
  return text => {
    const tokens = commandTokens(text);
    const command = commands.find(candidate => candidate.parts.every((part, index) => tokens[index] === part));
    assert.ok(command);
    const allowed = new Map([...globalFlags, ...flags(command.parts)]);
    const positional = [];
    for (let i = command.parts.length; i < tokens.length; i++) {
      const token = tokens[i];
      assert.ok(token !== undefined);
      if (!token.startsWith('-')) { positional.push(token); continue; }
      const equal = token.indexOf('=');
      const name = equal === -1 ? token : token.slice(0, equal);
      assert.ok(allowed.has(name), `Unknown CLI option in Skill: ${name}`);
      if (allowed.get(name)) {
        const value = equal === -1 ? tokens[++i] : token.slice(equal + 1);
        assert.ok(value && (!value.startsWith('-') || value === '-'), `Missing CLI option value: ${name}`);
        if (name === '--tools') {
          for (const id of value.split(',')) assert.ok(operations.some(operation => operation.id === id && operation.mcp), 'Unknown MCP tool operation.');
        }
      } else assert.equal(equal, -1, 'Boolean flags do not accept values in Skill examples.');
    }
    assert.ok(positional.length <= command.positional &&
      (tokens.includes('--help') || positional.length >= command.required), 'Unknown command or invalid positional arguments in Skill.');
    if (command.parts[0] === 'schema' || command.parts.join(' ') === 'api call') {
      assert.ok(positional[0] && ids.has(positional[0]), 'Skill references an unavailable operation.');
      return { operation: positional[0], direct: false };
    }
    return { operation: 'operation' in command ? command.operation : undefined, direct: 'operation' in command };
  };
}

/**
 * @param {readonly {id:string,providers?:readonly string[],mcp?:unknown}[]} catalog
 * @param {readonly {name:string}[]} authentication
 */
export function remoteSkillTools(catalog, authentication) {
  const known = new Map(catalog.filter(item => item.mcp && item.providers?.includes('oa'))
    .map(item => ['huaqing_' + item.id.replaceAll('.', '_'), item.id]));
  for (const { name } of authentication) {
    const action = /^oa_auth_(login|status|refresh|logout)$/u.exec(name)?.[1];
    assert.ok(action, 'Invalid remote OA authentication tool.');
    known.set(name, 'oa.auth.' + action);
  }
  return known;
}

/** @param {string} directory @param {Skill[]} skills @param {ReadonlyMap<string,string>} toolOperations */
export async function checkSkillReferences(directory, skills, toolOperations) {
  assert.ok(Array.isArray(skills) && skills.length > 0);
  const ids = new Set(skills.map(skill => skill.id));
  assert.equal(ids.size, skills.length, 'Duplicate Skill IDs.');
  assert.equal(new Set(skills.map(skill => skill.directory)).size, skills.length, 'Duplicate Skill directories.');
  /** @type {Map<string,string>} */ const owners = new Map();
  for (const skill of skills) {
    assert.equal(Boolean(skill.operations?.length), skill.id.startsWith('oa-'), 'OA Skills must declare the operations they own.');
    if (skill.id.startsWith('oa-workflow-')) {
      assert.ok(skill.dependencies.includes('oa-workflow'), 'OA business Workflow Skills must depend directly on oa-workflow.');
    }
    for (const operation of skill.operations ?? []) {
      assert.ok(!owners.has(operation), 'OA command is assigned to multiple Skills.');
      owners.set(operation, skill.id);
    }
  }
  const names = new Set();
  const documentedTools = new Set();
  let links = 0;
  /** @param {Skill} skill @param {Set<string>} [active] @returns {Set<string>} */
  function closure(skill, active = new Set()) {
    assert.ok(!active.has(skill.id), 'Cyclic Skill dependency.');
    const next = new Set(active).add(skill.id);
    const included = new Set([skill.directory]);
    for (const id of skill.dependencies) {
      const dependency = skills.find(candidate => candidate.id === id);
      assert.ok(dependency, 'Missing Skill dependency.');
      for (const item of closure(dependency, next)) included.add(item);
    }
    return included;
  }
  /** @param {string} path @returns {Promise<string[]>} */
  async function files(path) {
    const stat = await lstat(path);
    assert.ok(!stat.isSymbolicLink(), 'Skill trees must not contain symlinks.');
    if (stat.isFile()) return [path];
    assert.ok(stat.isDirectory(), 'Skill trees must contain regular files or directories.');
    return (await Promise.all((await readdir(path)).map(name => files(join(path, name))))).flat();
  }
  const allFiles = new Set((await Promise.all(skills.map(async skill => {
    assert.match(skill.id, /^[a-z][a-z0-9-]*$/u);
    assert.match(skill.directory, /^[a-z][a-z0-9-]*$/u);
    assert.ok(Array.isArray(skill.dependencies) && new Set(skill.dependencies).size === skill.dependencies.length);
    const root = join(directory, skill.directory);
    const actual = await files(root);
    assert.deepEqual(actual.sort(), [join(root, 'SKILL.md'), ...(skill.references ?? []).map(name => join(root, 'references', name))].sort(),
      `Skill ${skill.id} contains files outside its export manifest.`);
    return actual;
  }))).flat().map(path => resolve(path)));
  for (const skill of skills) {
    const allowed = closure(skill);
    const ownOperations = new Set(skill.operations ?? []);
    const businessWorkflow = skill.id.startsWith('oa-workflow-');
    const skillTools = new Set();
    const linkedSkills = new Set();
    const entryReferences = new Set();
    const entry = resolve(directory, skill.directory, 'SKILL.md');
    const source = await readFile(entry, 'utf8');
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source);
    assert.ok(front?.[1], 'SKILL.md must begin with frontmatter.');
    /** @type {Map<string,string>} */ const metadata = new Map();
    for (const line of front[1].split(/\r?\n/u)) {
      const field = /^(name|description|version|name_zh|description_zh):[ \t]*(.*)$/u.exec(line);
      assert.ok(field && typeof field[1] === 'string' && typeof field[2] === 'string' &&
        (field[2] || ['name_zh', 'description_zh'].includes(field[1])), 'Skill frontmatter must use single-line scalar fields.');
      assert.ok(!metadata.has(field[1]), 'Duplicate Skill frontmatter field.');
      metadata.set(field[1], field[2].trim().replace(/^(['"])(.*)\1$/u, '$2'));
    }
    const name = metadata.get('name');
    assert.ok(name && /^[a-z][a-z0-9-]*$/u.test(name), 'Invalid Skill name.');
    assert.ok(metadata.get('description')?.trim(), 'Skill description is required.');
    if (ownOperations.size) assert.doesNotMatch(metadata.get('description') ?? '', /huaqing|华清/iu, 'OA Skill descriptions use OA terminology.');
    assert.ok(!names.has(name), 'Duplicate Skill frontmatter name.');
    assert.equal(name, skill.directory, 'Skill name must match its directory.');
    names.add(name);
    for (const file of allFiles) {
      if (!file.startsWith(resolve(directory, skill.directory) + sep) || !file.endsWith('.md')) continue;
      const text = await readFile(file, 'utf8');
      for (const [, label, inlineTarget, referenceTarget] of text.matchAll(/\[([^\]\r\n]+)\]\(([^)\r\n]*)\)|^\[[^\]]+\]:[ \t]*(\S+)/gmu)) {
        const raw = inlineTarget ?? referenceTarget;
        const target = /^(\S+)(?:\s+"[^"]*")?$/u.exec(raw?.trim() ?? '')?.[1];
        assert.ok(target, 'Skill links must use a literal path with an optional quoted title.');
        if (/^https?:\/\//u.test(target) || target.startsWith('#')) continue;
        assert.ok(!/^(?:[a-z]+:|\/|\\)/iu.test(target), 'Skill links must be portable relative paths.');
        const destination = resolve(dirname(file), decodeURIComponent(target.split('#')[0] ?? ''));
        const local = relative(resolve(directory), destination);
        const [linkedDirectory = '', ...withinSkill] = local.split(sep);
        assert.ok(allowed.has(linkedDirectory) && allFiles.has(destination), 'Skill link is missing or outside its exported dependency closure.');
        const skillPath = withinSkill.join('/');
        const shownPath = linkedDirectory === skill.directory ? skillPath : `${linkedDirectory}/${skillPath}`;
        assert.ok(label === `\`${shownPath}\`` || (skillPath === 'SKILL.md' && label === `\`${linkedDirectory}\``),
          'Skill file links must show the exact Skill name for SKILL.md or the file path.');
        if (linkedDirectory !== skill.directory) linkedSkills.add(linkedDirectory);
        else if (file === entry && skillPath.startsWith('references/')) entryReferences.add(skillPath);
        links++;
      }
      const fences = text.match(/^```/gmu);
      assert.equal((fences?.length ?? 0) % 2, 0, 'Unclosed Skill code fence.');
      assert.doesNotMatch(text, /(?:^`?huaqing\s+|`huaqing\s+)/mu, 'Production OA Skills use remote MCP tools.');
      for (const match of text.matchAll(/\b(?:mcp__\w+__)?(huaqing_[a-z0-9_]+|oa_auth_[a-z0-9_]+)\b/gu)) {
        const name = match[1];
        assert.ok(name);
        skillTools.add(name);
      }
    }
    assert.deepEqual([...entryReferences].sort(), (skill.references ?? []).map(file => `references/${file}`).sort(),
      `Skill ${skill.id} must link each declared reference from its SKILL.md.`);
    const documented = new Set();
    for (const name of skillTools) {
      const operation = toolOperations.get(name);
      assert.ok(operation, `Unknown remote tool in Skill: ${name}`);
      documentedTools.add(name);
      if (ownOperations.has(operation)) documented.add(operation);
      else if (ownOperations.size && /^oa\./u.test(operation)) {
        const owner = owners.get(operation);
        const dependency = skills.find(candidate => candidate.id === owner);
        assert.ok(dependency && allowed.has(dependency.directory),
          `Skill ${skill.id} references a remote operation outside its ownership or dependencies: ${operation}`);
      }
    }
    assert.deepEqual([...documented].sort(), [...ownOperations].sort(), `Skill ${skill.id} must show a remote tool for each owned operation.`);
    if (businessWorkflow || skill.id === 'oa-workflow') {
      assert.ok(skill.dependencies.every(id => id === 'shared' || id.startsWith('oa-')), 'OA Workflow dependencies must be shared or OA Skills.');
      assert.deepEqual([...linkedSkills].sort(), skill.dependencies.map(id => skills.find(item => item.id === id)?.directory).sort(),
        'Workflow links must match its declared direct dependencies.');
    }
  }
  assert.ok(documentedTools.size > 0, 'Skills must reference implemented remote MCP tools.');
  return { skills: skills.length, tools: documentedTools.size, links };
}

/** @param {string} entry @param {string|undefined} expectedVersion */
async function installedSmoke(entry, expectedVersion) {
  assert.ok(isAbsolute(entry), 'An absolute installed CLI entry is required.');
  const packageRoot = dirname(dirname(entry));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'huaqing-installed-skills-')));
  try {
    const run = createCliRunner(entry, home);
    const manifest = JSON.parse(await readFile(join(packageRoot, 'skills', 'manifest.json'), 'utf8'));
    assert.equal(manifest.schemaVersion, 1);
    const listed = jsonCall(run, ['skills', 'list']).data;
    if (expectedVersion !== undefined) assert.equal(listed.version, expectedVersion);
    /** @type {Skill[]} */ const packagedSkills = manifest.skills;
    assert.deepEqual(listed.skills.map(/** @param {Skill & {name:string,description:string}} skill */ ({ name, description, ...skill }) => skill),
      packagedSkills.map(({ references, ...skill }) => skill));
    const domains = ['oa-auth', 'oa-person', 'oa-file', 'oa-invoice', 'oa-workflow'];
    const workflows = ['oa-workflow-travel-expense-reimbursement', 'oa-workflow-commuting-expense-reimbursement'];
    for (const required of ['shared', ...domains, ...workflows]) {
      assert.ok(packagedSkills.some(skill => skill.id === required), 'Missing required packaged Skill.');
    }
    const catalog = JSON.parse(await readFile(join(packageRoot, 'docs/generated/command-catalog.json'), 'utf8')).operations;
    const { authTools } = await import(pathToFileURL(join(packageRoot, 'dist/service/auth-tools.js')).href);
    const toolOperations = remoteSkillTools(catalog, authTools);
    const checked = await checkSkillReferences(join(packageRoot, 'skills'), manifest.skills, toolOperations);
    const exportTargets = [
      ...['oa-auth', 'oa-invoice', 'oa-workflow', ...workflows].map(id => ({ selection: id, roots: [id] })),
      { selection: 'oa-auth-token', roots: ['oa-auth'] }, { selection: 'workflow-expense', roots: ['oa-workflow-commuting-expense-reimbursement'] },
      { selection: 'oa-approval', roots: ['oa-workflow'] },
      { selection: 'oa', roots: domains },
    ];
    for (const { selection, roots } of exportTargets) {
      const target = join(home, `${selection} export with spaces`);
      /** @type {string[]} */ const expected = [];
      const active = new Set();
      /** @param {string} id */
      function visit(id) {
        if (expected.includes(id)) return;
        const skill = packagedSkills.find(candidate => candidate.id === id);
        assert.ok(skill && !active.has(id), 'Invalid installed Skill dependency graph.');
        active.add(id);
        for (const dependency of skill.dependencies) visit(dependency);
        active.delete(id); expected.push(id);
      }
      for (const id of roots) visit(id);
      const selected = packagedSkills.filter(skill => expected.includes(skill.id));
      const directories = selected.map(skill => skill.directory).sort();
      const exported = jsonCall(run, ['skills', 'export', selection, '--target-dir', target]).data;
      assert.equal(exported.version, listed.version);
      assert.equal(exported.skill, selection);
      assert.equal(exported.targetDir, target);
      assert.deepEqual(exported.skills, expected);
      const expectedFiles = selected.flatMap(skill => [`${skill.directory}/SKILL.md`,
        ...(skill.references ?? []).map(file => `${skill.directory}/references/${file}`)]);
      assert.deepEqual(exported.files.map(/** @param {{path:string}} file */ file => file.path).sort(), expectedFiles.sort());
      assert.deepEqual((await readdir(target)).sort(), directories, 'Export contains exactly the selected dependency closure.');
      const seen = new Set();
      for (const file of exported.files) {
        assert.ok(typeof file.path === 'string' && !isAbsolute(file.path) && !file.path.split('/').includes('..'));
        assert.ok(directories.includes(file.path.split('/')[0]), 'Exported file is outside the selected dependency closure.');
        assert.ok(!seen.has(file.path)); seen.add(file.path);
        const actual = await readFile(join(target, file.path));
        assert.equal(actual.byteLength, file.bytes);
        assert.equal(createHash('sha256').update(actual).digest('hex'), file.sha256);
        assert.deepEqual(actual, await readFile(join(packageRoot, 'skills', file.path)));
      }
      if (roots.includes(selection)) await checkSkillReferences(target, selected, toolOperations);
      const refused = jsonCall(run, ['skills', 'export', selection, '--target-dir', target], 2);
      assert.equal(refused.ok, false);
      for (const file of exported.files) assert.equal(createHash('sha256').update(await readFile(join(target, file.path))).digest('hex'), file.sha256);
    }
    return { version: listed.version, platform: process.platform, arch: process.arch, node: process.version, references: checked,
      checks: ['installed Skills list is offline and matches the bundled manifest',
        'installed Skill frontmatter, remote MCP tool references and relative links are valid',
        'installed OA Workflow foundation and expense exports include the required dependency files, and older selectors use canonical directories',
        'exported files match source bytes and reported SHA-256 hashes',
        'exported Skill links and remote tool references remain valid outside the package',
        'repeated export refuses overwrite and preserves every exported hash'], result: 'passed' };
  } finally { await rm(home, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2] && process.argv.length <= 4, 'Usage: skills-installed-smoke.mjs ABSOLUTE_CLI_ENTRY [VERSION]');
  console.log(JSON.stringify(await installedSmoke(process.argv[2], process.argv[3]), null, 2));
}
