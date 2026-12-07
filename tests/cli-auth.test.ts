import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const jsonMode = ['--format', 'json', '--non-interactive'];

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-cli-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function run(directory: string, args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, ...jsonMode], {
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        HOME: directory, USERPROFILE: directory,
        HUAQING_CONFIG_HOME: directory, HUAQING_STATE_HOME: join(directory, 'state'),
      },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') { reject(error); return; }
      resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdin);
  });
}

function envelope(result: Awaited<ReturnType<typeof run>>) {
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, result.code === 0);
  return body;
}

test('auth operations and their closed schema are discoverable without configuration', async (t) => {
  const directory = await home(t);
  const listed = envelope(await run(directory, ['commands', 'list']));
  const auth = listed.data.operations.filter((op: { id: string }) => op.id.startsWith('auth.'));
  assert.deepEqual(auth.map((op: { id: string }) => op.id), ['auth.login', 'auth.status', 'auth.logout']);
  assert.deepEqual(auth.map((op: { effects: string[] }) => op.effects), [['auth-session-write'], ['read'], ['auth-session-write']]);
  const schema = envelope(await run(directory, ['schema', 'auth.login']));
  assert.deepEqual(schema.data.inputSchema, { type: 'object', additionalProperties: false, properties: { provider: { const: 'oa' } } });
  assert.equal(schema.data.outputSchema.properties.provider.const, 'oa');
  assert.equal(schema.data.outputSchema.additionalProperties, false);
  assert.deepEqual(schema.data.outputSchema.required, [
    'provider', 'profile', 'connection', 'status', 'accessExpiresAt', 'operatorId', 'remoteVerified', 'cleanupPending',
  ]);
  const help = envelope(await run(directory, ['auth', 'login', '--help']));
  assert.match(help.data.help, /--provider <value>/);
});

test('auth status defaults to OA and its API and command entries work without resolving credentials', async (t) => {
  const directory = await home(t);
  await writeFile(join(directory, 'config.json'), JSON.stringify({
    schemaVersion: 1,
    defaultProfile: 'test',
    profiles: { test: { connections: { oa: 'test-oa' } } },
    connections: {
      'test-oa': {
        provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
        tenantKey: 'fixture-tenant', corpId: 'fixture-corp',
        appKeyRef: 'env:FIXTURE_ABSENT_APP_KEY', appSecretRef: 'env:FIXTURE_ABSENT_APP_SECRET',
        operatorId: '9007199254740993123',
      },
    },
  }), { mode: 0o600 });

  const direct = envelope(await run(directory, ['auth', 'status']));
  const generic = envelope(await run(directory, ['api', 'call', 'auth.status', '--input', '-'], '{"provider":"oa"}'));
  assert.equal(direct.operation, 'auth.status');
  assert.equal(generic.operation, direct.operation);
  assert.deepEqual(direct.data, {
    provider: 'oa', profile: 'test', connection: 'test-oa', status: 'logged-out',
    accessExpiresAt: null, operatorId: '9007199254740993123', remoteVerified: false, cleanupPending: false,
  });
  assert.deepEqual(generic.data, direct.data);
});

test('auth rejects provider conflicts, unsupported providers and secret-bearing inputs', async (t) => {
  const directory = await home(t);
  const marker = 'secret-marker-that-must-not-appear';
  for (const [args, code, stdin] of [
    [['auth', 'status', '--provider', 'oa', '--json', '{"provider":"oa"}'], 'INPUT_CONFLICT'],
    [['auth', 'status', '--provider', 'oa', '--input', '-'], 'INPUT_CONFLICT', '{"provider":"oa"}'],
    [['auth', 'status', '--provider', marker], 'INVALID_INPUT'],
    [['api', 'call', 'auth.login', '--json', JSON.stringify({ appSecret: marker })], 'INVALID_INPUT'],
    [['auth', 'login', '--app-secret', marker], 'INVALID_ARGUMENT'],
  ] as const) {
    const result = await run(directory, [...args], stdin);
    assert.equal(result.code, 2);
    assert.equal(envelope(result).error.code, code);
    assert.equal((result.stdout + result.stderr).includes(marker), false);
  }
});

test('auth mutations reject output files and valid inputs report missing configuration', async (t) => {
  const directory = await home(t);
  const output = join(directory, 'unexpected.json');
  for (const args of [['auth', 'login'], ['api', 'call', 'auth.logout']]) {
    const result = await run(directory, [...args, '--output', output]);
    assert.equal(result.code, 2);
    assert.equal(envelope(result).error.code, 'OUTPUT_NOT_SUPPORTED');
  }
  await assert.rejects(access(output), { code: 'ENOENT' });
  const missing = await run(directory, ['auth', 'login', '--provider', 'oa']);
  assert.equal(missing.code, 2);
  assert.equal(envelope(missing).error.code, 'CONFIG_NOT_FOUND');
});
