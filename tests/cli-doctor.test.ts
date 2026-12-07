import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { version } from '../src/runtime/version.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'huaqing-cli-doctor-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.json');
  const stateHome = join(home, 'state');
  function run(args: readonly string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', entry, ...args, '--format', 'json', '--non-interactive'], {
        timeout: 15_000, killSignal: 'SIGKILL',
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
          HOME: home, USERPROFILE: home, HUAQING_CONFIG_HOME: home, HUAQING_STATE_HOME: stateHome,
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
  return { home, configPath, stateHome, run };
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

test('doctor schema and boolean live option are discoverable without configuration', async (t) => {
  const { run } = await fixture(t);
  const schema = envelope(await run(['schema', 'system.doctor'])).data;
  assert.deepEqual(schema.effects, ['read']);
  assert.deepEqual(schema.inputSchema, {
    type: 'object', additionalProperties: false, properties: { provider: { const: 'oa' }, live: { type: 'boolean' } },
  });
  const [local, live] = schema.outputSchema.oneOf;
  assert.equal(local.additionalProperties, false);
  assert.equal(live.additionalProperties, false);
  assert.equal(local.properties.remoteVerified.const, false);
  assert.equal(live.properties.remoteVerified.const, true);
  assert.equal(live.properties.permissionsVerified.const, false);
  assert.deepEqual(live.properties.probe.required, ['operation', 'page', 'pageSize', 'checkedAt']);
  const help = envelope(await run(['doctor', '--help'])).data.help;
  assert.match(help, /--provider <value>/);
  assert.match(help, /--live\s+Probe/);
});

test('default, explicit OA and live false doctor preserve the local DTO without secrets or state', async (t) => {
  const f = await fixture(t);
  const expected = {
    version, node: process.version, paths: { configPath: f.configPath, configHome: f.home, stateHome: f.stateHome },
    configuration: 'missing', profiles: [], remoteVerified: false,
  };
  for (const args of [
    ['doctor'], ['doctor', '--provider', 'oa'],
    ['api', 'call', 'system.doctor', '--json', '{"provider":"oa","live":false}'],
  ]) assert.deepEqual(envelope(await f.run(args)).data, expected);

  await writeFile(f.configPath, JSON.stringify({
    schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'fixture-oa' } } },
    connections: {
      'fixture-oa': {
        provider: 'oa', environment: 'test', baseUrl: 'https://oa.example.invalid/papi/openapi',
        tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId: '9007199254740993123',
        appKeyRef: 'env:DOCTOR_ABSENT_APP_KEY', appSecretRef: 'env:DOCTOR_ABSENT_APP_SECRET',
      },
    },
  }), { mode: 0o600 });
  const configured = { ...expected, configuration: 'valid', profiles: [{ name: 'fixture', isDefault: true, connections: { oa: 'fixture-oa' } }] };
  for (const args of [
    ['doctor'], ['doctor', '--provider', 'oa'], ['doctor', '--json', '{"live":false}'],
    ['api', 'call', 'system.doctor', '--json', '{"provider":"oa","live":false}'],
  ]) assert.deepEqual(envelope(await f.run(args)).data, configured);
  await assert.rejects(access(f.stateHome), { code: 'ENOENT' });
});

test('doctor rejects unsupported providers, overrides and conflicting fields before execution', async (t) => {
  const { run } = await fixture(t);
  const marker = 'doctor-input-secret-must-not-be-echoed';
  for (const [args, error, stdin] of [
    [['doctor', '--provider', marker], 'INVALID_INPUT'],
    [['doctor', '--json', '{"live":"true"}'], 'INVALID_INPUT'],
    [['doctor', '--live', '--input', '-'], 'INPUT_CONFLICT', '{"live":false}'],
    [['doctor', '--provider', 'oa', '--json', '{"provider":"oa"}'], 'INPUT_CONFLICT'],
    [['api', 'call', 'system.doctor', '--json', JSON.stringify({ live: true, operatorId: marker })], 'INVALID_INPUT'],
    [['api', 'call', 'system.doctor', '--json', JSON.stringify({ live: true, accessToken: marker })], 'INVALID_INPUT'],
    [['doctor', '--live', '--app-secret', marker], 'INVALID_ARGUMENT'],
  ] as const) {
    const result = await run(args, stdin);
    assert.equal(envelope(result, 2).error.code, error);
    assert.equal((result.stdout + result.stderr).includes(marker), false);
  }
});

test('live doctor and API use the same provider guard and read output remains supported', async (t) => {
  const f = await fixture(t);
  const output = join(f.home, '诊断 result.json');
  for (const args of [
    ['doctor', '--live'], ['doctor', '--live', '--provider', 'oa'],
    ['api', 'call', 'system.doctor', '--json', '{"live":true}'],
  ]) {
    const body = envelope(await f.run([...args, '--output', output]), 2);
    assert.equal(body.operation, 'system.doctor');
    assert.equal(body.error.code, 'CONFIG_NOT_FOUND');
  }
  await assert.rejects(access(output), { code: 'ENOENT' });
  const local = envelope(await f.run(['doctor'])).data;
  const written = envelope(await f.run(['doctor', '--output', output]));
  assert.equal(written.data.path, output);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), local);
});
