import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const archive = process.argv[2];
assert.ok(archive && isAbsolute(archive) && (await lstat(archive)).isFile(),
  'Usage: node scripts/oa-service-package-smoke.mjs ABSOLUTE_PACKAGE_ARCHIVE');
const run = promisify(execFile);
const { stdout } = await run('tar', ['-tzf', archive], { maxBuffer: 4 * 1024 * 1024 });
const entries = new Set(stdout.trim().split('\n'));
for (const file of ['package/package.json', 'package/npm-shrinkwrap.json', 'package/README.md',
  'package/dist/service/main.js', 'package/dist/mcp-server/operations.js', 'package/dist/providers/oa/session.js',
  'package/dist/runtime/import-legacy-oa-ledger.js']) assert.ok(entries.has(file), `Missing package entry ${file}`);
for (const file of entries) {
  assert.ok(file.startsWith('package/'));
  assert.ok(!/(?:^|\/)(?:node_modules|tests|agentos|qcc)(?:\/|$)/.test(file));
  assert.notEqual(file, 'package/dist/cli.js');
  assert.notEqual(file, 'package/dist/mcp-server/server.js');
}
const { stdout: manifestText } = await run('tar', ['-xOzf', archive, 'package/package.json'], { maxBuffer: 64 * 1024 });
const manifest = JSON.parse(manifestText);
assert.equal(manifest.name, '@huaqing/oa-mcp-server');
assert.equal(manifest.bin, undefined);
assert.equal(manifest.scripts.start, 'node dist/service/main.js');
const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
console.log(JSON.stringify({ schemaVersion: 1, sha256, entries: entries.size, version: manifest.version, ok: true }));
