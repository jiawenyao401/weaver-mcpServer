import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const todo = ['oa', 'workflow', '+todo'];
const detail = ['oa', 'workflow', '+detail'];

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-cli-workflow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  function run(args: readonly string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        timeout: 15_000,
        killSignal: 'SIGKILL',
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
          HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: join(home, 'state'),
          HUAQING_CREDENTIAL_STORE: 'encrypted-file',
        },
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') { reject(error); return; }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin);
    });
  }
  return { home, run };
}

function envelope(result: { code: number; stdout: string; stderr: string }, expectedCode = 0) {
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(result.code, expectedCode, body.error?.code);
  assert.equal(body.ok, expectedCode === 0);
  assert.equal(body.schemaVersion, 1);
  return body;
}

test('workflow shortcuts and closed schemas are discoverable offline', async (t) => {
  const { run } = await fixture(t);
  const operations = envelope(await run(['commands', 'list'])).data.operations
    .filter((op: { id: string }) => ['oa.workflow.todo', 'oa.workflow.detail'].includes(op.id));
  assert.deepEqual(operations.map((op: { id: string; command: string[]; effects: string[] }) => [op.id, op.command, op.effects]), [
    ['oa.workflow.todo', todo, ['read']],
    ['oa.workflow.detail', detail, ['read']],
  ]);
  const listSchema = envelope(await run(['schema', 'oa.workflow.todo'])).data;
  assert.equal(listSchema.inputSchema.additionalProperties, false);
  assert.equal(listSchema.inputSchema.properties.pageSize.default, 20);
  assert.equal(listSchema.inputSchema.properties.all.type, 'boolean');
  assert.equal(listSchema.outputSchema.properties.pagination.additionalProperties, false);
  const detailSchema = envelope(await run(['schema', 'oa.workflow.detail'])).data;
  assert.deepEqual(detailSchema.inputSchema.required, ['requestId']);
  assert.equal(detailSchema.outputSchema.additionalProperties, false);

  const todoHelp = envelope(await run([...todo, '--help'])).data.help;
  for (const flag of ['page', 'page-size', 'max-pages', 'max-items', 'cursor']) assert.match(todoHelp, new RegExp(`--${flag} <value>`));
  assert.match(todoHelp, /--all\s+Read successive pages/);
  assert.match(envelope(await run([...detail, '--help'])).data.help, /--request-id <value>/);
});

test('workflow inputs enforce pagination limits, conflicts and configured actor isolation before provider access', async (t) => {
  const { run } = await fixture(t);
  const marker = 'workflow-input-must-not-be-echoed';
  const todoApi = ['api', 'call', 'oa.workflow.todo', '--input', '-'];
  const detailApi = ['api', 'call', 'oa.workflow.detail', '--input', '-'];
  for (const [args, code, stdin] of [
    [[...todo, '--page', '1e2'], 'INVALID_INPUT'],
    [[...todo, '--page-size', '101'], 'INVALID_INPUT'],
    [[...todo, '--page-size', '20', '--json', '{"pageSize":20}'], 'INPUT_CONFLICT'],
    [[...todo, '--all', '--input', '-'], 'INPUT_CONFLICT', '{"all":false}'],
    [[...todo, '--cursor', marker, '--page', '1'], 'INVALID_INPUT'],
    [todoApi, 'INVALID_INPUT', JSON.stringify({ cursor: marker, pageSize: 20 })],
    [[...todo, '--max-pages', '2'], 'INVALID_INPUT'],
    [todoApi, 'INVALID_INPUT', '{"all":false,"maxItems":20}'],
    [todoApi, 'INVALID_INPUT', '{"pageSize":"20"}'],
    [todoApi, 'INVALID_INPUT', JSON.stringify({ operatorId: marker })],
    [detail, 'INVALID_INPUT'],
    [[...detail, '--request-id', '01'], 'INVALID_INPUT'],
    [[...detail, '--request-id', '1', '--userid', marker], 'INVALID_ARGUMENT'],
    [detailApi, 'INVALID_INPUT', '{"requestId":123}'],
    [detailApi, 'INVALID_INPUT', JSON.stringify({ requestId: '1', appSecret: marker })],
  ] as const) {
    const result = await run(args, stdin);
    assert.equal(envelope(result, 2).error.code, code);
    assert.equal((result.stdout + result.stderr).includes(marker), false);
  }
});

test('workflow flags and API JSON reach the same handler guard, with file output allowed for reads', async (t) => {
  const { run, home } = await fixture(t);
  const output = join(home, 'result.json');
  const requestId = '9'.repeat(128);
  for (const [id, args, stdin] of [
    ['oa.workflow.todo', [...todo, '--page', '2', '--page-size', '20', '--all', '--max-pages', '2', '--max-items', '40']],
    ['oa.workflow.todo', ['api', 'call', 'oa.workflow.todo', '--input', '-'], '{"page":2,"pageSize":20,"all":true,"maxPages":2,"maxItems":40}'],
    ['oa.workflow.detail', [...detail, '--request-id', requestId]],
    ['oa.workflow.detail', ['api', 'call', 'oa.workflow.detail', '--input', '-'], JSON.stringify({ requestId })],
  ] as const) {
    const body = envelope(await run([...args, '--output', output], stdin), 2);
    assert.equal(body.operation, id);
    assert.equal(body.error.code, 'CONFIG_NOT_FOUND');
  }
  await assert.rejects(access(output), { code: 'ENOENT' });
});
