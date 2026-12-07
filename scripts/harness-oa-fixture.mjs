// Synthetic, loopback-only OA for real Harness acceptance. No production configuration is loaded.
// node harness-oa-fixture.mjs ABSOLUTE_NEW_FIXTURE_DIR ABSOLUTE_INSTALLED_CLI_ENTRY|--m8
// To arm an uncertain refresh: set control.json to {"mode":"stall-refresh"}, then use the
// real CLI auth logout followed by auth login for profile harness. The next read refreshes
// the one-second session and stalls. Never edit the state database to manufacture this state.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const requested = process.argv[2];
const cliEntry = process.argv[3];
const m8 = cliEntry === '--m8';
assert.ok(process.argv.length === 4 && requested && cliEntry && isAbsolute(requested) && (m8 || isAbsolute(cliEntry)),
  'Usage: harness-oa-fixture.mjs ABSOLUTE_NEW_FIXTURE_DIR ABSOLUTE_INSTALLED_CLI_ENTRY|--m8');
if (!m8) assert.ok((await stat(cliEntry)).isFile(), 'An installed CLI file is required.');
const directory = join(await realpath(dirname(resolve(requested))), basename(resolve(requested)));
await mkdir(directory, { mode: 0o700 }); // Exclusive claim: existing files, directories and symlinks fail.
const controlPath = join(directory, 'control.json');
const eventsPath = join(directory, 'events.jsonl');
const configPath = join(directory, 'config.json');
const stateHome = join(directory, 'state');
const masterPath = join(directory, 'master-key');
const envFilePath = join(directory, 'env.json');
const prefix = '/papi/openapi';
const attachmentId = '9007199254740993555';
const attachment = Buffer.from('%PDF-1.4\nSynthetic M8 attachment fixture\n');
const attachmentPath = join(directory, 'm8-attachment.pdf');
const readback = { fieldId: 'fixture-amount', value: '0.100000000000000001' };
const paths = {
  authorize: `${prefix}/oauth2/authorize`, token: `${prefix}/oauth2/access_token`, refresh: `${prefix}/oauth2/refresh_token`,
  person: `${prefix}/api/hrm/restful/queryEmployee`,
  todo: `${prefix}/api/workflow/list/paService/v1/getToDoWorkflowRequestList`,
  detail: `${prefix}/api/fna/workflow/core/paService/v1/getWorkflowRequest`,
  ...(m8 ? { download: `${prefix}/api/file/v2/common/download/${attachmentId}` } : {}),
};
const apps = ['harness', 'other'].map(profile => ({
  profile, operatorId: profile === 'harness' ? '9007199254740993123' : '42',
  requestId: profile === 'harness' ? '9007199254740993999' : '42001',
  name: profile === 'harness' ? 'Synthetic Harness Employee' : 'Synthetic Other Employee',
  corpId: `SYNTHETIC_CORP_${profile}`, appKey: `SYNTHETIC_KEY_${profile}`, appSecret: `SYNTHETIC_SECRET_${profile}`,
  code: `SYNTHETIC_CODE_${profile}`, access: `SYNTHETIC_ACCESS_${profile}`, refresh: `SYNTHETIC_REFRESH_${profile}`,
}));
let sequence = 0;
let eventBytes = 0;
let eventChain = Promise.resolve();
let stopping = false;
const sockets = new Set();
const stalls = new Set();
let loginChild;

async function saveJson(path, data) { await writeFile(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); }
function record(event) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n';
  eventBytes += Buffer.byteLength(line);
  if (eventBytes > 4 * 1024 * 1024) throw new Error('Fixture evidence limit reached.');
  eventChain = eventChain.then(() => appendFile(eventsPath, line, { mode: 0o600 }));
  return eventChain;
}
async function control() {
  const file = await readFile(controlPath, 'utf8');
  assert.ok(Buffer.byteLength(file) <= 1024);
  const value = JSON.parse(file);
  assert.ok(value && Object.keys(value).length === 1 && ['normal', 'stall-read', 'stall-refresh'].includes(value.mode));
  return value.mode;
}
function response(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}
function stall(res, event) {
  // A finite fixture ceiling is deliberately longer than acceptance per-call deadlines.
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.write('{"errcode":');
  const timer = setTimeout(() => res.destroy(), 30000);
  stalls.add(timer);
  res.once('close', () => {
    clearTimeout(timer); stalls.delete(timer);
    void record({ ...event, status: 'closed' }).catch(() => shutdown(1));
  });
}
async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = Object.values(paths).includes(url.pathname) ? url.pathname : '/unrecognized';
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) { response(res, 413, { errcode: 1 }); return; }
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  // Preserve the exact integer userid sent on the wire, rather than rounding it in the fixture.
  const body = text ? JSON.parse(text, (_key, value, context) => typeof value === 'number' ? context.source : value) : {};
  const mode = await control();
  const app = path === paths.authorize ? apps.find(item => item.corpId === url.searchParams.get('corpid'))
    : path === paths.token ? apps.find(item => item.appKey === body.app_key && item.appSecret === body.app_secret && item.code === body.code)
    : path === paths.refresh ? apps.find(item => item.refresh === body.refresh_token)
    : apps.find(item => item.access === url.searchParams.get('access_token'));
  const rawOperator = path === paths.detail || path === paths.download ? url.searchParams.get('userid')
    : path === paths.todo ? body.userid : path === paths.person && Array.isArray(body.ids) ? body.ids[0] : null;
  const operator = apps.some(item => item.operatorId === rawOperator) ? rawOperator : rawOperator == null ? null : 'invalid';
  const event = { seq: ++sequence, path, method: req.method === 'GET' ? 'GET' : req.method === 'POST' ? 'POST' : 'other',
    operator, profile: app?.profile ?? null, mode };
  if (sequence > 5000) throw new Error('Fixture request limit reached.');
  if (!app || path === '/unrecognized') {
    await record({ ...event, status: '401' }); response(res, 401, { errcode: 1 }); return;
  }
  if ((path === paths.authorize || path === paths.detail || path === paths.download) ? req.method !== 'GET' : req.method !== 'POST') {
    await record({ ...event, status: '405' }); response(res, 405, { errcode: 1 }); return;
  }
  if (path === paths.authorize) {
    assert.equal(url.searchParams.get('response_type'), 'code');
    await record({ ...event, status: '200' }); response(res, 200, { errcode: 0, code: app.code }); return;
  }
  if (path === paths.token || path === paths.refresh) {
    assert.equal(body.grant_type, path === paths.token ? 'authorization_code' : 'refresh_token');
    if (app.profile === 'harness' && path === paths.refresh && mode === 'stall-refresh') {
      await record({ ...event, status: 'stall-refresh' }); stall(res, event); return;
    }
    await record({ ...event, status: '200' });
    response(res, 200, { errcode: 0, accessToken: app.access, refreshToken: app.refresh,
      expires_in: app.profile === 'harness' && mode === 'stall-refresh' ? 1 : 7200 });
    return;
  }
  if (path === paths.person) {
    const current = Number(body.current ?? 1), pageSize = Number(body.pageSize ?? 100);
    const selected = (Array.isArray(body.ids) && body.ids.includes(app.operatorId)) ||
      (Array.isArray(body.nameLikeList) && body.nameLikeList.includes(app.name));
    const rows = selected && current === 1 ? [{ id: app.operatorId, user_id: '99', username: app.name }] : [];
    await record({ ...event, status: '200' });
    response(res, 200, { errcode: 0, data: { current, pageSize, total: selected ? 1 : 0, data: rows } }); return;
  }
  if (rawOperator !== app.operatorId) {
    await record({ ...event, status: '403' }); response(res, 403, { errcode: 1 }); return;
  }
  if (path === paths.download) {
    await record({ ...event, status: '200' });
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': attachment.length });
    res.end(attachment);
    return;
  }
  if (path === paths.todo) {
    if (app.profile === 'harness' && mode === 'stall-read') {
      await record({ ...event, status: 'stall-read' }); stall(res, event); return;
    }
    await record({ ...event, status: '200' });
    response(res, 200, { errcode: 0, data: Number(body.pageNo ?? 1) === 1 ? [{
      requestid: JSON.rawJSON(app.requestId), requestname: `Synthetic ${app.profile} todo`, workflowid: 17,
    }] : [] }); return;
  }
  if (url.searchParams.get('requestid') !== app.requestId && url.searchParams.get('requestId') !== app.requestId) {
    const status = m8 ? 403 : 404;
    await record({ ...event, status: String(status) }); response(res, status, { errcode: 1 }); return;
  }
  await record({ ...event, status: '200' });
  response(res, 200, { errcode: 0, data: {
    workflowBaseInfo: { requestId: JSON.rawJSON(app.requestId), workflowId: 17, flowStatus: { code: 0, desc: 'Synthetic draft' } },
    formData: { dataDetails: [{ fieldId: readback.fieldId, content: JSON.rawJSON(readback.value) }] },
  } });
}

const server = createServer((req, res) => {
  void handle(req, res).catch(() => {
    if (!res.headersSent) response(res, 500, { errcode: 1 }); else res.destroy();
  });
});
server.requestTimeout = 10000;
server.headersTimeout = 10000;
server.maxConnections = 32;
server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
async function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  if (loginChild) loginChild.kill('SIGKILL');
  for (const timer of stalls) clearTimeout(timer);
  const guard = setTimeout(() => process.exit(exitCode), 3000);
  server.close(); server.closeAllConnections();
  for (const socket of sockets) socket.destroy();
  try {
    await eventChain;
    await writeFile(join(directory, 'stopped.json'), JSON.stringify({ stoppedAt: new Date().toISOString(), requests: sequence, exitCode }) + '\n', { mode: 0o600 });
  } finally { clearTimeout(guard); }
}
process.once('SIGTERM', () => { void shutdown(0); });
process.once('SIGINT', () => { void shutdown(0); });
const runtimeEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
  HOME: directory, USERPROFILE: directory, HUAQING_CONFIG_HOME: directory, HUAQING_STATE_HOME: stateHome,
  HUAQING_CREDENTIAL_STORE: 'encrypted-file', HUAQING_CREDENTIAL_MASTER_KEY_FILE: masterPath };

try {
  await saveJson(controlPath, { mode: 'normal' });
  await writeFile(eventsPath, '', { mode: 0o600, flag: 'wx' });
  if (m8) await writeFile(attachmentPath, attachment, { mode: 0o600, flag: 'wx' });
  await writeFile(masterPath, Buffer.alloc(32, 119).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
  await saveJson(envFilePath, runtimeEnv);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}${prefix}`;
  const profiles = {}, connections = {};
  for (const app of apps) {
    const keyPath = join(directory, `${app.profile}-app-key`), secretPath = join(directory, `${app.profile}-app-secret`);
    await writeFile(keyPath, app.appKey, { mode: 0o600, flag: 'wx' });
    await writeFile(secretPath, app.appSecret, { mode: 0o600, flag: 'wx' });
    profiles[app.profile] = { connections: { oa: `oa-${app.profile}` } };
    connections[`oa-${app.profile}`] = { provider: 'oa', environment: 'test', baseUrl,
      tenantKey: `synthetic-${app.profile}`, corpId: app.corpId, operatorId: app.operatorId,
      appKeyRef: m8 ? 'env:M8_OA_APP_KEY' : `file:${keyPath}`,
      appSecretRef: m8 ? 'env:M8_OA_APP_SECRET' : `file:${secretPath}` };
  }
  await saveJson(configPath, { schemaVersion: 1, defaultProfile: 'other', profiles, connections });
  for (const app of m8 ? [] : apps) {
    const result = await new Promise((resolveLogin, reject) => {
      loginChild = execFile(process.execPath, [cliEntry, 'auth', 'login', '--config', configPath, '--profile', app.profile,
        '--format', 'json', '--non-interactive', '--timeout', '5000'], {
        env: runtimeEnv, cwd: directory, timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        loginChild = undefined;
        if (error || stderr) { reject(new Error('Synthetic CLI login failed.')); return; }
        try { resolveLogin(JSON.parse(stdout)); } catch { reject(new Error('Invalid synthetic CLI login output.')); }
      });
      loginChild.stdin?.end();
    });
    assert.equal(result.ok, true);
    await saveJson(join(directory, `setup-${app.profile}-login.json`), result);
  }
  const ready = { syntheticOA: true, realOA: false, pid: process.pid, startedAt: new Date().toISOString(),
    configPath, profile: 'harness', otherProfile: 'other', operatorId: apps[0].operatorId, requestId: apps[0].requestId,
    stateHome, credentialMasterKeyFile: masterPath, baseUrl, controlPath, eventsPath, envFilePath,
    ...(m8 ? { mode: 'm8', otherRequestId: apps[1].requestId, connection: 'oa-harness', attachmentId, attachmentPath, readback,
      appKeyFile: join(directory, 'harness-app-key'), appSecretFile: join(directory, 'harness-app-secret') }
      : { cliEntry, refreshPreparation: 'Set mode=stall-refresh, then run explicit harness auth logout and auth login. The next Harness read refreshes and stalls.' }),
    stalledResponseLimitMs: 30000 };
  await saveJson(join(directory, 'ready.json'), ready);
  process.stdout.write(JSON.stringify({ ready: true, directory, readyPath: join(directory, 'ready.json'), syntheticOA: true }) + '\n');
} catch {
  process.stderr.write('HARNESS_FIXTURE_FAILED: Synthetic OA fixture setup failed.\n');
  await shutdown(1);
}
