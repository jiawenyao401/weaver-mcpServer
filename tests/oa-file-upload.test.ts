import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execute, type ExecutionContext } from '../src/runtime/execute.js';
import { RecoveryError, type PublicExecutionSummary } from '../src/runtime/write-execution.js';
import { syntheticDocx } from './fixtures/oa/word.js';

const operation = 'oa.file.upload';
const actor = '9007199254740993101';
const bytes = Buffer.from('%PDF-1.7\nSynthetic independent OA attachment\n%%EOF\n');
const fileId = 'fixture:file-701';
const canary = 'FILE_UPLOAD_UPSTREAM_CANARY';
const accessToken = 'SYNTHETIC_FILE_UPLOAD_ACCESS';
type UploadResult = {
  uploaded: boolean; fileId: string | null; receipt: 'not-run' | 'acknowledged' | 'cached';
  execution: PublicExecutionSummary | null; dryRun: boolean;
};

async function setup(t: TestContext, material = { extension: 'pdf', mediaType: 'application/pdf', bytes, fileId }) {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-oa-file-upload-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const name = `material.${material.extension}`;
  const path = join(directory, name);
  await writeFile(path, material.bytes, { mode: 0o600 });
  const connection = { provider: 'oa', environment: 'test', baseUrl: 'https://upload.example.invalid/papi/openapi',
    tenantKey: 'fixture-tenant', corpId: 'fixture-corp', operatorId: actor, appKeyRef: 'env:FIXTURE_KEY', appSecretRef: 'env:FIXTURE_SECRET' };
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultProfile: 'fixture', profiles: { fixture: { connections: { oa: 'oa' } } },
    connections: { oa: connection } }), { mode: 0o600 });
  const context: ExecutionContext = { config: { configPath, env: { HUAQING_STATE_HOME: join(directory, 'state'),
    HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 53).toString('base64'),
    FIXTURE_KEY: 'FILE_UPLOAD_KEY', FIXTURE_SECRET: 'FILE_UPLOAD_SECRET' } }, signal: new AbortController().signal, timeoutMs: 3000 };
  const routes: string[] = [];
  const controls = { loseResponse: false };
  t.mock.method(globalThis, 'fetch', async (source: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(source));
    assert.equal(url.hostname, 'upload.example.invalid');
    const route = url.pathname.slice('/papi/openapi'.length);
    routes.push(route);
    if (route === '/oauth2/authorize') return Response.json({ errcode: 0, code: 'FILE_UPLOAD_CODE' });
    if (route === '/oauth2/access_token') return Response.json({ errcode: 0, accessToken, refreshToken: 'FILE_UPLOAD_REFRESH', expires_in: 7200 });
    const data = (value: unknown) => Response.json({ message: { errcode: 0 }, data: value, private: canary });
    if (route === '/api/hrm/restful/queryEmployee') {
      return data({ current: 1, pageSize: 100, total: 1, data: [{ id: actor, user_id: '9007199254740993199', username: 'Synthetic operator' }] });
    }
    if (route === '/api/file/v2/common/upload') {
      assert.equal(url.searchParams.get('access_token'), accessToken);
      assert.equal(options?.method, 'POST');
      assert.ok(options?.body instanceof FormData);
      const parts = options.body;
      assert.deepEqual([...parts.keys()].sort(), ['file', 'module', 'name', 'userid']);
      assert.equal(parts.get('module'), 'document');
      assert.equal(parts.get('userid'), actor);
      assert.equal(parts.get('name'), name);
      const uploaded = parts.get('file');
      assert.ok(uploaded instanceof File);
      assert.equal(uploaded.type, material.mediaType);
      assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), material.bytes);
      if (controls.loseResponse) throw new TypeError(canary);
      return data({ fileid: material.fileId, name, extName: material.extension, private: canary });
    }
    if (route === `/api/file/v2/common/download/${material.fileId}`) {
      assert.equal(options?.method, 'GET');
      assert.equal(url.searchParams.get('userid'), actor);
      assert.equal(url.searchParams.get('access_token'), accessToken);
      return new Response(new Uint8Array(material.bytes), { headers: { 'content-type': material.mediaType, 'content-disposition': 'attachment' } });
    }
    assert.fail(`Unexpected OA route ${route}`);
  });
  const call = (id: string, input: Record<string, unknown>, execution?: ExecutionContext['execution']) =>
    execute(id, input, { ...context, ...(execution === undefined ? {} : { execution }) });
  const input = { path, sha256: createHash('sha256').update(material.bytes).digest('hex') };
  return { routes, controls, input, call, directory, login: () => call('auth.login', {}),
    prepare: (key: string) => call('operations.prepare', { operation, ...input }, { idempotencyKey: key }) as Promise<UploadResult>,
    apply: (id: string) => call('operations.apply', { ...input, executionId: id }, { confirm: true }) as Promise<UploadResult>,
    reconcile: (id: string) => call('operations.reconcile', { ...input, executionId: id }) as Promise<UploadResult>,
    writes: () => routes.filter(route => route === '/api/file/v2/common/upload').length };
}

test('ordinary file upload is independent of invoices or a draft and records one acknowledged receipt', async t => {
  const f = await setup(t);
  const preview = await f.call(operation, f.input, { dryRun: true }) as UploadResult;
  assert.deepEqual(preview, { uploaded: false, fileId: null, receipt: 'not-run', execution: null, dryRun: true });
  assert.equal(f.routes.length, 0);
  await f.login();
  const beforePrepare = f.routes.length;
  const plan = await f.prepare('planned-file');
  assert.equal(plan.receipt, 'not-run');
  assert.equal(plan.execution?.status, 'prepared');
  assert.equal(f.routes.length, beforePrepare);
  const id = plan.execution!.executionId;
  const uploaded = await f.apply(id);
  assert.equal(uploaded.fileId, fileId);
  assert.equal(uploaded.uploaded, true);
  assert.equal(uploaded.receipt, 'acknowledged');
  assert.equal(uploaded.execution?.status, 'succeeded');
  assert.doesNotMatch(JSON.stringify(uploaded), new RegExp(`${canary}|${accessToken}|material\\.pdf`));
  const after = f.routes.length;
  assert.equal((await f.apply(id)).receipt, 'cached');
  assert.equal((await f.reconcile(id)).fileId, fileId);
  assert.equal(f.routes.length, after);
  assert.equal(f.writes(), 1);
});

test('lost ordinary-file receipt remains uncertain and neither applying again nor reconciling reuploads it', async t => {
  const f = await setup(t);
  await f.login();
  const plan = await f.prepare('lost-file');
  const id = plan.execution!.executionId;
  await assert.rejects(f.reconcile(id), { code: 'OA_FILE_UPLOAD_NOT_DISPATCHED' });
  f.controls.loseResponse = true;
  await assert.rejects(f.apply(id), (error: unknown) => {
    assert.ok(error instanceof RecoveryError);
    assert.equal(error.summary.status, 'uncertain');
    assert.equal(error.summary.objectId, null);
    assert.doesNotMatch(JSON.stringify(error.summary), new RegExp(canary));
    return true;
  });
  f.controls.loseResponse = false;
  const calls = f.routes.length;
  const status = await f.call('operations.status', { operation, idempotencyKey: 'lost-file' }) as PublicExecutionSummary;
  assert.equal(status.executionId, id);
  assert.equal(status.status, 'uncertain');
  await assert.rejects(f.apply(id), RecoveryError);
  await assert.rejects(f.reconcile(id), RecoveryError);
  assert.equal(f.routes.length, calls);
  assert.equal(f.writes(), 1);
});

test('an ordinary Word attachment preserves the original bytes through upload and download', async t => {
  const material = { extension: 'docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: syntheticDocx(), fileId: '9007199254740993701' };
  const f = await setup(t, material);
  const preview = await f.call(operation, f.input, { dryRun: true }) as UploadResult;
  assert.equal(preview.dryRun, true);
  assert.equal(f.routes.length, 0);
  await f.login();
  const id = (await f.prepare('word-original')).execution!.executionId;
  const saved = await f.apply(id);
  assert.equal(saved.fileId, material.fileId);
  assert.equal((await f.apply(id)).receipt, 'cached');
  assert.equal(f.writes(), 1);
  const targetPath = join(f.directory, 'downloaded.docx');
  const download = await f.call('oa.file.download', { fileId: saved.fileId, targetPath }) as { sha256: string };
  assert.equal(download.sha256, f.input.sha256);
  assert.deepEqual(await readFile(targetPath), material.bytes);
});

test('ordinary file upload rejects a changed original before contacting OA', async t => {
  const f = await setup(t);
  await f.login();
  const plan = await f.prepare('changed-file');
  await writeFile(f.input.path, '%PDF-1.7\nDifferent original\n%%EOF\n');
  const before = f.routes.length;
  await assert.rejects(f.apply(plan.execution!.executionId), { code: 'OA_MATERIAL_SOURCE_MISMATCH' });
  await assert.rejects(f.call('operations.apply', { path: f.input.path, executionId: plan.execution!.executionId }, { confirm: true }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.routes.length, before);
  assert.equal(f.writes(), 0);
});
