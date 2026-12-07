import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const person = ['oa', 'person', 'resolve'];
const verify = ['oa', 'identity', 'verify'];
const operatorId = '9007199254740993123';

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-cli-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function run(directory: string, args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        HOME: directory, USERPROFILE: directory,
        HUAQING_CONFIG_HOME: directory, HUAQING_STATE_HOME: join(directory, 'state'),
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

function envelope(result: Awaited<ReturnType<typeof run>>) {
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, result.code === 0);
  return body;
}

async function configure(directory: string, operator?: string): Promise<void> {
  await writeFile(join(directory, 'config.json'), JSON.stringify({
    schemaVersion: 1,
    defaultProfile: 'test',
    profiles: { test: { connections: { oa: 'test-oa' } } },
    connections: {
      'test-oa': {
        provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
        tenantKey: 'fixture-tenant', corpId: 'fixture-corp',
        appKeyRef: 'env:FIXTURE_ABSENT_APP_KEY', appSecretRef: 'env:FIXTURE_ABSENT_APP_SECRET',
        ...(operator === undefined ? {} : { operatorId: operator }),
      },
    },
  }), { mode: 0o600 });
}

test('OA person and identity operations describe selectors and local effects offline', async (t) => {
  const directory = await home(t);
  const list = envelope(await run(directory, ['commands', 'list']));
  const oa = list.data.operations.filter((op: { id: string }) => op.id === 'oa.person.resolve' || op.id.startsWith('oa.identity.'));
  assert.deepEqual(oa.map((op: { id: string; effects: string[] }) => [op.id, op.effects]), [
    ['oa.person.resolve', ['read']],
    ['oa.identity.show', ['read']],
    ['oa.identity.verify', ['read', 'local-state-write']],
  ]);
  const personSchema = envelope(await run(directory, ['schema', 'oa.person.resolve'])).data;
  assert.equal(personSchema.inputSchema.minProperties, 1);
  assert.equal(personSchema.inputSchema.maxProperties, 1);
  assert.equal(personSchema.inputSchema.additionalProperties, false);
  assert.deepEqual(personSchema.outputSchema.required, ['operatorId', 'name']);
  assert.equal(personSchema.outputSchema.additionalProperties, false);
  const verifySchema = envelope(await run(directory, ['schema', 'oa.identity.verify'])).data;
  assert.deepEqual(verifySchema.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.equal(verifySchema.outputSchema.additionalProperties, false);
  assert.equal(verifySchema.outputSchema.properties.permissionsVerified.const, false);
  const help = envelope(await run(directory, [...person, '--help']));
  assert.match(help.data.help, /--id <value>/);
  assert.match(help.data.help, /--name <value>/);
});

test('OA operations reject ambiguous selectors and override fields before accessing configuration', async (t) => {
  const directory = await home(t);
  const marker = 'identity-input-marker-that-must-not-appear';
  const resolveApi = ['api', 'call', 'oa.person.resolve', '--input', '-'];
  for (const [args, code, stdin] of [
    [person, 'INVALID_INPUT'],
    [[...person, '--id', '1', '--name', marker], 'INVALID_INPUT'],
    [[...person, '--name', marker, '--json', JSON.stringify({ name: marker })], 'INPUT_CONFLICT'],
    [resolveApi, 'INVALID_INPUT', '{"id":"01"}'],
    [resolveApi, 'INVALID_INPUT', JSON.stringify({ id: '1'.repeat(129) })],
    [resolveApi, 'INVALID_INPUT', '{"name":"   "}'],
    [resolveApi, 'INVALID_INPUT', JSON.stringify({ name: '名'.repeat(257) })],
    [resolveApi, 'INVALID_INPUT', JSON.stringify({ id: '1', appSecret: marker })],
    [['api', 'call', 'oa.identity.show', '--json', JSON.stringify({ operatorId: marker })], 'INVALID_INPUT'],
    [[...verify, '--id', marker], 'INVALID_ARGUMENT'],
    [[...verify, '--json', JSON.stringify({ operatorId: marker })], 'INVALID_INPUT'],
  ] as const) {
    const result = await run(directory, [...args], stdin);
    assert.equal(result.code, 2);
    assert.equal(envelope(result).error.code, code);
    assert.equal((result.stdout + result.stderr).includes(marker), false);
  }
});

test('valid OA selectors reach the same configuration guard through the command and API', async (t) => {
  const directory = await home(t);
  const id = '9'.repeat(128);
  for (const args of [
    [...person, '--id', id],
    [...person, '--name', '测试人员'],
    ['api', 'call', 'oa.person.resolve', '--json', JSON.stringify({ id })],
    ['oa', 'identity', 'show'],
    verify,
  ]) {
    const result = await run(directory, [...args]);
    assert.equal(result.code, 2);
    assert.equal(envelope(result).error.code, 'CONFIG_NOT_FOUND');
  }
});

test('identity show is local and verify needs a configured operator and cannot write an output file', async (t) => {
  const directory = await home(t);
  await configure(directory);
  const direct = envelope(await run(directory, ['oa', 'identity', 'show']));
  const api = envelope(await run(directory, ['api', 'call', 'oa.identity.show', '--input', '-'], '{}'));
  assert.equal(direct.operation, 'oa.identity.show');
  assert.equal(api.operation, direct.operation);
  assert.deepEqual(direct.data, {
    provider: 'oa', profile: 'test', connection: 'test-oa', operatorId: null,
    verificationStatus: 'not-configured', verifiedAt: null, expiresAt: null, source: null, permissionsVerified: false,
  });
  assert.deepEqual(api.data, direct.data);

  for (const args of [verify, ['api', 'call', 'oa.identity.verify']]) {
    const missing = await run(directory, args);
    assert.equal(missing.code, 2);
    assert.equal(envelope(missing).error.code, 'OA_OPERATOR_REQUIRED');
  }
  const output = join(directory, 'unexpected.json');
  for (const args of [verify, ['api', 'call', 'oa.identity.verify']]) {
    const result = await run(directory, [...args, '--output', output]);
    assert.equal(result.code, 2);
    assert.equal(envelope(result).error.code, 'OUTPUT_NOT_SUPPORTED');
  }
  await assert.rejects(access(output), { code: 'ENOENT' });

  await configure(directory, operatorId);
  const unverified = envelope(await run(directory, ['oa', 'identity', 'show']));
  assert.deepEqual(unverified.data, { ...direct.data, operatorId, verificationStatus: 'unverified' });
  await assert.rejects(access(join(directory, 'state')), { code: 'ENOENT' });
});
