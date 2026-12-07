import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Ajv } from 'ajv';
import { OaTransport } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';
import { failureEnvelope, envelopeSchema } from '../src/runtime/envelope.js';
import { LocalState } from '../src/runtime/state.js';
import { TrackedExecution, RecoveryError, executionSummarySchema, hashWriteInput,
  type PublicExecutionSummary } from '../src/runtime/write-execution.js';

const secret = 'PRIVATE_UPSTREAM_BODY_AND_CREDENTIAL';
const scope = { profile: 'diagnostic', provider: 'oa', connection: 'synthetic', operatorId: '17' };
const spec = { operation: 'oa.expense.draft', operationVersion: 'diagnostic-v1', inputHash: hashWriteInput({ synthetic: true }) };
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'huaqing-upstream-diagnostic-')), states: LocalState[] = [];
  t.after(() => { states.forEach(state => state.close());rmSync(directory, { recursive: true, force: true }); });
  const open = () => { const state = new LocalState(directory);states.push(state);return state; };
  return { directory, open };
}
function invoiceTransport(code: unknown) {
  return new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test',
    fetch: async () => Response.json({ message: { errcode: code, errmsg: secret }, private: secret }) });
}
function invoiceRequest(transport: OaTransport, isSave: 0 | 1 = 0) {
  return transport.request({ method: 'POST', path: '/api/inc/biz/v1/ocr', invoiceSave: {
    tenantKey: 'SYNTHETIC_TENANT', userid: '17', imageIndex: 'synthetic-upload', fileType: 'pdf', ocrMap: '{"synthetic":true}', isSave,
  } }, async () => secret);
}
function upstream(summary: unknown): unknown { return (summary as { upstreamError?: unknown }).upstreamError; }

test('actual transport rejection retains a bounded code and fixed stage through recovery, status and state reopen', async t => {
  for (const [code, classification] of [[1014, 'OA_BUSINESS_ERROR'], ['100010', 'OA_BUSINESS_ERROR'], [1686, 'OA_INVOICE_ALREADY_ADDED']] as const) {
    const f = setup(t), state = f.open(), prepared = TrackedExecution.prepare(state, scope, spec).execution;
    const input = { executionId: prepared.executionId, ...spec };
    let observed: PublicExecutionSummary | undefined, calls = 0;
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.step('workflow-create', async () => '19', { primary: true });
      await tracker.stepReceipts('invoice.0.save', async () => { calls++;await invoiceRequest(invoiceTransport(code));return []; });
      return 'unreachable';
    }), error => {
      assert.ok(error instanceof RecoveryError);observed = error.summary;
      assert.equal(observed.failureCode, classification);
      assert.deepEqual(upstream(observed), { code: String(code), stage: 'invoice-save' });
      assert.equal(observed.objectId, '19');assert.equal(observed.steps.at(-1)!.status, 'uncertain');
      assert.equal(new Ajv({ strict: true }).compile(executionSummarySchema)(observed), true);
      const result = failureEnvelope(spec.operation, error, 'synthetic').envelope;
      assert.deepEqual(upstream(result.error), upstream(observed));
      assert.equal(new Ajv({ strict: true }).compile(envelopeSchema(spec.operation, { type: 'null' }))(result), true);
      assert.equal(JSON.stringify(result).includes(secret), false);return true;
    });
    state.close();const reopened = f.open();
    assert.deepEqual(TrackedExecution.status(reopened, scope, input), observed);
    assert.equal(readFileSync(join(f.directory, 'state.sqlite3')).includes(Buffer.from(secret)), false);
    await assert.rejects(TrackedExecution.apply(reopened, scope, input, async () => { calls++;return 'unreachable'; }), error => {
      assert.ok(error instanceof RecoveryError);assert.deepEqual(error.summary, observed);return true;
    });
    assert.equal(calls, 1);
  }
});

test('direct OA errors expose only bounded numeric codes and internal stage labels', async () => {
  for (const mode of [0, 1] as const) {
    const error = await invoiceRequest(invoiceTransport(1014), mode).then(() => assert.fail('Expected rejection'), error => error);
    const result = failureEnvelope('oa.expense.invoice.save', error, 'synthetic').envelope;
    assert.deepEqual(upstream(result.error), { code: '1014', stage: mode === 0 ? 'invoice-save' : 'invoice-preview' });
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  for (const code of ['PRIVATE_CODE', '12345678901', '0001014', '-1014', secret]) {
    const error = await invoiceRequest(invoiceTransport(code)).then(() => assert.fail('Expected rejection'), error => error);
    const result = failureEnvelope('oa.expense.invoice.save', error, 'synthetic').envelope;
    assert.equal(Object.hasOwn(result.error, 'upstreamError'), false);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test('unbranded details and diagnostic accessors cannot inject upstream recovery metadata', async t => {
  let accessed = false;
  const accessor = new CliError('OA_BUSINESS_ERROR', secret, { details: { upstreamError: { code: '1014', stage: 'invoice-save' } } });
  Object.defineProperty(accessor, 'upstreamError', { get() { accessed = true;throw Error(secret); } });
  const detailAccessor = new CliError('OA_BUSINESS_ERROR', secret);
  Object.defineProperty(detailAccessor, 'details', { get() { accessed = true;throw Error(secret); } });
  for (const error of [accessor, detailAccessor, Object.assign(new CliError('OA_BUSINESS_ERROR', secret), {
    upstreamError: { code: '1014', stage: 'invoice-save' },
  })]) {
    const state = setup(t).open(), prepared = TrackedExecution.prepare(state, scope, spec).execution;
    const input = { executionId: prepared.executionId, ...spec };
    await assert.rejects(TrackedExecution.apply(state, scope, input, async tracker => {
      await tracker.step('invoice.0.save', async () => { throw error; });return 'unreachable';
    }), caught => {
      assert.ok(caught instanceof RecoveryError);assert.equal(upstream(caught.summary), undefined);
      assert.equal(JSON.stringify(failureEnvelope(spec.operation, caught, 'synthetic')).includes(secret), false);
      assert.deepEqual(TrackedExecution.status(state, scope, input), caught.summary);return true;
    });
  }
  assert.equal(accessed, false);
});

test('closed upstream projection rejects extra fields, nonnumeric codes and accessors while retaining old summaries', t => {
  const state = setup(t).open(), prepared = TrackedExecution.prepare(state, scope, spec).execution;
  const legacy = new RecoveryError(prepared);assert.equal(upstream(legacy.summary), undefined);
  for (const diagnostic of [{ code: secret, stage: 'invoice-save' }, { code: '1014', stage: secret },
    { code: '1014', stage: 'invoice-save', body: secret }, { code: '12345678901', stage: 'invoice-save' },
    { code: '0', stage: 'invoice-save' }]) {
    assert.throws(() => new RecoveryError({ ...legacy.summary, upstreamError: diagnostic } as PublicExecutionSummary), { code: 'WRITE_EXECUTION_INVALID' });
  }
  let accessed = false;
  const diagnostic = { stage: 'invoice-save', get code() { accessed = true;throw Error(secret); } };
  assert.throws(() => new RecoveryError({ ...legacy.summary, upstreamError: diagnostic } as unknown as PublicExecutionSummary), { code: 'WRITE_EXECUTION_INVALID' });
  assert.equal(accessed, false);
});

test('business diagnostics use fixed endpoint stages rather than exposing arbitrary request paths', async () => {
  for (const [path, stage] of [
    ['/api/inc/biz/v1/sync', 'invoice-query'], ['/api/inc/biz/v1/get', 'invoice-inspect'],
    ['/api/fna/workflow/core/paService/v1/getWorkflowRequest', 'workflow-detail'],
    ['/api/workflow/core/paService/v1/doCreateRequest', 'workflow-create'],
    ['/api/workflow/core/paService/v1/saveFormData', 'workflow-save'],
    ['/api/workflow/core/paService/v1/submitRequest', 'workflow-submit'],
    ['/api/synthetic-private-route', 'oa-business'],
  ]) {
    const error = await invoiceTransport('9999999999').request({ method: 'POST', path: path!, json: {} }, async () => secret)
      .then(() => assert.fail('Expected rejection'), error => error);
    const result = failureEnvelope('oa.workflow.detail', error, 'synthetic').envelope;
    assert.deepEqual(upstream(result.error), { code: '9999999999', stage });
    assert.equal(JSON.stringify(result).includes(path!), false);
  }
  const error = await invoiceTransport(1014).auth('authorize', { corpid: 'SYNTHETIC_CORP', response_type: 'code', state: 'SYNTHETICSTATE' })
    .then(() => assert.fail('Expected rejection'), error => error);
  assert.deepEqual(upstream(failureEnvelope('auth.login', error, 'synthetic').envelope.error), { code: '1014', stage: 'oa-auth' });
});

test('unknown stored diagnostic versions and malformed fields remain a safe generic legacy failure', t => {
  for (const encoded of ['OAUP2|OA_BUSINESS_ERROR|invoice-save|1014', 'OAUP1|PRIVATE_CLASS|invoice-save|1014',
    'OAUP1|OA_BUSINESS_ERROR|PRIVATE_STAGE|1014', 'OAUP1|OA_BUSINESS_ERROR|invoice-save|PRIVATE_CODE',
    'OAUP1|OA_BUSINESS_ERROR|invoice-save|1014|PRIVATE_EXTRA', 'OAUP1|OA_BUSINESS_ERROR|invoice-save|12345678901']) {
    const state = setup(t).open(), prepared = TrackedExecution.prepare(state, scope, spec).execution;
    const claim = state.claimExecution(scope, prepared.executionId, spec.inputHash, spec.operationVersion)!;
    state.startStep(claim, 'invoice.0.save');
    state.finishStep(claim, 'invoice.0.save', { status: 'uncertain', errorCode: 'WRITE_EXECUTION_UNCERTAIN' });
    state.finishExecution(claim, { status: 'uncertain', errorCode: encoded });
    const summary = TrackedExecution.status(state, scope, { executionId: prepared.executionId })!;
    assert.equal(summary.failureCode, 'WRITE_EXECUTION_UNCERTAIN');assert.equal(upstream(summary), undefined);
    assert.equal(JSON.stringify(summary).includes('PRIVATE_'), false);
  }
});
