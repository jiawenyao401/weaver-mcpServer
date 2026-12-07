// Run against an installed package, including on an offline Linux host:
// node mcp-installed-smoke.mjs /absolute/node_modules/@huaqing/cli/dist/cli.js [expectedVersion]
// This probe uses only Node builtins and synthetic system.info calls. It never loads user config.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const entry = process.argv[2];
const expectedVersion = process.argv[3];
assert.ok(typeof entry === 'string' && isAbsolute(entry), 'An absolute installed CLI entry is required.');
assert.ok(process.argv.length <= 4, 'Unexpected smoke arguments.');
const home = await mkdtemp(join(tmpdir(), 'huaqing-installed-mcp-'));
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
  HOME: home, USERPROFILE: home,
  HUAQING_CONFIG_HOME: join(home, 'config'), HUAQING_STATE_HOME: join(home, 'state'),
};
const checks = [];
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function launch(extraArgs = []) {
  const child = spawn(process.execPath, [entry, 'mcp', 'serve', '--stdio', ...extraArgs], {
    cwd: home, env, shell: false, stdio: 'pipe',
  });
  let closed = false;
  let failure;
  let nextId = 1;
  let output = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stderrChunks = [];
  const pending = new Map();
  let rejectFailure;
  const failed = new Promise((resolve, reject) => { rejectFailure = reject; });
  // Failures can arrive between requests; retain them without an unhandled rejection.
  void failed.catch(() => {});
  function fail(message) {
    failure ??= new Error(message);
    rejectFailure(failure);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(failure); }
    pending.clear();
    if (!closed) child.kill('SIGKILL');
  }
  const watchdog = setTimeout(() => fail('The installed MCP process exceeded its total smoke budget.'), 15000);
  const completion = new Promise(resolve => {
    child.once('error', () => fail('The installed MCP process could not start.'));
    child.once('close', (code, signal) => {
      closed = true;
      clearTimeout(watchdog);
      if (output.length) fail('MCP stdout ended with an incomplete frame.');
      if (pending.size) fail('The installed MCP process exited before replying.');
      resolve({ code, signal });
    });
  });
  child.stdout.on('data', chunk => {
    if (failure) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > 1024 * 1024) { fail('MCP stdout exceeded its 1 MiB smoke limit.'); return; }
    output = Buffer.concat([output, chunk]);
    let newline;
    while ((newline = output.indexOf(10)) !== -1) {
      const line = output.subarray(0, newline);
      output = output.subarray(newline + 1);
      try {
        const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
        assert.ok(object(message) && message.jsonrpc === '2.0');
        // Accept protocol notifications, but never a CLI envelope or unsolicited response.
        if (!Object.hasOwn(message, 'id')) {
          assert.equal(typeof message.method, 'string');
          assert.ok(!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error'));
          continue;
        }
        const request = pending.get(message.id);
        assert.ok(request && Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'));
        pending.delete(message.id);
        clearTimeout(request.timer);
        request.resolve(message);
      } catch { fail('MCP stdout contained an invalid or unexpected protocol frame.'); return; }
    }
  });
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes > 64 * 1024) { fail('MCP stderr exceeded its 64 KiB smoke limit.'); return; }
    stderrChunks.push(chunk);
  });
  child.stdin.on('error', () => fail('The installed MCP input pipe closed unexpectedly.'));
  for (const stream of [child.stdout, child.stderr]) stream.on('error', () => fail('An installed MCP output pipe failed.'));

  function send(message) {
    if (failure) throw failure;
    assert.ok(!closed && !child.stdin.writableEnded, 'The installed MCP process is closed.');
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail('An installed MCP response exceeded its 5 second budget.'), 5000);
      pending.set(id, { resolve, reject, timer });
      try { send({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  async function finish(code = 0) {
    child.stdin.end();
    const result = await Promise.race([completion, failed]);
    if (failure) throw failure;
    assert.equal(result.code, code, 'Unexpected installed MCP exit code.');
    assert.equal(result.signal, null, 'Installed MCP was terminated by a signal.');
    if (code === 0) assert.equal(stderrBytes, 0, 'A successful installed MCP session wrote stderr.');
    else {
      assert.equal(stdoutBytes, 0, 'Rejected MCP startup wrote to protocol stdout.');
      assert.match(Buffer.concat(stderrChunks).toString('utf8'), /^[A-Z][A-Z0-9_]*: /);
    }
  }
  async function dispose() {
    clearTimeout(watchdog);
    for (const request of pending.values()) clearTimeout(request.timer);
    if (closed) return;
    child.kill('SIGKILL');
    let guard;
    await Promise.race([completion, new Promise(resolve => { guard = setTimeout(resolve, 2000); })]);
    clearTimeout(guard);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
  }
  return { request, send, finish, dispose };
}

function resultOf(message) {
  assert.ok(!Object.hasOwn(message, 'error') && object(message.result), 'MCP request returned a protocol error.');
  return message.result;
}

function envelopeOf(result, exitCode, operation = 'system.info') {
  assert.equal(result.isError, exitCode !== 0);
  assert.equal(result._meta?.['huaqing/exitCode'], exitCode);
  const envelope = result.structuredContent;
  assert.ok(object(envelope), 'MCP structuredContent must contain the CLI envelope.');
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.operation, operation);
  assert.equal(envelope.ok, exitCode === 0);
  assert.equal(typeof envelope.meta?.requestId, 'string');
  assert.ok(envelope.meta.requestId.length > 0);
  assert.equal(envelope.meta.status, exitCode === 0 ? 'complete' : 'failed');
  assert.ok(Array.isArray(envelope.warnings));
  assert.ok(Array.isArray(result.content) && result.content.length === 1);
  assert.equal(result.content[0].type, 'text');
  assert.deepEqual(JSON.parse(result.content[0].text), envelope);
  if (exitCode === 0) assert.equal(envelope.error, null);
  else {
    assert.equal(envelope.data, null);
    assert.equal(envelope.error?.code, 'INVALID_INPUT');
    assert.equal(envelope.error.retryable, false);
  }
  return envelope;
}

let version;
try {
  for (const protocol of ['2026-07-28', '2025-11-25']) {
    const modern = protocol === '2026-07-28';
    const session = launch(modern ? [] : ['--tools=system.info']);
    const request = (method, params = {}) => session.request(method, modern ? { ...params, _meta: modernMeta } : params);
    try {
      const hello = resultOf(await request(modern ? 'server/discover' : 'initialize', modern ? {} : {
        protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'huaqing-installed-smoke', version: '1' },
      }));
      assert.ok(object(hello.capabilities?.tools));
      const serverInfo = modern ? hello._meta?.['io.modelcontextprotocol/serverInfo'] : hello.serverInfo;
      assert.equal(typeof serverInfo?.name, 'string');
      if (modern) assert.ok(hello.supportedVersions?.includes(protocol));
      else {
        assert.equal(hello.protocolVersion, protocol);
        session.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      }
      checks.push(`installed MCP ${protocol}: ${modern ? 'server/discover' : 'initialize/initialized'} succeeds`);

      const listed = resultOf(await request('tools/list'));
      assert.ok(Array.isArray(listed.tools));
      assert.deepEqual(listed.tools.map(tool => tool.name), modern ? ['huaqing_oa_city_search', 'huaqing_system_info'] : ['huaqing_system_info']);
      assert.equal(listed.tools[0].inputSchema?.type, 'object');
      assert.ok(listed.tools[0].inputSchema?.required?.includes('input'));
      assert.equal(listed.tools[0].annotations?.readOnlyHint, true);
      checks.push(`installed MCP ${protocol}: local tools follow configuration independence and the explicit tool allowlist`);
      if (modern) {
        const city = envelopeOf(resultOf(await request('tools/call', { name: 'huaqing_oa_city_search', arguments: { input: { query: '四川省 成都市' } } })), 0, 'oa.city.search');
        assert.equal(city.data.matchedCount, 1); assert.equal(city.data.items[0].content, '中国/四川省/成都市');
        checks.push('installed MCP city search works without OA credentials, network or a legacy runtime');
      }

      const info = envelopeOf(resultOf(await request('tools/call', {
        name: 'huaqing_system_info', arguments: { input: {}, execution: { timeoutMs: 1000 } },
      })), 0);
      assert.equal(info.data.node, process.version);
      assert.equal(typeof info.data.version, 'string');
      if (expectedVersion !== undefined) assert.equal(info.data.version, expectedVersion);
      if (version !== undefined) assert.equal(info.data.version, version);
      version = info.data.version;
      checks.push(`installed MCP ${protocol}: call preserves the complete CLI envelope, JSON text and exit code 0`);

      for (const args of [{ input: { unexpected: true } }, { input: {}, execution: { timeoutMs: 0 } }]) {
        envelopeOf(resultOf(await request('tools/call', { name: 'huaqing_system_info', arguments: args })), 2);
      }
      checks.push(`installed MCP ${protocol}: business and execution schema errors remain isError with exit code 2`);
      for (const name of ['huaqing_auth_login', 'huaqing_auth_logout', 'huaqing_profile_use', 'huaqing_oa_identity_verify']) {
        const denied = await request('tools/call', { name, arguments: { input: {} } });
        assert.ok(!Object.hasOwn(denied, 'result'));
        assert.equal(denied.error?.code, -32602);
      }
      checks.push(`installed MCP ${protocol}: hidden authentication, profile and identity writes cannot be called`);
      await session.finish();
      checks.push(`installed MCP ${protocol}: stdout contains only JSON-RPC and stdin EOF exits 0`);
    } finally { await session.dispose(); }
  }
  const denied = launch(['--tools=auth.login']);
  try { await denied.finish(2); }
  finally { await denied.dispose(); }
  checks.push('installed MCP rejects a write tool allowlist at startup without writing protocol stdout');
  console.log(JSON.stringify({ version, platform: process.platform, arch: process.arch, node: process.version,
    checks, result: 'passed' }, null, 2));
} finally {
  await rm(home, { recursive: true, force: true });
}
