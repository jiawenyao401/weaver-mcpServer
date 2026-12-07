// Keep fixed-candidate acceptance and all synthetic credentials under a private task directory.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { candidateMetadata, verifyReadback } from './harness-dsh-m8.mjs';

const fixtureEntry = fileURLToPath(new URL('./harness-oa-fixture.mjs', import.meta.url));
const dshEntry = fileURLToPath(new URL('./harness-dsh-m8.mjs', import.meta.url));
const todo = 'huaqing_oa_workflow_todo';
const detail = 'huaqing_oa_workflow_detail';
const inspect = 'huaqing_oa_file_inspect';
const download = 'huaqing_oa_file_download';
const runFile = promisify(execFile);
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function limited(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Timed out.')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function start(entry, args, env, cwd) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  // Drain stderr without persisting arbitrary process text or credentials.
  child.stderr.resume();
  const closed = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', () => resolve(null));
  });
  const ready = new Promise((resolve, reject) => {
    let output = '', seen = false;
    child.stdout.on('data', buffer => {
      if (seen) return;
      output += buffer.toString();
      if (output.length > 64 * 1024) { seen = true; reject(new Error('Startup output exceeded the limit.')); return; }
      const line = output.indexOf('\n');
      if (line < 0) return;
      seen = true;
      try {
        const parsed = JSON.parse(output.slice(0, line));
        requireValue(parsed?.ready === true, 'The child did not report readiness.');
        resolve(parsed);
      } catch { reject(new Error('Invalid startup announcement.')); }
    });
    void closed.then(() => reject(new Error('The child exited before reporting readiness.')));
  });
  return {
    ready,
    interrupt: () => child.kill('SIGTERM'),
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      try { await limited(closed, 5000); }
      catch { child.kill('SIGKILL'); await limited(closed, 5000).catch(() => {}); }
    },
  };
}

async function cli(entry, action, options) {
  const args = ['auth', action, '--url', options.url, '--connection', options.connection, '--timeout', '8000'];
  if (action === 'login') args.push('--operator-id', options.operatorId);
  const env = { ...options.env, OA_MCP_TOKEN: options.bearer,
    ...(action === 'login' ? { OA_APP_KEY: options.appKey, OA_APP_SECRET: options.appSecret } : {}) };
  try {
    const { stdout } = await runFile(process.execPath, [entry, ...args], { cwd: options.cwd, env, timeout: 12000,
      maxBuffer: 128 * 1024, killSignal: 'SIGKILL' });
    return { code: 0, envelope: JSON.parse(stdout) };
  } catch (error) {
    try { return { code: Number.isInteger(error.code) ? error.code : null, envelope: JSON.parse(error.stdout) }; }
    catch { throw new Error('The authentication CLI did not emit its result envelope.'); }
  }
}

async function withClient(url, token, run) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'oa-m8-acceptance', version: '1' });
  client.onerror = () => {};
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' },
    redirectPolicy: 'same-origin', reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1,
      maxReconnectionDelay: 1, reconnectionDelayGrowFactor: 1 },
  });
  try {
    await client.connect(transport, { timeout: 8000 });
    return await run(client, (name, input) => client.callTool({ name, arguments: { input } }, { timeout: 8000 }));
  } finally { await client.close().catch(() => {}); }
}

function directMcp(url, token, fixture) {
  return withClient(url, token, async (client, invoke) => {
    const { tools, nextCursor } = await client.listTools({}, { timeout: 8000 });
    const names = tools.map(tool => tool.name).sort();
    requireValue(!nextCursor && names.join(',') === [detail, todo].join(','), 'Unexpected business tool allowlist.');
    const hidden = await invoke('oa_auth_status', { connection: fixture.connection }).then(() => null, error => error);
    requireValue(hidden?.code === -32602, 'The hidden authentication tool did not reject guessed direct invocation.');
    const listed = await invoke(todo, {});
    const requestId = listed.structuredContent?.data?.items?.[0]?.requestId;
    requireValue(listed.structuredContent?.ok === true && listed.structuredContent.data.items.length === 1 &&
      requestId === fixture.requestId, 'The synthetic todo did not return its precise request ID.');
    const read = await invoke(detail, { requestId });
    requireValue(read.structuredContent?.ok === true && read.structuredContent.data?.requestId === requestId,
      'The synthetic detail did not match the todo.');
    verifyReadback(read.structuredContent.data, fixture.readback);
    const denied = await invoke(detail, { requestId: fixture.otherRequestId });
    requireValue(denied.isError === true && denied.structuredContent?.ok === false &&
      denied.structuredContent.error?.code === 'OA_PERMISSION_DENIED', 'The synthetic caller was able to read an unauthorized request.');
    return { names, requestId, readback: fixture.readback, deniedResource: 'OA_PERMISSION_DENIED', hiddenAuthError: -32602 };
  });
}

async function materialRoundTrip(url, materialBearer, businessBearer, fixture) {
  const bytes = await readFile(fixture.attachmentPath);
  const digest = sha256(bytes);
  const materialUrl = new URL('/materials', url).href;
  const upload = (bearer, hash) => fetch(materialUrl, { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${bearer}`,
      'X-OA-Filename': encodeURIComponent('M8 测试附件.pdf'), 'X-OA-SHA256': hash }, body: bytes });
  const unauthorized = await upload(businessBearer, digest);
  requireValue(unauthorized.status === 403, 'A caller without attachment tools was able to upload.');
  await unauthorized.body?.cancel();
  const wrongDigest = await upload(materialBearer, '0'.repeat(64));
  requireValue(wrongDigest.status === 422, 'The service accepted a mismatching upload digest.');
  await wrongDigest.body?.cancel();
  const uploaded = await upload(materialBearer, digest);
  requireValue(uploaded.status === 201, 'The service did not stage the authorized fixture attachment.');
  const receipt = await uploaded.json();
  requireValue(typeof receipt.materialId === 'string' && receipt.bytes === bytes.length && receipt.sha256 === digest,
    'The material upload receipt did not match the original attachment.');
  return withClient(url, materialBearer, async (_client, invoke) => {
    const inspected = await invoke(inspect, { materialIds: [receipt.materialId] });
    const inspectedFile = inspected.structuredContent?.data?.files?.[0];
    requireValue(inspected.structuredContent?.ok === true && inspected.structuredContent.data.files.length === 1 &&
      inspectedFile?.byteLength === bytes.length && inspectedFile.sha256 === digest && inspectedFile.mediaType === 'application/pdf',
    'The remote MCP material ID did not resolve to the original fixture bytes.');
    const downloaded = await invoke(download, { fileId: fixture.attachmentId });
    const data = downloaded.structuredContent?.data;
    requireValue(downloaded.structuredContent?.ok === true && data?.fileId === fixture.attachmentId &&
      data.bytes === bytes.length && data.sha256 === digest && typeof data.materialId === 'string' && data.path === undefined,
    'The remote MCP download receipt did not match the expected OA attachment.');
    const get = bearer => fetch(`${materialUrl}/${encodeURIComponent(data.materialId)}`, { redirect: 'error',
      signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${bearer}` } });
    const denied = await get(businessBearer);
    requireValue(denied.status === 404, 'A caller without attachment tools was able to fetch a download.');
    await denied.body?.cancel();
    const file = await get(materialBearer);
    requireValue(file.status === 200 && file.headers.get('x-oa-sha256') === digest &&
      Number(file.headers.get('content-length')) === bytes.length && Buffer.from(await file.arrayBuffer()).equals(bytes),
    'The received attachment payload differs from the fixture.');
    return { bytes: bytes.length, sha256: digest, uploadStatus: 201, uploadDeniedStatus: 403,
      digestMismatchStatus: 422, downloadStatus: 200, downloadDeniedStatus: 404 };
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    'task-root': { type: 'string' }, 'cli-entry': { type: 'string' }, 'service-entry': { type: 'string' },
    'cli-artifact': { type: 'string' }, 'server-artifact': { type: 'string' },
    candidate: { type: 'string' }, 'run-dsh': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/harness-m8-candidate.mjs --task-root ABSOLUTE_NEW_DIR --cli-entry ABSOLUTE_INSTALLED_CLI_JS --service-entry ABSOLUTE_INSTALLED_SERVER_JS --candidate ABSOLUTE_CANDIDATE_JSON [--cli-artifact ABSOLUTE_FILE --server-artifact ABSOLUTE_FILE [--run-dsh]]');
    return 0;
  }
  const { 'task-root': taskRoot, 'cli-entry': cliEntry, 'service-entry': serviceEntry, candidate: candidatePath } = values;
  requireValue([taskRoot, cliEntry, serviceEntry, candidatePath].every(path => typeof path === 'string' && isAbsolute(path)),
    'Expected absolute candidate and task paths.');
  const [candidateText, cliSource, serviceSource] = await Promise.all([
    readFile(candidatePath, 'utf8'), readFile(cliEntry), readFile(serviceEntry),
  ]);
  const candidate = candidateMetadata(candidateText);
  const artifacts = [values['cli-artifact'], values['server-artifact']];
  const verifyArtifacts = artifacts.some(path => path !== undefined);
  requireValue(!values['run-dsh'] || verifyArtifacts, 'Native candidate acceptance requires both artifact files.');
  if (verifyArtifacts) {
    requireValue(artifacts.every(path => typeof path === 'string' && isAbsolute(path)), 'Expected both file paths for artifact verification.');
    const actual = await Promise.all(artifacts.map(fileHash));
    requireValue(actual[0] === candidate.cli.sha256 && actual[1] === candidate.server.sha256,
      'An artifact does not match the candidate digest.');
  }
  await mkdir(taskRoot, { mode: 0o700 });
  const report = { schemaVersion: 1, candidate, syntheticOA: true,
    artifactsVerified: verifyArtifacts, entrySha256: { cli: sha256(cliSource), server: sha256(serviceSource) },
    protocolPassed: false, nativeDshPassed: null };
  const env = { PATH: '/usr/bin:/bin', HOME: taskRoot, TMPDIR: taskRoot, LANG: 'en_US.UTF-8' };
  const processes = [];
  const cancellation = new AbortController();
  const interrupt = () => {
    cancellation.abort();
    for (const child of processes) child.interrupt();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let stage = 'fixture';
  try {
    const fixtureProcess = start(fixtureEntry, [join(taskRoot, 'oa-fixture'), '--m8'], env, taskRoot);
    processes.unshift(fixtureProcess);
    const started = await limited(fixtureProcess.ready, 12000);
    requireValue(started.syntheticOA === true, 'Expected a synthetic OA fixture.');
    const fixture = JSON.parse(await readFile(started.readyPath, 'utf8'));
    requireValue(fixture.mode === 'm8' && fixture.realOA === false, 'Invalid synthetic OA fixture.');
    const [appKey, appSecret] = await Promise.all([fixture.appKeyFile, fixture.appSecretFile].map(path => readFile(path, 'utf8')));
    const manager = randomBytes(32).toString('base64url');
    const business = randomBytes(32).toString('base64url');
    const material = randomBytes(32).toString('base64url');
    const serviceConfig = join(taskRoot, 'service.json');
    const account = { profile: 'harness', allowWrite: false };
    await writeFile(serviceConfig, JSON.stringify({ coreConfig: fixture.configPath, stateHome: fixture.stateHome,
      masterKeyFile: fixture.credentialMasterKeyFile, listenHost: '127.0.0.1', listenPort: 0, timeoutMs: 5000,
      principals: [{ ...account, tokenSha256: sha256(manager), manageAuth: true, tools: [] },
        { ...account, tokenSha256: sha256(business), manageAuth: false, tools: ['oa.workflow.todo', 'oa.workflow.detail'] },
        { ...account, tokenSha256: sha256(material), manageAuth: false, tools: ['oa.file.inspect', 'oa.file.download'] }],
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    stage = 'service-start';
    const serviceProcess = start(serviceEntry, [serviceConfig], env, taskRoot);
    processes.unshift(serviceProcess);
    const { port } = await limited(serviceProcess.ready, 12000);
    requireValue(Number.isInteger(port) && port >= 1 && port <= 65535, 'Invalid service port.');
    const url = `http://127.0.0.1:${port}/mcp`;
    const cliOptions = { env, cwd: taskRoot, url, connection: fixture.connection, operatorId: fixture.operatorId,
      bearer: manager, appKey, appSecret };
    stage = 'cli-login';
    const login = await cli(cliEntry, 'login', cliOptions);
    requireValue(login.code === 0 && login.envelope?.ok === true && login.envelope.data?.operatorId === fixture.operatorId,
      'Unexpected successful authentication result.');
    stage = 'cli-status';
    const status = await cli(cliEntry, 'status', cliOptions);
    requireValue(status.code === 0 && status.envelope?.ok === true && status.envelope.data?.operatorId === fixture.operatorId,
      'The administrator could not verify the bound operator.');
    stage = 'cli-denied';
    const denied = await cli(cliEntry, 'status', { ...cliOptions, bearer: randomBytes(32).toString('base64url') });
    requireValue(denied.code === 3 && denied.envelope?.error?.code === 'MCP_AUTH_REQUIRED',
      'MCP unexpectedly allowed an unrecognized caller credential.');
    stage = 'mcp-business';
    report.business = await directMcp(url, business, fixture);
    stage = 'mcp-materials';
    report.materials = await materialRoundTrip(url, material, business, fixture);
    report.cli = { operatorId: fixture.operatorId, login: 'ok', status: 'ok', denied: 'MCP_AUTH_REQUIRED' };
    report.protocolPassed = true;
    if (values['run-dsh']) {
      stage = 'native-dsh';
      const dshRoot = join(taskRoot, 'native');
      const args = [dshEntry, '--task-root', dshRoot, '--url', url, '--candidate', candidatePath,
        '--fixture-events', fixture.eventsPath, '--operator-id', fixture.operatorId, '--request-id', fixture.requestId,
        '--denied-request-id', fixture.otherRequestId, '--readback-field-id', fixture.readback.fieldId,
        '--readback-value', fixture.readback.value];
      await runFile(process.execPath, args, { cwd: taskRoot, env: { ...env, OA_DSH_TEST_BEARER: business },
        timeout: 150000, maxBuffer: 128 * 1024, killSignal: 'SIGTERM', signal: cancellation.signal }).catch(() => {});
      report.nativeReport = join(dshRoot, 'dsh-m8-report.json');
      const native = JSON.parse(await readFile(report.nativeReport, 'utf8'));
      report.nativeDshPassed = native.accepted === true;
    }
    stage = 'cli-logout';
    const logout = await cli(cliEntry, 'logout', cliOptions);
    requireValue(logout.code === 0 && logout.envelope?.ok === true, 'The administrator could not end the synthetic session.');
    report.cli.logout = 'ok';
    report.complete = true;
  } catch { report.failureStage = stage; }
  finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    for (const child of processes) await child.stop();
  }
  const reportFile = join(taskRoot, 'candidate-acceptance.json');
  await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ protocolPassed: report.protocolPassed, nativeDshPassed: report.nativeDshPassed, report: reportFile }));
  return report.complete && report.protocolPassed && (!values['run-dsh'] || report.nativeDshPassed) ? 0 : 1;
}

try { process.exitCode = await main(); }
catch { console.error('Invalid candidate acceptance setup. See --help.'); process.exitCode = 2; }
