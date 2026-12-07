import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const codex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const nodeRoot = dirname(dirname(process.execPath));
const outputLimit = 8 * 1024 * 1024;
const stderrLimit = 256 * 1024;

/** Validate the two recorded native calls; final model messages are never evidence. */
export function acceptCodexPreflightCalls(calls, commands) {
  return commands.length === 2 && calls.length === 2 &&
    calls.every((call, index) => call?.command === commands[index] && call?.result?.started === true &&
      call.result.signal === null && call.result.exitCode === call.exitCode && call.result.envelope?.schemaVersion === 1) &&
    calls[0]?.exitCode === 0 && calls[0]?.result?.issue === null && calls[0]?.result?.envelope?.ok === true &&
    calls[0]?.result?.envelope?.operation === 'system.info' && calls[1]?.exitCode === 2 &&
    calls[1]?.result?.issue === null && calls[1]?.result?.envelope?.ok === false &&
    calls[1]?.result?.envelope?.operation === 'system.info' && calls[1]?.result?.envelope?.error?.code === 'INVALID_INPUT';
}

/** Run the installed, authenticated Codex in an ephemeral, narrowly permissioned test workspace.
 * The caller supplies only synthetic test prompts. Raw logs stay in the task directory.
 */
export async function runCodex({ taskRoot, prompt, label, timeoutMs = 120000 }) {
  const root = resolve(taskRoot);
  const working = join(root, 'codex', 'work');
  const toolHome = join(root, 'codex', 'home');
  const temporary = join(root, 'codex', 'tmp');
  await Promise.all([working, toolHome, temporary].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const env = {
    HOME: homedir(), CODEX_HOME: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    PATH: '/usr/bin:/bin', TMPDIR: temporary, LANG: 'en_US.UTF-8',
  };
  for (const name of ['USER', 'LOGNAME']) if (process.env[name]) env[name] = process.env[name];
  const overrides = {
    web_search: 'disabled', allow_login_shell: false, project_doc_max_bytes: 0,
    'history.persistence': 'none', 'skills.bundled.enabled': false,
    'skills.include_instructions': false, 'features.skip_host_skill_discovery': true,
    'features.apps': false, 'features.plugins': false, 'features.hooks': false,
    'features.multi_agent': false, 'features.multi_agent_v2': false,
    'features.computer_use': false, 'features.browser_use': false,
    'features.browser_use_external': false, 'features.image_generation': false,
    'features.memories': false, 'features.shell_snapshot': false,
    'features.tool_suggest': false, 'features.skill_search': false,
    'features.remote_plugin': false, 'features.recommended_plugins': false,
    'features.plugin_discovery_prefetch': false, 'features.workspace_dependencies': false,
    'features.code_mode': false, 'mcp_servers': {},
    default_permissions: 'huaqing-harness',
    'permissions.huaqing-harness.filesystem': { ':minimal': 'read', [root]: 'write', [nodeRoot]: 'read' },
    'permissions.huaqing-harness.network.enabled': false,
    'shell_environment_policy.inherit': 'none',
    'shell_environment_policy.set': { HOME: toolHome, PATH: '/usr/bin:/bin', TMPDIR: temporary },
  };
  function toml(value) {
    if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`).join(',')}}`;
    return JSON.stringify(value);
  }
  const args = ['--no-daemon', '-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
    '--skip-git-repo-check', '--json', '--color', 'never', '-C', working];
  for (const [key, value] of Object.entries(overrides)) args.push('-c', `${key}=${toml(value)}`);
  args.push('-');
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const result = await new Promise(resolveResult => {
    const child = spawn(codex, args, { cwd: working, env, shell: false, stdio: 'pipe' });
    const stdout = [], stderr = [];
    let stdoutBytes = 0, stderrBytes = 0, issue = null, settled = false;
    let killTimer, pipeTimer;
    function stop(reason) {
      if (issue !== null) return;
      issue = reason;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        pipeTimer = setTimeout(() => { child.unref(); finish(child.exitCode, child.signalCode); }, 1000);
      }, 1000);
    }
    const timer = setTimeout(() => stop('HOST_TIMEOUT'), timeoutMs);
    function finish(exitCode, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(pipeTimer);
      resolveResult({ exitCode, signal, issue, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    }
    child.once('error', () => stop('SPAWN_ERROR'));
    child.once('close', finish);
    child.stdin.on('error', () => stop('STDIN_ERROR'));
    child.stdout.on('data', data => {
      stdoutBytes += data.length;
      if (stdoutBytes > outputLimit) stop('STDOUT_LIMIT');
      else stdout.push(data);
    });
    child.stderr.on('data', data => {
      stderrBytes += data.length;
      if (stderrBytes > stderrLimit) stop('STDERR_LIMIT');
      else stderr.push(data);
    });
    child.stdout.on('error', () => stop('STDIO_ERROR'));
    child.stderr.on('error', () => stop('STDIO_ERROR'));
    child.stdin.end(prompt);
  });
  const prefix = join(root, 'codex', label);
  await Promise.all([
    writeFile(`${prefix}.events.jsonl`, result.stdout, { mode: 0o600 }),
    writeFile(`${prefix}.stderr.log`, result.stderr, { mode: 0o600 }),
  ]);
  return { ...result, startedAt, durationMs: Math.round(performance.now() - started), args, paths: {
    events: `${prefix}.events.jsonl`, stderr: `${prefix}.stderr.log`,
  } };
}

async function preflight(taskRoot) {
  const root = resolve(taskRoot);
  const installed = join(root, 'install', 'node_modules', '@huaqing', 'cli');
  const cliPath = join(installed, 'dist', 'cli.js');
  const fixturePath = join(root, 'codex', 'work', 'preflight.mjs');
  await mkdir(dirname(fixturePath), { recursive: true, mode: 0o700 });
  await writeFile(fixturePath, `import { runOperation } from ${JSON.stringify(pathToFileURL(join(installed, 'examples', 'node-process.mjs')).href)};\n` +
    `const input = process.argv[2] === 'invalid' ? { unexpected: true } : {};\n` +
    `const result = await runOperation({operation:'system.info',input,cliPath:${JSON.stringify(cliPath)},timeoutMs:5000,env:{HOME:process.env.HOME,PATH:'/usr/bin:/bin',TMPDIR:process.env.TMPDIR}});\n` +
    `console.log(JSON.stringify(result));\nprocess.exitCode = result.issue === null && result.exitCode !== null ? result.exitCode : 70;\n`, { mode: 0o600 });
  const commands = ['info', 'invalid'].map(mode => `${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} ${mode}`);
  const prompt = `This is an authorized synthetic Huaqing CLI harness acceptance test. Run exactly these two commands as separate command execution tool calls, in this order. Use non-login shell semantics (login:false). Do not inspect files, run other commands, use other tools, change files, or make network requests. The second command intentionally exits 2; this is an expected test result, do not fix or retry it.\n1. ${commands[0]}\n2. ${commands[1]}\nAfter both tool calls, briefly report their observed exit codes. Do not invent outputs.\n`;
  const run = await runCodex({ taskRoot: root, prompt, label: 'preflight-default-240s', timeoutMs: 240000 });
  const events = [];
  let malformed = false;
  for (const line of run.stdout.split('\n').filter(Boolean)) {
    try { events.push(JSON.parse(line)); } catch { malformed = true; }
  }
  const calls = events.filter(event => event.type === 'item.completed' && event.item?.type === 'command_execution').map(event => {
    let result = null;
    try { result = JSON.parse(event.item.aggregated_output); } catch { /* A non-JSON tool result fails acceptance. */ }
    return { command: event.item.command, exitCode: event.item.exit_code, result };
  });
  const accepted = run.exitCode === 0 && run.issue === null && !malformed && acceptCodexPreflightCalls(calls, commands);
  const reportPath = new URL('../docs/reports/m4-harness-codex-preflight.json', import.meta.url);
  let previousAttempts = [];
  try {
    const previous = JSON.parse(await readFile(reportPath, 'utf8'));
    previousAttempts = [...(previous.previousAttempts ?? []), {
      accepted: previous.accepted, durationMs: previous.durationMs, codexExitCode: previous.codexExitCode,
      codexSignal: previous.codexSignal, issue: previous.issue, logs: previous.logs,
    }];
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const report = { schemaVersion: 1, product: 'Codex CLI', version: '0.167.0-alpha.3.2',
    phase: 'preflight', accepted, startedAt: run.startedAt, durationMs: run.durationMs,
    codexExitCode: run.exitCode, codexSignal: run.signal, issue: run.issue, malformed,
    isolation: { ephemeral: true, ignoredUserConfig: true, ignoredExecRules: true,
      commandNetwork: 'disabled', fileAccess: ['minimal-runtime-read', 'task-root-write', 'node-runtime-read'],
      commandEnvironment: 'explicit-test-home-path-tmpdir', inheritedProductionSecrets: false,
      modelTransport: 'default-with-standard-https-fallback', provider: 'unchanged-built-in', timeoutMs: 240000 },
    calls, logs: run.paths, previousAttempts,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ accepted, codexExitCode: run.exitCode, issue: run.issue, durationMs: run.durationMs,
    calls: calls.map(call => ({ exitCode: call.exitCode, operation: call.result?.envelope?.operation, error: call.result?.envelope?.error?.code })), logs: run.paths }));
  return accepted;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('An explicit task directory is required.');
  process.exitCode = await preflight(process.argv[2]) ? 0 : 1;
}
