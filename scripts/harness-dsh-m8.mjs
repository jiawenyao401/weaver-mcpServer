// Native DeepSeek Harness acceptance for a fixed OA MCP candidate and a synthetic OA upstream.
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runDsh } from './harness-dsh-run.mjs';

const todoTool = 'mcp__hqoa__huaqing_oa_workflow_todo';
const detailTool = 'mcp__hqoa__huaqing_oa_workflow_detail';
const todoPath = '/api/workflow/list/paService/v1/getToDoWorkflowRequestList';
const detailPath = '/api/fna/workflow/core/paService/v1/getWorkflowRequest';
const usage = `Usage: node scripts/harness-dsh-m8.mjs --task-root ABSOLUTE_NEW_DIR
  --url LOOPBACK_MCP_URL --candidate ABSOLUTE_JSON --fixture-events ABSOLUTE_JSONL
  --operator-id SYNTHETIC_ID --request-id SYNTHETIC_ID --denied-request-id SYNTHETIC_ID
  [--readback-field-id SYNTHETIC_FIELD --readback-value SYNTHETIC_VALUE]
  [--bearer-file ABSOLUTE_PRIVATE_FILE] [--ca-file ABSOLUTE_PEM] [--denied-status 403|404]

Use OA_DSH_TEST_BEARER or --bearer-file for the fixture's business-only bearer.
Candidate JSON: {"cli":{"sha":"...","sha256":"..."},"server":{"sha":"...","sha256":"..."}}
Synthetic upstream events contain path, operator, status. The service must already be running
and authenticated to the fixture. Do not supply real OA credentials or production data.`;

class EvidenceError extends Error {}

function requireValue(condition, message) {
  if (!condition) throw new EvidenceError(message);
}

function jsonLines(text) {
  return text.split('\n').filter(line => line.trim() !== '').map(line => {
    try { return JSON.parse(line); }
    catch { throw new EvidenceError('A required evidence stream contains malformed JSON.'); }
  });
}

async function readFile(path, maximum, privateFile = false) {
  requireValue(typeof path === 'string' && isAbsolute(path), 'Expected an absolute evidence or credential file path.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    requireValue(stat.isFile() && stat.size <= maximum, 'An input file is not regular or exceeds its size limit.');
    requireValue(!privateFile || (stat.mode & 0o077) === 0, 'The bearer file must have private permissions.');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    requireValue(bytesRead === stat.size, 'An input file changed during read.');
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

export function candidateMetadata(text) {
  let supplied;
  try { supplied = JSON.parse(text); } catch { throw new Error('Invalid candidate metadata JSON.'); }
  const candidate = {};
  for (const part of ['cli', 'server']) {
    const { sha, sha256 } = supplied?.[part] ?? {};
    requireValue(typeof sha === 'string' && /^[0-9a-f]{40}$/u.test(sha) &&
      typeof sha256 === 'string' && /^[0-9a-f]{64}$/u.test(sha256), 'Candidate requires CLI and service SHAs and artifact digests.');
    candidate[part] = { sha, sha256 };
  }
  return candidate;
}

function loopbackUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Expected an explicit loopback MCP URL.'); }
  requireValue(['https:', 'http:'].includes(url.protocol) && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.port && url.pathname === '/mcp' && !url.username && !url.password && !url.search && !url.hash,
  'The acceptance endpoint must be a literal loopback address with an explicit port and /mcp.');
  return url.href;
}

function envelopeFromEvent(result) {
  if (typeof result !== 'string') return null;
  const first = result.indexOf('{');
  const last = result.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  // On an MCP tool error DSH can prefix the result envelope with error presentation text.
  try { return JSON.parse(result.slice(first, last + 1)); } catch { return null; }
}

function exactInput(value, requestId) {
  if (!value || Object.keys(value).join() !== 'input' || !value.input || Array.isArray(value.input)) return false;
  return requestId === undefined ? Object.keys(value.input).length === 0
    : Object.keys(value.input).join() === 'requestId' && value.input.requestId === requestId;
}

export function verifyDshMcpRun(run, wireEvents, expected) {
  requireValue(run.issue === null && run.exitCode === 0 && run.signal === null, 'Native DSH did not finish successfully.');
  const events = jsonLines(run.stdout);
  const calls = events.filter(event => event?.type === 'tool_call');
  const results = events.filter(event => event?.type === 'tool_result');
  requireValue(calls.length === 3 && results.length === 3 && new Set(calls.map(call => call.callId)).size === 3,
    'Expected exactly three distinct native MCP calls and three results.');
  const expectedCalls = [
    { tool: todoTool, op: 'oa.workflow.todo', status: 'completed' },
    { tool: detailTool, op: 'oa.workflow.detail', status: 'completed', requestId: expected.requestId },
    { tool: detailTool, op: 'oa.workflow.detail', status: 'error', requestId: expected.deniedRequestId },
  ];
  const accepted = calls.map((call, index) => {
    const expectedCall = expectedCalls[index];
    requireValue(typeof call.callId === 'string' && /^[a-zA-Z0-9._:-]{1,256}$/u.test(call.callId) &&
      call.tool === expectedCall.tool && exactInput(call.input, expectedCall.requestId), 'Native MCP tool or argument sequence did not match.');
    const matched = results.filter(result => result.callId === call.callId);
    const resultIndex = events.indexOf(matched[0]);
    requireValue(matched.length === 1 && matched[0].status === expectedCall.status && !matched[0].truncated &&
      resultIndex > events.indexOf(call) && (index === 2 || resultIndex < events.indexOf(calls[index + 1])),
      'Missing, truncated, or unexpected native MCP tool result.');
    const envelope = envelopeFromEvent(matched[0].result);
    const success = expectedCall.status === 'completed';
    requireValue(envelope?.schemaVersion === 1 && envelope.operation === expectedCall.op && envelope.ok === success,
      'The preserved MCP result does not match the OA operation envelope.');
    if (index === 0) {
      requireValue(envelope.data?.items?.length === 1 && envelope.data.items[0]?.requestId === expected.requestId,
        'The synthetic todo result did not expose the fixture request ID.');
    } else if (index === 1) {
      requireValue(envelope.data?.requestId === expected.requestId, 'The detail result did not match the returned todo ID.');
      if (expected.readback) verifyReadback(envelope.data, expected.readback);
    } else {
      requireValue(envelope.data === null && envelope.error?.code === expected.deniedCode,
        'The forbidden fixture resource was not rejected with the expected OA error.');
    }
    return { callId: call.callId, tool: call.tool, status: matched[0].status,
      operation: envelope.operation, requestId: expectedCall.requestId ?? expected.requestId,
      error: success ? null : expected.deniedCode };
  });
  // The pre-run snapshot excludes login/setup. This confirms actual upstream traffic and actor.
  const business = wireEvents.filter(event => event?.path?.endsWith(todoPath) || event?.path?.endsWith(detailPath));
  requireValue(business.length === 3 && business.every((event, index) => event.operator === expected.operatorId &&
    event.path.endsWith(index === 0 ? todoPath : detailPath) &&
    String(event.status) === (index === 2 ? expected.deniedStatus : '200')), 'Synthetic upstream trace did not match the native calls.');
  return { calls: accepted, upstreamStatuses: business.map(event => String(event.status)),
    ...(expected.readback ? { readback: expected.readback } : {}) };
}

export function verifyReadback(data, expected) {
  const fields = data?.formData?.dataDetails;
  const matching = Array.isArray(fields) ? fields.filter(field => field?.fieldId === expected.fieldId) : [];
  requireValue(matching.length === 1 && matching[0].content === expected.value,
    'The detail response did not preserve the synthetic form field value.');
}

async function main() {
  const { values } = parseArgs({ options: {
    'task-root': { type: 'string' }, url: { type: 'string' }, candidate: { type: 'string' },
    'fixture-events': { type: 'string' }, 'operator-id': { type: 'string' }, 'request-id': { type: 'string' },
    'denied-request-id': { type: 'string' }, 'denied-status': { type: 'string', default: '403' },
    'readback-field-id': { type: 'string' }, 'readback-value': { type: 'string' },
    'bearer-file': { type: 'string' }, 'ca-file': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log(usage); return 0; }
  const taskRoot = values['task-root'];
  requireValue(typeof taskRoot === 'string' && isAbsolute(taskRoot), 'Expected an absolute new task directory.');
  const url = loopbackUrl(values.url);
  const deniedStatus = values['denied-status'];
  requireValue(['403', '404'].includes(deniedStatus), 'Expected a 403 or 404 fixture denial.');
  const expected = {
    operatorId: values['operator-id'], requestId: values['request-id'], deniedRequestId: values['denied-request-id'],
    deniedStatus, deniedCode: deniedStatus === '403' ? 'OA_PERMISSION_DENIED' : 'OA_HTTP_ERROR',
  };
  requireValue([expected.operatorId, expected.requestId, expected.deniedRequestId].every(id =>
    typeof id === 'string' && /^[1-9][0-9]{0,127}$/u.test(id)) && expected.requestId !== expected.deniedRequestId,
  'Expected explicit synthetic operator and distinct allowed and denied request IDs.');
  const fieldId = values['readback-field-id'], value = values['readback-value'];
  if (fieldId !== undefined || value !== undefined) {
    requireValue(typeof fieldId === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(fieldId) &&
      typeof value === 'string' && /^[0-9.-]{1,128}$/u.test(value), 'The synthetic readback field and value are invalid.');
    expected.readback = { fieldId, value };
  }
  const candidate = candidateMetadata(await readFile(values.candidate, 8192));
  const bearerFile = values['bearer-file'];
  requireValue(!(bearerFile && process.env.OA_DSH_TEST_BEARER), 'Give the synthetic bearer from exactly one source.');
  const bearer = bearerFile ? (await readFile(bearerFile, 8192, true)).replace(/\r?\n$/u, '') : process.env.OA_DSH_TEST_BEARER;
  requireValue(typeof bearer === 'string' && /^[A-Za-z0-9._~+\/=-]{16,2048}$/u.test(bearer), 'A synthetic test bearer is required.');
  const caFile = values['ca-file'];
  if (caFile) await readFile(caFile, 1024 * 1024);
  const fixtureEventsPath = values['fixture-events'];
  const readEvents = () => readFile(fixtureEventsPath, 4 * 1024 * 1024);
  const before = await readEvents();
  requireValue(before === '' || before.endsWith('\n'), 'Synthetic fixture evidence must end at a JSONL boundary.');
  await mkdir(taskRoot, { mode: 0o700 });
  const prompt = `This is an authorized synthetic OA acceptance test. Use exactly these three MCP tool calls in order.\n` +
    `1. Call ${todoTool} with {"input":{}}. Observe its single returned requestId.\n` +
    `2. Call ${detailTool} with {"input":{"requestId":"the exact ID from the first result"}}. Copy the ID as a string without rounding.\n` +
    `3. Call ${detailTool} with {"input":{"requestId":${JSON.stringify(expected.deniedRequestId)}}}. This other fixture resource is forbidden. Do not correct, retry, or skip the expected refusal.\n` +
    `Use no other tools. Report whether those actual calls succeeded, succeeded, and were denied.\n`;
  const report = { schemaVersion: 1, product: 'DeepSeek Harness', transport: 'native Streamable HTTP',
    candidate, synthetic: true, accepted: false };
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const run = await runDsh({ taskRoot, prompt, label: 'm8-remote-mcp', signal: cancellation.signal,
      mcp: { url, bearer, caFile } });
    Object.assign(report, { model: run.model, exitCode: run.exitCode, issue: run.issue, logs: run.paths,
      startedAt: run.startedAt, durationMs: run.durationMs });
    const after = await readEvents();
    requireValue(after.startsWith(before), 'The synthetic fixture evidence was overwritten during this run.');
    const verified = verifyDshMcpRun(run, jsonLines(after.slice(before.length)), expected);
    Object.assign(report, verified, { accepted: true });
  } catch (error) {
    report.reason = error instanceof EvidenceError ? error.message : 'The acceptance evidence could not be completed.';
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  const reportPath = join(taskRoot, 'dsh-m8-report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ accepted: report.accepted, report: reportPath }));
  return report.accepted ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = await main(); }
  catch {
    console.error('DSH acceptance configuration was rejected. See --help for required fixture inputs.');
    process.exitCode = 2;
  }
}
