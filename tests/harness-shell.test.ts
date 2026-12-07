import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../examples/shell-process.sh', import.meta.url));
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const onlyPosix = { skip: process.platform === 'win32' };
const privateMarker = 'SHELL_INPUT_PRIVATE_CANARY';
const operatorId = '9007199254740993123';
interface Result { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing shell 调用 '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HUAQING_NODE: process.execPath,
    HUAQING_CONFIG_HOME: join(directory, 'config home'), HUAQING_STATE_HOME: join(directory, 'state home'),
  };
  function run(args: string[], input = '{}', overrides: NodeJS.ProcessEnv = {}): Promise<Result> {
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', [script, ...args], { cwd: directory, env: { ...env, ...overrides }, shell: false, stdio: 'pipe' });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.stdin.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error); });
      const guard = setTimeout(() => child.kill('SIGKILL'), 15_000);
      child.once('error', error => { clearTimeout(guard); reject(error); });
      child.once('close', (code, signal) => { clearTimeout(guard); resolve({ code, signal, stdout, stderr }); });
      child.stdin.end(input);
    });
  }
  return { directory, run };
}

function envelope(result: Result, code = 0) {
  assert.equal(result.code, code);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.equal(result.stdout.includes(privateMarker), false);
  const body = JSON.parse(result.stdout);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, code === 0);
  return body;
}

test('shell resolves its installed CLI entry from another cwd and forwards stdin as JSON', onlyPosix, async (t) => {
  const { run } = await setup(t);
  const body = envelope(await run(['system.info'], '\uFEFF{}'));
  assert.equal(body.operation, 'system.info');
  assert.equal(body.data.node, process.version);
  assert.equal(body.meta.status, 'complete');
});

test('shell quotes executable, CLI and config paths while retaining the exact stdin object and profile', onlyPosix, async (t) => {
  const { directory, run } = await setup(t);
  const node = join(directory, 'node executable 空格');
  const entry = join(directory, 'cli entry 空格.js');
  const config = join(directory, 'config $cash & [test] 配置.json');
  await symlink(process.execPath, node);
  await symlink(cli, entry);
  await writeFile(config, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'first',
    profiles: { first: { connections: {} }, second: { connections: { oa: 'fixture-oa' } } },
    connections: { 'fixture-oa': {
      provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
      tenantKey: 'fixture-tenant', corpId: 'fixture-corp', appKeyRef: 'env:SHELL_KEY', appSecretRef: 'env:SHELL_SECRET', operatorId,
    } },
  }), { mode: 0o600 });
  const body = envelope(await run(['profile.show', config, 'second'], '{"name":"second"}', {
    HUAQING_NODE: node, HUAQING_CLI_ENTRY: entry,
  }));
  assert.equal(body.operation, 'profile.show');
  assert.equal(body.data.name, 'second');
  assert.equal(body.data.connections.oa.config.operatorId, operatorId);
});

test('shell transparently returns input and unavailable-operation exit codes from the real CLI', onlyPosix, async (t) => {
  const { run } = await setup(t);
  const invalidJson = envelope(await run(['system.info'], '{'), 2);
  assert.equal(invalidJson.error.code, 'INVALID_JSON');
  const invalidInput = envelope(await run(['system.info'], JSON.stringify({ privateMarker })), 2);
  assert.equal(invalidInput.error.code, 'INVALID_INPUT');
  const absent = envelope(await run(['fund.list']), 6);
  assert.equal(absent.operation, 'api.call');
  assert.equal(absent.error.code, 'CAPABILITY_UNAVAILABLE');
});

test('shell positional parameters cannot replace JSON stdin or output-format constraints', onlyPosix, async (t) => {
  const { run } = await setup(t);
  const body = envelope(await run(['system.info', '--format=text', '--input=/unused']));
  assert.equal(body.operation, 'system.info');
  for (const args of [[], ['--help'], ['system.info', 'config', 'profile', '--format=text']]) {
    const result = await run(args, privateMarker);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.includes(privateMarker), false);
    assert.match(result.stderr, /^Usage: shell-process\.sh /);
  }
  const relative = await run(['system.info'], '{}', { HUAQING_CLI_ENTRY: './dist/cli.js' });
  assert.equal(relative.code, 2);
  assert.equal(relative.stdout, '');
});
