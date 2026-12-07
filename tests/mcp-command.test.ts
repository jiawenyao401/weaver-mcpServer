import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function run(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    encoding: 'utf8', input: '', timeout: 10000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
}

test('MCP stdio exposes offline help without credentials or a server session', () => {
  const result = run(['mcp', 'serve', '--help']);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /--stdio/);
  assert.match(result.stdout, /--tools/);
  assert.match(result.stdout, /--download-root/);
});

test('MCP startup validates explicit download roots separately from read access', () => {
  const tool = ['--tools', 'oa.file.download'];
  const hidden = run(['mcp', 'serve', '--stdio', ...tool]);
  assert.equal(hidden.status, 2);
  assert.match(hidden.stderr, /^MCP_TOOL_SELECTION_INVALID:/);
  const denied = run(['mcp', 'serve', '--stdio', '--download-root', 'invalid-relative-path', ...tool]);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /^DOWNLOAD_ROOT_INVALID:/);
  assert.doesNotMatch(denied.stderr, /invalid-relative-path/);
});

test('MCP startup rejects competing I/O flags without emitting a CLI envelope or input values', () => {
  for (const args of [[], ['--format', 'json'], ['--input', '-'], ['--json', '{"secret":"MCP_PRIVATE_INPUT"}'],
    ['--output', 'MCP_PRIVATE_INPUT'], ['--unknown=MCP_PRIVATE_INPUT']]) {
    const result = run(['mcp', 'serve', ...(args.length ? ['--stdio', ...args] : [])]);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^(MCP_OPTIONS_INVALID|INVALID_ARGUMENT):/);
    assert.doesNotMatch(result.stderr, /MCP_PRIVATE_INPUT/);
  }
});

test('MCP startup validates its per-call deadline before starting transport', () => {
  for (const value of ['0', '300001', 'invalid']) {
    const result = run(['mcp', 'serve', '--stdio', '--timeout', value]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^INVALID_TIMEOUT:/);
  }
});
