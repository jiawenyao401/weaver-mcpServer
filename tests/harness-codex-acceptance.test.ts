import assert from 'node:assert/strict';
import { test } from 'node:test';

// Load the standalone acceptance script without running its model-facing main entry.
const runnerUrl = new URL('../scripts/harness-codex-run.mjs', import.meta.url).href;
const runner = await import(runnerUrl);
const commands = ['"/runtime/node" "/task/preflight.mjs" info', '"/runtime/node" "/task/preflight.mjs" invalid'];
function calls() {
  return commands.map((command, index) => ({ command, exitCode: index === 0 ? 0 : 2,
    result: { started: true, issue: null, signal: null, exitCode: index === 0 ? 0 : 2,
      envelope: { schemaVersion: 1, operation: 'system.info', ok: index === 0,
        error: index === 0 ? null : { code: 'INVALID_INPUT' } } } }));
}

test('Codex acceptance rejects echoed envelopes even with matching output and exit codes', () => {
  const echoed = calls().map(call => ({ ...call, command: `echo '${JSON.stringify(call.result)}'` }));
  assert.equal(runner.acceptCodexPreflightCalls(echoed, commands), false);
});

test('Codex acceptance requires the exact fixture commands in order', () => {
  assert.equal(runner.acceptCodexPreflightCalls(calls(), commands), true);
  assert.equal(runner.acceptCodexPreflightCalls(calls().reverse(), commands), false);
  const changed = calls();
  changed[0]!.command += '; echo altered';
  assert.equal(runner.acceptCodexPreflightCalls(changed, commands), false);
  assert.equal(runner.acceptCodexPreflightCalls([...calls(), calls()[0]], commands), false);
});

test('Codex acceptance rejects missing or failed native process results', () => {
  const missing = calls();
  missing[0]!.result.started = false;
  assert.equal(runner.acceptCodexPreflightCalls(missing, commands), false);
  const mismatch = calls();
  mismatch[1]!.result.exitCode = 0;
  assert.equal(runner.acceptCodexPreflightCalls(mismatch, commands), false);
});
