import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execute } from '../src/runtime/execute.js';

test('OA authorization, exchange and renewal run as separate operations with a one-use local code', async t => {
  const root = await mkdtemp(join(tmpdir(), 'huaqing-oa-auth-atoms-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'oa',
    profiles: { oa: { connections: { oa: 'oa' } }, other: { connections: { oa: 'oa' } } },
    connections: { oa: { provider: 'oa', environment: 'test', baseUrl: 'https://example.invalid/papi/openapi', tenantKey: 'fixture',
      corpId: 'synthetic-corp', appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET', operatorId: '9007199254740993123' } } }), { mode: 0o600 });
  const context = { config: { configPath, env: { HUAQING_STATE_HOME: join(root, 'state'), HUAQING_CREDENTIAL_STORE: 'encrypted-file',
    HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 26).toString('base64'), FIXTURE_KEY: 'SYNTHETIC_APP_KEY', FIXTURE_SECRET: 'SYNTHETIC_APP_SECRET' } },
    signal: new AbortController().signal };
  const requests: string[] = [];
  const code = 'SYNTHETIC_CODE_VALUE', access = 'SYNTHETIC_ACCESS_VALUE', refresh = 'SYNTHETIC_REFRESH_VALUE';
  t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, options?: RequestInit) => {
    const path = new URL(String(target)).pathname;
    if (path.endsWith('/authorize')) {
      requests.push('authorize');
      return Response.json({ errcode: 0, code });
    }
    const fields = JSON.parse(String(options?.body));
    if (fields.grant_type === 'authorization_code') {
      assert.equal(fields.code, code);
      requests.push('exchange');
      return Response.json({ errcode: 0, accessToken: access, refreshToken: refresh, expires_in: 30 });
    }
    assert.equal(fields.refresh_token, refresh);
    requests.push('refresh');
    return Response.json({ errcode: 0, accessToken: 'SYNTHETIC_RENEWED_VALUE', refreshToken: refresh, expires_in: 7200 });
  });
  const issued = await execute('oa.auth.code.issue', {}, context);
  assert.deepEqual(requests, ['authorize']);
  await assert.rejects(execute('oa.auth.token', {}, { ...context, profile: 'other' }), { code: 'OA_AUTH_CODE_UNAVAILABLE' });
  assert.deepEqual(requests, ['authorize']);
  const outcomes = await Promise.allSettled([execute('oa.auth.token', {}, context), execute('oa.auth.token', {}, context)]);
  const exchanged = outcomes.find(result => result.status === 'fulfilled');
  const rejected = outcomes.find(result => result.status === 'rejected');
  assert.ok(exchanged && rejected);
  assert.equal(rejected.reason.code, 'OA_AUTH_CODE_UNAVAILABLE');
  assert.deepEqual(requests, ['authorize', 'exchange']);
  const renewed = await execute('oa.auth.refresh', {}, context) as { renewed: boolean };
  assert.equal(renewed.renewed, true);
  const cached = await execute('oa.auth.refresh', {}, context) as { renewed: boolean };
  assert.equal(cached.renewed, false);
  assert.deepEqual(requests, ['authorize', 'exchange', 'refresh']);
  for (const result of [issued, exchanged.value, renewed, cached]) {
    const text = JSON.stringify(result);
    for (const secret of [code, access, refresh, 'SYNTHETIC_RENEWED_VALUE']) assert.equal(text.includes(secret), false);
  }
  await execute('oa.auth.code.issue', {}, context);
  await execute('auth.logout', {}, context);
  await assert.rejects(execute('oa.auth.token', {}, context), { code: 'OA_AUTH_CODE_UNAVAILABLE' });
  assert.deepEqual(requests, ['authorize', 'exchange', 'refresh', 'authorize']);
});
