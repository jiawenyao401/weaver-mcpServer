import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function run(args: string[], options: { stdin?: string; home?: string; leaveStdinOpen?: boolean } = {}) {
  const ownHome = options.home === undefined;
  const home = options.home ?? await mkdtemp(join(tmpdir(), 'huaqing-cli-test-'));
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], {
      shell: false, stdio: 'pipe',
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
      },
    });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => undefined);
    if (!options.leaveStdinOpen) child.stdin.end(options.stdin);
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject); child.once('close', resolve);
    });
    clearTimeout(timeout);
    return { code, stdout, stderr };
  } finally { if (ownHome) await rm(home, { recursive: true, force: true }); }
}

test('offline discovery runs without accounts and only lists implemented operations', async () => {
  const output = await run(['commands', 'list', '--format', 'json', '--non-interactive']);
  assert.equal(output.code, 0); assert.equal(output.stderr, '');
  const body = JSON.parse(output.stdout);
  assert.equal(body.schemaVersion, 1); assert.equal(body.ok, true);
  for (const id of ['oa.expense.complete', 'oa.expense.invoice.verify', 'oa.workflow.submit']) {
    assert.equal(body.data.operations.some((op: { id: string }) => op.id === id), true, id);
  }
  for (const id of ['fund.list', 'agentos.me', 'knowledge.search', 'qcc.company.detail']) {
    assert.equal(body.data.operations.some((op: { id: string }) => op.id === id), false, id);
  }
  assert.equal(body.data.operations.every((op: { availability: string }) => op.availability === 'implemented'), true);
  assert.equal(output.stdout.trim().split('\n').length, 1);
});

test('schema discovery is independent of missing or malformed configuration', async () => {
  const output = await run(['--config', '/does/not/exist', 'schema', 'profile.show', '--format=json']);
  assert.equal(output.code, 0);
  const body = JSON.parse(output.stdout);
  assert.equal(body.data.inputSchema.additionalProperties, false);
  assert.equal(body.data.id, 'profile.show');
});

test('unimplemented business operations return typed failures and are never simulated', async () => {
  const output = await run(['api', 'call', 'fund.list', '--format', 'json']);
  assert.equal(output.code, 6); assert.equal(output.stderr, '');
  assert.equal(JSON.parse(output.stdout).error.code, 'CAPABILITY_UNAVAILABLE');
});

test('unknown operation identifiers are not echoed in failure metadata', async () => {
  const marker = 'accidentally-passed-secret';
  const output = await run(['api', 'call', marker, '--format', 'json']);
  assert.equal(output.code, 6);
  assert.equal(JSON.parse(output.stdout).operation, 'api.call');
  assert.equal((output.stdout + output.stderr).includes(marker), false);
});

test('parser errors are single JSON envelopes and never echo supplied secrets', async () => {
  const marker = 'secret-marker-that-must-not-appear';
  const output = await run(['info', '--unexpected', marker, '--format', 'json']);
  assert.equal(output.code, 2); assert.equal(output.stderr, '');
  assert.equal(JSON.parse(output.stdout).error.code, 'INVALID_ARGUMENT');
  assert.equal((output.stdout + output.stderr).includes(marker), false);
});

test('help and version obey JSON mode, including errors before handlers run', async () => {
  for (const flag of ['--help', '--version']) {
    const output = await run(['--format', 'json', flag]);
    assert.equal(output.code, 0); assert.equal(output.stderr, '');
    assert.equal(JSON.parse(output.stdout).ok, true);
  }
  const output = await run(['profile', 'use', '--format', 'json']);
  assert.equal(output.code, 2);
  assert.equal(JSON.parse(output.stdout).ok, false);
});

test('doctor reports local absence without touching a remote service', async () => {
  const output = await run(['doctor', '--format', 'json']);
  assert.equal(output.code, 0);
  assert.equal(JSON.parse(output.stdout).data.configuration, 'missing');
  assert.equal(JSON.parse(output.stdout).data.remoteVerified, false);
});

test('stdin accepts BOM and preserves string input; schema rejects unknown keys', async () => {
  const output = await run(['api', 'call', 'system.info', '--input', '-', '--format', 'json'], { stdin: '\uFEFF{}' });
  assert.equal(output.code, 0);
  const rejected = await run(['api', 'call', 'system.info', '--input', '-', '--format', 'json'], { stdin: '{"userid":"9007199254740993123"}' });
  assert.equal(rejected.code, 2); assert.equal(JSON.parse(rejected.stdout).error.code, 'INVALID_INPUT');
});

test('JSON syntax, trailing records and input source conflicts have stable errors', async () => {
  for (const stdin of ['{}{}', '[1]', 'null', '{"password":"hidden"']) {
    const output = await run(['info', '--input', '-', '--format', 'json'], { stdin });
    assert.equal(output.code, 2); assert.equal(JSON.parse(output.stdout).error.code, 'INVALID_JSON');
    assert.equal(output.stdout.includes('hidden'), false);
  }
  const conflict = await run(['info', '--input', '-', '--json', '{}', '--format', 'json']);
  assert.equal(JSON.parse(conflict.stdout).error.code, 'INPUT_CONFLICT');
});

test('stdin deadline terminates non-interactive input without waiting for a prompt', async () => {
  const output = await run(['info', '--input', '-', '--timeout', '20', '--format', 'json', '--non-interactive'], { leaveStdinOpen: true });
  assert.equal(output.code, 5); assert.equal(JSON.parse(output.stdout).error.code, 'TIMEOUT');
});

test('regular-file input supports spaces and FIFO input cannot defeat the deadline', { skip: process.platform === 'win32' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-input-test-'));
  try {
    const file = join(home, '输入 file.json');
    await writeFile(file, '\uFEFF{}');
    const regular = await run(['info', '--input', file, '--format', 'json'], { home });
    assert.equal(regular.code, 0);
    const fifo = join(home, 'fifo');
    execFileSync('mkfifo', [fifo]);
    const output = await run(['info', '--input', fifo, '--timeout', '1000', '--format', 'json'], { home });
    assert.equal(output.code, 2); assert.equal(JSON.parse(output.stdout).error.code, 'INPUT_NOT_FILE');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('file output handles spaces and unicode and refuses to overwrite', async () => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-output-test-'));
  try {
    const file = join(home, '结果 with spaces.json');
    const output = await run(['info', '--format', 'json', '--output', file], { home });
    assert.equal(output.code, 0);
    assert.equal(JSON.parse(output.stdout).data.path, file);
    const saved = await readFile(file, 'utf8');
    assert.equal(JSON.parse(saved).node, process.version);
    const retry = await run(['info', '--format', 'json', '--output', file], { home });
    assert.equal(retry.code, 2); assert.equal(JSON.parse(retry.stdout).error.code, 'OUTPUT_EXISTS');
    assert.equal(await readFile(file, 'utf8'), saved);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('profile uses explicit config, respects selection and never resolves credential refs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-profile-test-'));
  const path = join(home, 'explicit config.json');
  try {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultProfile: 'first', profiles: {
      first: { connections: { oa: 'test' } }, second: { connections: { oa: 'test' } },
    }, connections: { test: { provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/openapi', tenantKey: 'tenant', corpId: 'corp', appKeyRef: 'env:NOT_SET_KEY', appSecretRef: 'env:NOT_SET_SECRET', operatorId: '9007199254740993123' } } }), { mode: 0o600 });
    const shown = await run(['--config', path, 'profile', 'show', '--profile', 'second', '--format', 'json'], { home });
    assert.equal(shown.code, 0); assert.equal(JSON.parse(shown.stdout).data.name, 'second');
    assert.equal(JSON.parse(shown.stdout).data.connections.oa.config.operatorId, '9007199254740993123');
    const switched = await run(['--config', path, 'profile', 'use', 'second', '--format', 'json'], { home });
    assert.equal(switched.code, 0); assert.equal(JSON.parse(await readFile(path, 'utf8')).defaultProfile, 'second');
    const duplicate = await run(['--config', path, 'profile', 'show', 'first', '--json', '{"name":"second"}', '--format', 'json'], { home });
    assert.equal(duplicate.code, 2); assert.equal(JSON.parse(duplicate.stdout).error.code, 'INPUT_CONFLICT');
    const ambiguous = await run(['--config', path, 'profile', 'show', 'first', '--profile', 'second', '--format', 'json'], { home });
    assert.equal(ambiguous.code, 2); assert.equal(JSON.parse(ambiguous.stdout).error.code, 'PROFILE_CONFLICT');
    const disallowed = await run(['--config', path, 'profile', 'use', 'first', '--output', path, '--format', 'json'], { home });
    assert.equal(disallowed.code, 2); assert.equal(JSON.parse(disallowed.stdout).error.code, 'OUTPUT_NOT_SUPPORTED');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).defaultProfile, 'second');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('a committed profile change with failed durability confirmation is reported as uncertain', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-config-commit-test-'));
  const path = join(home, 'config.json');
  try {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, defaultProfile: 'first', profiles: {
      first: { connections: {} }, second: { connections: {} },
    }, connections: {} }), { mode: 0o600 });
    // Write+search permits the atomic replacement; directory open for fsync fails without read access.
    await chmod(home, 0o300);
    const output = await run(['--config', path, 'profile', 'use', 'second', '--format', 'json'], { home });
    assert.equal(output.code, 11);
    assert.equal(JSON.parse(output.stdout).error.code, 'CONFIG_COMMIT_UNCERTAIN');
    assert.equal(JSON.parse(output.stdout).error.retryable, false);
    assert.equal(JSON.parse(output.stdout).meta.status, 'uncertain');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).defaultProfile, 'second');
  } finally { await chmod(home, 0o700); await rm(home, { recursive: true, force: true }); }
});

test('provider-filtered offline catalogs keep shared commands and the selected provider only', async () => {
  for (const provider of ['oa']) {
    const output = await run(['--config','/does/not/exist','commands','list','--provider',provider,'--format=json']);
    assert.equal(output.code,0); assert.equal(output.stderr,'');
    const catalog = JSON.parse(output.stdout).data.operations as { id:string;providers?:string[];aliases?:string[] }[];
    assert.ok(catalog.some(op=>op.id==='system.info'));
    assert.ok(catalog.some(op=>op.providers?.includes(provider)));
    assert.ok(catalog.every(op=>op.providers===undefined||op.providers.includes(provider)));
    if(provider==='oa') assert.deepEqual(catalog.find(op=>op.id==='oa.expense.draft')?.aliases,['+draft']);
  }
  const invalid=await run(['commands','list','--provider','unimplemented-provider','--format=json']);
  assert.equal(invalid.code,2); assert.equal(invalid.stderr,'');
  const conflict=await run(['commands','list','--provider','oa','--json','{"provider":"qcc"}','--format=json']);
  assert.equal(conflict.code,2); assert.equal(JSON.parse(conflict.stdout).error.code,'INPUT_CONFLICT');
});
test('planned draft alias retain the canonical operation and input validation', async () => {
  for (const [args,id] of [[['oa','expense','+draft'],'oa.expense.draft']] as const) {
    const output=await run([...args,'--json','{}','--format=json']);
    assert.equal(output.code,2); assert.equal(output.stderr,'');
    const envelope=JSON.parse(output.stdout); assert.equal(envelope.operation,id); assert.equal(envelope.error.code,'INVALID_INPUT');
  }
});
