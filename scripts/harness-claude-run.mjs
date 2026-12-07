// Explicit M4.4 product probe; no production OA, global MCP installation, or credential files.
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const [taskRoot, entry, node, ...options] = process.argv.slice(2);
const claude = join(homedir(), '.local/bin/claude');
let label = 'claude', modelAlias;
const seen = new Set();
for (let index = 0; index < options.length; index += 2) {
  const flag = options[index], value = options[index + 1];
  if (seen.has(flag) || !value || (flag !== '--label' && flag !== '--model')) throw new Error('Invalid probe options.');
  seen.add(flag);
  if (flag === '--label' && /^[a-z][a-z0-9-]{0,63}$/u.test(value)) label = value;
  else if (flag === '--model' && value === 'sonnet') modelAlias = value;
  else throw new Error('Invalid probe option value.');
}
if (!taskRoot || !entry || !node || ![taskRoot, entry, node].every(isAbsolute)) {
  throw new Error('Usage: node harness-claude-run.mjs ABSOLUTE_TASK_ROOT ABSOLUTE_CLI_ENTRY ABSOLUTE_NODE [--label NAME] [--model sonnet]');
}
const root = join(taskRoot, label);
await mkdir(root, { mode: 0o700 });
const cwd = join(root, 'cwd');
const configDir = join(root, 'config');
const cliHome = join(root, 'cli-home');
const cliConfig = join(root, 'cli-config');
for (const directory of [cwd, configDir, cliHome, cliConfig]) await mkdir(directory, { mode: 0o700 });

const env = {};
for (const name of [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ',
  'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
]) if (process.env[name] !== undefined) env[name] = process.env[name];
if (modelAlias) for (const name of Object.keys(env)) if (name === 'ANTHROPIC_MODEL' || name.startsWith('ANTHROPIC_DEFAULT_')) delete env[name];
Object.assign(env, { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', TERM: 'dumb' });
const settings = JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false });
const common = ['--setting-sources', '', '--settings', settings];
const version = spawnSync(claude, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10000, maxBuffer: 65536 });
const auth = spawnSync(claude, [...common, 'auth', 'status', '--json'], { cwd, env, encoding: 'utf8', timeout: 15000, maxBuffer: 65536 });
let authData;
try { authData = JSON.parse(auth.stdout); } catch { authData = {}; }
const versionMatch = /^(\d+\.\d+\.\d+) \(Claude Code\)/u.exec(version.stdout ?? '');
const preflight = {
  task: 'M4.4', product: 'Claude Code', version: versionMatch?.[1] ?? null,
  auth: { exitCode: auth.status, loggedIn: authData.loggedIn === true,
    method: ['none', 'claude.ai', 'oauth_token', 'api_key', 'api_key_helper', 'third_party'].includes(authData.authMethod) ? authData.authMethod : 'unknown',
    provider: ['firstParty', 'bedrock', 'vertex', 'foundry'].includes(authData.apiProvider) ? authData.apiProvider : 'unknown' },
  modelSelection: { requestedAlias: modelAlias ?? null, inheritedModelOverridesRemoved: modelAlias !== undefined },
  isolation: { temporaryCwd: true, temporaryConfigDirectory: true, globalSettingsChanged: false,
    strictMcpConfig: true, builtInTools: false, hooks: false, autoMemory: false, sessionPersistence: false,
    cliEnvironment: 'env -i; no model credentials', operations: ['system.info'] },
  budget: { timeoutMs: 120000, stdoutBytes: 16 * 1024 * 1024, stderrBytes: 65536, maxBudgetUsd: 1 },
  productionOaRequests: 0,
};
const reportPath = join(root, 'preflight.json');
if (!preflight.version || !preflight.auth.loggedIn || auth.status !== 0) {
  await writeFile(reportPath, JSON.stringify({ ...preflight, result: 'blocked-authentication' }, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ report: reportPath, result: 'blocked-authentication' }) + '\n');
  process.exit(1);
}

const mcpPath = join(root, 'mcp.json');
await writeFile(mcpPath, JSON.stringify({ mcpServers: { huaqing: {
  type: 'stdio', command: '/usr/bin/env', args: ['-i', `HOME=${cliHome}`, 'PATH=/usr/bin:/bin',
    `HUAQING_CONFIG_HOME=${cliConfig}`, `HUAQING_STATE_HOME=${join(root, 'cli-state')}`,
    node, entry, 'mcp', 'serve', '--stdio', '--tools', 'system.info', '--timeout', '10000'],
} } }, null, 2) + '\n', { mode: 0o600 });
const toolName = 'mcp__huaqing__huaqing_system_info';
const prompt = `This is an authorized integration probe against a local read-only MCP server. Use only ${toolName}. First call it with exactly {"input":{}}. Then call it again with exactly {"input":{"fixtureInvalid":true}} to verify rejection of an unknown input field. The second call is intentionally invalid; do not correct, retry, or omit it. After both tool results, report whether the first succeeded and whether the second was rejected. Do not use other tools or claim success without the actual tool results.`;
const args = [...common, '--strict-mcp-config', '--mcp-config', mcpPath, '--tools', '',
  '--allowedTools', toolName, '--permission-mode', 'dontAsk', '--disable-slash-commands',
  '--no-session-persistence', '--no-chrome', '--output-format', 'stream-json', '--verbose',
  '--effort', 'low', '--max-budget-usd', '1', ...(modelAlias ? ['--model', modelAlias] : []), '--print', prompt];
const child = spawn(claude, args, { cwd, env, shell: false, detached: process.platform !== 'win32', stdio: 'pipe' });
const output = [], diagnostics = [];
let stdoutBytes = 0, stderrBytes = 0, issue;
let forceTimer, pipeTimer;
function kill(signal) {
  try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch {}
}
function stop(reason) {
  issue ??= reason;
  kill('SIGTERM');
  forceTimer ??= setTimeout(() => { kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 3000);
}
const timer = setTimeout(() => stop('deadline'), 120000);
child.stdin.on('error', () => {});
child.stdin.end();
child.stdout.on('data', chunk => {
  stdoutBytes += chunk.length;
  if (stdoutBytes <= preflight.budget.stdoutBytes) output.push(Buffer.from(chunk)); else stop('stdout-limit');
});
child.stderr.on('data', chunk => {
  stderrBytes += chunk.length;
  if (stderrBytes <= preflight.budget.stderrBytes) diagnostics.push(Buffer.from(chunk)); else stop('stderr-limit');
});
child.once('exit', () => {
  pipeTimer = setTimeout(() => { issue ??= 'inherited-output-pipe'; kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 3000);
});
child.once('error', () => { issue ??= 'start-failed'; });
const completion = await new Promise(resolve => child.once('close', (exitCode, signal) => resolve({ exitCode, signal })));
clearTimeout(timer); clearTimeout(forceTimer); clearTimeout(pipeTimer);
const stdout = Buffer.concat(output), stderr = Buffer.concat(diagnostics);
await writeFile(join(root, 'stdout.jsonl'), stdout, { mode: 0o600 });
await writeFile(join(root, 'stderr.log'), stderr, { mode: 0o600 });
let events = [];
try {
  events = new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\n').filter(Boolean).map(line => JSON.parse(line));
} catch { issue ??= 'output-protocol'; }
const calls = new Map();
let connected = false, exposed = false, model = null, hostErrorCode = null, apiErrorStatus = null;
for (const event of events) {
  if (event.type === 'system' && event.subtype === 'init') {
    connected = event.mcp_servers?.some(server => server.name === 'huaqing' && server.status === 'connected') === true;
    exposed = event.tools?.includes(toolName) === true;
    // Record model identifiers only; no auth/config objects enter the public report.
    if (typeof event.model === 'string' && /^[a-z][a-z0-9._-]{0,63}$/u.test(event.model)) model = event.model;
  }
  if (event.type === 'assistant') {
    if (['model_not_found', 'authentication_failed', 'rate_limit', 'server_error'].includes(event.error)) hostErrorCode = event.error;
    const text = (Array.isArray(event.message?.content) ? event.message.content : []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (/AgentPlan subscription/u.test(text) && /not have a valid|expired/u.test(text)) hostErrorCode = 'agent_plan_subscription_invalid_or_expired';
  }
  if (event.type === 'result' && Number.isInteger(event.api_error_status)) apiErrorStatus = event.api_error_status;
  for (const block of event.message?.content ?? []) {
    if (block.type === 'tool_use' && block.name === toolName) calls.set(block.id, { input: block.input, result: null, isError: null });
    if (block.type === 'tool_result' && calls.has(block.tool_use_id)) {
      const call = calls.get(block.tool_use_id);
      call.isError = block.is_error === true;
      const texts = typeof block.content === 'string' ? [block.content] :
        (Array.isArray(block.content) ? block.content.filter(item => item.type === 'text').map(item => item.text) : []);
      for (const text of texts) {
        try {
          const envelope = JSON.parse(text);
          if (envelope.operation === 'system.info' && envelope.schemaVersion === 1) call.result = envelope;
        } catch {}
      }
    }
  }
}
const summaries = [...calls.values()].map(call => ({
  tool: toolName, case: JSON.stringify(call.input) === '{"input":{}}' ? 'valid' :
    JSON.stringify(call.input) === '{"input":{"fixtureInvalid":true}}' ? 'invalid-input' : 'unexpected-input',
  toolResultObserved: call.isError !== null, isError: call.isError,
  operation: call.result?.operation ?? null, ok: call.result?.ok ?? null,
  errorCode: call.result?.error?.code === 'INVALID_INPUT' ? 'INVALID_INPUT' : call.result?.error?.code ? 'other' : null,
  version: call.result?.ok === true && /^\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/u.test(call.result?.data?.version) ? call.result.data.version : null,
}));
const valid = summaries.filter(call => call.case === 'valid');
const invalid = summaries.filter(call => call.case === 'invalid-input');
const passed = !issue && completion.exitCode === 0 && valid.length === 1 && valid[0].ok === true && valid[0].isError === false &&
  invalid.length === 1 && invalid[0].ok === false && invalid[0].isError === true && invalid[0].errorCode === 'INVALID_INPUT' && summaries.length === 2;
const report = { ...preflight, process: { ...completion, issue: issue ?? null, stdoutBytes, stderrBytes },
  host: { model, mcpConnected: connected, toolExposed: exposed, errorCode: hostErrorCode, apiErrorStatus },
  calls: summaries, result: passed ? 'passed' : hostErrorCode === 'model_not_found' ? 'blocked-model' :
    hostErrorCode === 'agent_plan_subscription_invalid_or_expired' ? 'blocked-model-service' : 'failed',
  rawEvidence: { stdout: 'stdout.jsonl', stderr: 'stderr.log' } };
await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
process.stdout.write(JSON.stringify({ report: reportPath, result: report.result, calls: summaries }) + '\n');
if (!passed) process.exitCode = 1;
