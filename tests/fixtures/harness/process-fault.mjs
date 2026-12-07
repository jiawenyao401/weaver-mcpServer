import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const mode = process.env.HARNESS_FAULT;
const success = {
  schemaVersion: 1, ok: true, operation: 'system.info', data: {}, error: null,
  meta: { requestId: 'fault-fixture-request', status: 'complete' }, warnings: [],
};
const output = value => process.stdout.write(JSON.stringify(value) + '\n');

if (mode === 'ignore-term') {
  process.on('SIGTERM', () => {});
  writeFileSync(process.env.HARNESS_READY_FILE, 'ready');
  setInterval(() => {}, 1000);
} else if (mode === 'inherited-pipe') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 'inherit', 'inherit'] });
  child.unref();
  process.stdout.write(JSON.stringify(success) + '\n', () => process.exit(0));
} else if (mode === 'stdout-limit') {
  process.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1, 120));
} else if (mode === 'stderr-limit') {
  output(success);
  process.stderr.write(Buffer.alloc(64 * 1024 + 1, 120));
} else if (mode === 'invalid-utf8') {
  process.stdout.write(Buffer.from([0xff, 0xfe]));
} else if (mode === 'malformed') {
  process.stderr.write(process.env.HARNESS_MARKER ?? '');
  process.stdout.write('{invalid');
} else if (mode === 'multiple') {
  output(success);
  output(success);
} else if (mode === 'operation') {
  output({ ...success, operation: 'unexpected.operation' });
} else if (mode === 'version') {
  output({ ...success, schemaVersion: 2 });
} else if (mode === 'exit') {
  output(success);
  process.exitCode = 2;
} else if (mode === 'status') {
  output({ ...success, meta: { ...success.meta, status: 'uncertain' } });
} else if (mode === 'uncertain-retry') {
  output({ ...success, ok: false, data: null,
    error: { code: 'FIXTURE_UNCERTAIN', message: 'Synthetic uncertain result.', retryable: true },
    meta: { ...success.meta, status: 'uncertain' } });
  process.exitCode = 11;
} else if (mode === 'stdin-close') {
  process.stdin.destroy();
  const error = {
    ...success, ok: false, data: null, error: { code: 'FIXTURE_INPUT_ERROR', message: 'Synthetic input failure.', retryable: false },
    meta: { ...success.meta, status: 'failed' },
  };
  process.stdout.write(JSON.stringify(error) + '\n', () => process.exit(2));
} else if (mode === 'signal') {
  process.kill(process.pid, 'SIGKILL');
}
