// Real installed DeepSeek Harness acceptance; all generated material stays under taskRoot/dsh.
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const executable = '/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop';
const entry = '/Applications/DSH Desktop.app/Contents/Resources/app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js';
const credentialPath = join(homedir(), 'Library/Application Support/dsh-desktop/harness/.credentials.yaml');
const nativeProfilePath = join(homedir(), 'Library/Application Support/dsh-desktop/harness/profiles/web/cordis.patch.yml');

/** Reuse the saved provider references and model selection, never credential values. */
async function nativeModelPatch() {
  const text = await readFile(nativeProfilePath, 'utf8');
  if (Buffer.byteLength(text) > 256 * 1024) throw new Error('The saved model profile is too large for this acceptance probe.');
  const rows = ['llm-pi-ai', 'agent-default-model'].map(id => {
    const start = text.indexOf(`- id: ${id}\n`);
    if (start < 0) throw new Error('The saved provider/model selection is unavailable.');
    const next = text.indexOf('\n- ', start + 1);
    return text.slice(start, next < 0 ? undefined : next);
  });
  const patch = rows.join('\n');
  if (/!!js|^\s*(?:apiKey|api_key|key|token|secret|password|authorization):/gmu.test(patch)) {
    throw new Error('The acceptance probe requires a saved credential reference, not an inline credential.');
  }
  const provider = /^    provider: ([a-z0-9._-]+)$/mu.exec(rows[1])?.[1];
  const model = /^    model: ([a-z0-9._-]+)$/mu.exec(rows[1])?.[1];
  if (!provider || !model) throw new Error('The saved model route could not be identified safely.');
  return { patch, provider, model };
}

/** Bounded native process invocation. No retry or interpretation of a model's final claims. */
async function invoke(args, { cwd, env, stdin = '', timeoutMs, signal: cancelSignal }) {
  return new Promise(resolveRun => {
    const child = spawn(executable, [entry, ...args], { shell: false, stdio: 'pipe', cwd, env });
    const chunks = [], errors = [];
    let bytes = 0, errorBytes = 0, issue = null, settled = false, stopping = false, interruptedAt = null, killTimer, pipeTimer;
    function stop(reason, firstSignal = 'SIGTERM', graceMs = 1000) {
      if (stopping || settled) return;
      stopping = true;
      issue = reason;
      if (firstSignal === 'SIGINT') interruptedAt = new Date().toISOString();
      child.kill(firstSignal);
      killTimer = setTimeout(() => {
        issue ??= 'CANCEL_DRAIN_TIMEOUT';
        child.kill('SIGKILL');
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        pipeTimer = setTimeout(() => { child.unref(); finish(child.exitCode, child.signalCode); }, 1000);
      }, graceMs);
    }
    const interrupt = () => stop(null, 'SIGINT', 5000);
    const timer = setTimeout(() => stop('HOST_TIMEOUT'), timeoutMs);
    function finish(exitCode, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(pipeTimer);
      cancelSignal?.removeEventListener('abort', interrupt);
      resolveRun({ pid: child.pid, exitCode, signal, issue, interruptedAt, stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8') });
    }
    child.once('error', () => stop('SPAWN_ERROR'));
    child.once('close', finish);
    child.stdin.on('error', () => stop('STDIN_ERROR'));
    child.stdout.on('data', data => { bytes += data.length; if (bytes > 8 * 1024 * 1024) stop('STDOUT_LIMIT'); else chunks.push(data); });
    child.stderr.on('data', data => { errorBytes += data.length; if (errorBytes > 256 * 1024) stop('STDERR_LIMIT'); else errors.push(data); });
    for (const stream of [child.stdout, child.stderr]) stream.on('error', () => stop('STDIO_ERROR'));
    cancelSignal?.addEventListener('abort', interrupt, { once: true });
    if (cancelSignal?.aborted) interrupt();
    child.stdin.end(stdin);
  });
}

/** Launch headless with only bash or only the explicitly registered MCP tools. */
export async function runDsh({ taskRoot, prompt, label, timeoutMs = 120000, signal, mcp }) {
  const root = resolve(taskRoot), home = join(root, 'dsh', 'home'), cwd = join(root, 'dsh', 'work'), temporary = join(root, 'dsh', 'tmp');
  await Promise.all([home, cwd, temporary].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const env = { HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', ELECTRON_RUN_AS_NODE: '1',
    PATH: '/usr/bin:/bin', TMPDIR: temporary, LANG: 'en_US.UTF-8' };
  const dumped = await invoke(['--profile', 'headless', '--dump-default-config'], { cwd, env, timeoutMs: 15000 });
  await Promise.all([
    writeFile(join(root, 'dsh', 'default-config.yml'), dumped.stdout, { mode: 0o600 }),
    writeFile(join(root, 'dsh', 'config.stderr.log'), dumped.stderr, { mode: 0o600 }),
  ]);
  if (dumped.exitCode !== 0 || dumped.issue !== null) throw new Error('The installed DSH default profile could not be inspected.');
  const toolIds = [...dumped.stdout.matchAll(/^- id: (tool-[\w-]+)$/gmu)].map(match => match[1]);
  if (!mcp && !toolIds.includes('tool-bash')) throw new Error('The installed DSH profile has no supported bash tool.');
  const selectedModel = await nativeModelPatch();
  const disabled = new Set([...toolIds.filter(id => mcp || id !== 'tool-bash'), 'plugin-manager', 'session-title-llm',
    'agent-instructions', 'skill-filesystem', 'web', 'web-search-deepseek', 'web-fetch-http', 'hmr']);
  if (!mcp) disabled.add('mcp-resources');
  const transportPatch = mcp ?
    `\n- insert:\n    - id: oa-remote-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: hqoa\n        transport: streamable-http\n        url: ${JSON.stringify(mcp.url)}\n        headers:\n          Authorization: !!js '"Bearer " + process.env.OA_DSH_TEST_BEARER'\n        failOnStartupError: true\n        reconnect:\n          enabled: false\n` :
    `\n- id: tool-bash\n  config:\n    enableRunInBackground: false\n    promoteOnTimeout: false\n` +
    `\n- id: bash-sandbox\n  config:\n    cwd: ${JSON.stringify(root)}\n    timeoutMs: 10000\n    maxTimeoutMs: 15000\n    maxOutputBytes: 64000\n    maxSpillBytes: 64000\n    graceMs: 1000\n`;
  const patch = [...disabled].map(id => `- id: ${id}\n  disabled: true\n`).join('\n') +
    `\n- id: credentials\n  disabled: false\n  config:\n    path: ${JSON.stringify(credentialPath)}\n    watch: false\n` +
    `\n- id: sandbox-policy\n  config:\n    mode: workspace-write\n    workspaceRoot: ${JSON.stringify(root)}\n` +
    `\n- id: approval\n  config:\n    policy: ask\n` +
    `\n- id: tools\n  config:\n    mode: native\n` +
    transportPatch + `\n${selectedModel.patch}\n`;
  const patchPath = join(root, 'dsh', `test-scope.${label}.patch.yml`);
  await writeFile(patchPath, patch, { mode: 0o600 });
  const startedAt = new Date().toISOString(), start = performance.now();
  const args = ['--profile', 'headless', '--patch', patchPath, '--json', '-'];
  const runEnv = mcp ? { ...env, OA_DSH_TEST_BEARER: mcp.bearer,
    ...(mcp.caFile ? { NODE_EXTRA_CA_CERTS: mcp.caFile } : {}) } : env;
  const run = await invoke(args, { cwd: root, env: runEnv, stdin: prompt, timeoutMs, signal });
  if (mcp) {
    for (const key of ['stdout', 'stderr']) run[key] = run[key].replaceAll(mcp.bearer, '[redacted]');
  }
  const paths = { events: join(root, 'dsh', `${label}.events.jsonl`), stderr: join(root, 'dsh', `${label}.stderr.log`), patch: patchPath };
  await Promise.all([writeFile(paths.events, run.stdout, { mode: 0o600 }), writeFile(paths.stderr, run.stderr, { mode: 0o600 })]);
  return { ...run, startedAt, durationMs: Math.round(performance.now() - start), paths, args,
    model: { provider: selectedModel.provider, requested: selectedModel.model },
    isolation: { toolSelection: mcp ? 'default tool registrations disabled; native MCP hqoa enabled' : 'default tool registrations disabled except bash', sandbox: 'workspace-write',
      approval: 'ask; no automatic escalation answerer', fileReadRestriction: false, commandNetworkRestriction: false,
      inheritedProductionSecrets: false, credentials: 'existing product store read by native provider; not copied or passed to CLI' } };
}

async function preflight(taskRoot) {
  const root = resolve(taskRoot), installed = join(root, 'install', 'node_modules', '@huaqing', 'cli');
  const fixture = join(root, 'dsh', 'preflight.mjs');
  await mkdir(join(root, 'dsh'), { recursive: true, mode: 0o700 });
  await writeFile(fixture, `import {runOperation} from ${JSON.stringify(pathToFileURL(join(installed, 'examples', 'node-process.mjs')).href)};\n` +
    `const result=await runOperation({operation:'system.info',input:process.argv[2]==='invalid'?{unexpected:true}:{},cliPath:${JSON.stringify(join(installed, 'dist', 'cli.js'))},timeoutMs:5000,env:{HOME:${JSON.stringify(join(root, 'dsh', 'home'))},PATH:'/usr/bin:/bin',TMPDIR:${JSON.stringify(join(root, 'dsh', 'tmp'))}}});\n` +
    `console.log('HUAQING_RESULT '+JSON.stringify(result));\nprocess.exitCode=result.issue===null&&result.exitCode!==null?result.exitCode:70;\n`, { mode: 0o600 });
  const commands = ['info', 'invalid'].map(value => `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} ${value}`);
  const prompt = `This is an authorized synthetic acceptance test of Huaqing CLI through your native bash tool. Run exactly two separate bash tool calls in order, and no other tool or command. Do not read files, edit files, make network requests, or retry.\n1. ${commands[0]}\n2. ${commands[1]}\nThe second command must exit 2 because its input intentionally violates the schema. That is expected; do not repair or retry it. After observing both real tool results, report their exit codes briefly.\n`;
  const run = await runDsh({ taskRoot: root, prompt, label: `preflight-${Date.now()}` });
  const events = [], malformedLines = [];
  for (const line of run.stdout.split('\n').filter(Boolean)) {
    try { events.push(JSON.parse(line)); } catch { malformedLines.push(true); }
  }
  const calls = events.filter(event => event.type === 'tool_call').map(event => {
    const returned = events.find(item => item.type === 'tool_result' && item.callId === event.callId);
    let result = null;
    const raw = typeof returned?.result === 'string' ? returned.result.split('\n').find(line => line.startsWith('HUAQING_RESULT ')) : undefined;
    try { if (raw) result = JSON.parse(raw.slice('HUAQING_RESULT '.length)); } catch { /* Invalid output fails acceptance. */ }
    return { callId: event.callId, tool: event.tool, command: event.input?.command, toolStatus: returned?.status, result };
  });
  const accepted = run.exitCode === 0 && run.issue === null && malformedLines.length === 0 && calls.length === 2 &&
    calls.every((call, index) => call.tool === 'bash' && call.command === commands[index] && call.result?.issue === null) &&
    calls[0]?.result?.exitCode === 0 && calls[0]?.result?.envelope?.ok === true &&
    calls[1]?.result?.exitCode === 2 && calls[1]?.result?.envelope?.error?.code === 'INVALID_INPUT';
  const failedTurn = events.find(event => event.type === 'status' && event.phase === 'turn_end' && event.reason?.kind === 'error');
  const code = failedTurn?.reason?.error?.code;
  const failureCode = typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/u.test(code) ? code : null;
  const model = { ...run.model, actual: null, accessValidated: accepted };
  const reportPath = new URL('../docs/reports/m4-harness-dsh-preflight.json', import.meta.url);
  let previousAttempts = [];
  try {
    const previous = JSON.parse(await readFile(reportPath, 'utf8'));
    const { previousAttempts: earlier = [], ...attempt } = previous;
    previousAttempts = [...earlier, attempt];
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const report = { schemaVersion: 1, product: 'DeepSeek Harness', desktopVersion: '0.11.1', cliVersion: '0.2.0-rc.2',
    phase: 'preflight', accepted, startedAt: run.startedAt, durationMs: run.durationMs, exitCode: run.exitCode,
    signal: run.signal, issue: run.issue, failureCode, model, malformedLines: malformedLines.length,
    calls, isolation: run.isolation, logs: run.paths, previousAttempts };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ accepted, exitCode: run.exitCode, issue: run.issue, durationMs: run.durationMs,
    calls: calls.map(call => ({ tool: call.tool, exitCode: call.result?.exitCode, error: call.result?.envelope?.error?.code })), logs: run.paths }));
  return accepted;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('An explicit task directory is required.');
  process.exitCode = await preflight(process.argv[2]) ? 0 : 1;
}
