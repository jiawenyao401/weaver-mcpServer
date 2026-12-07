import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { OaFormReader, readOaFormFields, type FormFieldsInput } from '../src/providers/oa/form.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaBudget, type OaClient } from '../src/providers/oa/session.js';
import { OaTransport } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';

const operatorId = '9007199254740993123';
const formId = '9007199254740993999';
const fieldId = '9007199254740993125';
const subFormId = '9007199254740993126';
const privateValue = 'private-form-metadata-canary';
const rawJson = (JSON as JSON & { rawJSON(text: string): object }).rawJSON;
const success = (fields: unknown) => new Response(JSON.stringify({ message: { errcode: '0' }, formFields: fields }));

function setup(t: TestContext, reply: () => Response | Promise<Response>, options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  const budget = new OaBudget(options.timeoutMs ?? 3000, options.signal);
  t.after(() => budget.dispose());
  const calls: URL[] = [];
  let current = true;
  const query = (fields: Record<string, string> = {}) => {
    if (!current) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'Synthetic stale operator.', { exitCode: 6 });
    return { ...fields, userid: operatorId };
  };
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 1, expiresAt: 2, query,
    json: () => { throw new Error('Form metadata must use its verified operator query.'); } };
  const transport = new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test',
    fetch: async (url, init) => {
      calls.push(new URL(String(url)));
      assert.equal(init?.method, 'GET');
      assert.equal(init?.body, undefined);
      return reply();
    } });
  const request: OaClient['request'] = (request, options) => {
    assert.equal(options?.signal, budget.signal);
    assert.deepEqual(options?.preserveNumbers, ['id', 'subFormId']);
    return transport.request(request, async () => 'SYNTHETIC_ACCESS_TOKEN', options);
  };
  const reader = new OaFormReader({ request, operator, budget });
  return { reader, budget, calls, operator, invalidate: () => { current = false; } };
}

test('form fields preserve raw numeric IDs and project only explicit metadata', async (t) => {
  const fixture = setup(t, () => success([
    { id: rawJson(fieldId), dataKey: 'purpose', componentKey: 'TEXT', required: true, delete: false,
      subFormId: rawJson(subFormId), title: privateValue, type: privateValue,
      subForm: { id: privateValue, delete: true }, options: [privateValue] },
    { id: 17, dataKey: 'main', componentKey: 'INPUT', required: false, delete: false, subFormId: -1 },
    { id: '18', dataKey: null, componentKey: null, required: null, delete: null, subFormId: null },
    { id: '19' },
  ]));
  assert.deepEqual(await fixture.reader.fields({ formId }), { formId, fields: [
    { fieldId, dataKey: 'purpose', componentKey: 'TEXT', required: true, deleted: false, subFormId },
    { fieldId: '17', dataKey: 'main', componentKey: 'INPUT', required: false, deleted: false, subFormId: '-1' },
    { fieldId: '18', dataKey: null, componentKey: null, required: null, deleted: null, subFormId: null },
    { fieldId: '19', dataKey: null, componentKey: null, required: null, deleted: null, subFormId: null },
  ] });
  assert.equal(fixture.calls.length, 1);
  const sent = fixture.calls[0]!;
  assert.equal(sent.pathname, '/papi/openapi/workflow/v2/getFieldById');
  assert.equal(sent.searchParams.get('id'), formId);
  assert.equal(sent.searchParams.get('userid'), operatorId);
  assert.equal(sent.searchParams.get('access_token'), 'SYNTHETIC_ACCESS_TOKEN');
  assert.deepEqual([...sent.searchParams.keys()].sort(), ['access_token', 'id', 'userid']);
});

test('an explicit empty formFields is retained; missing/null/data aliases are rejected', async (t) => {
  assert.deepEqual(await setup(t, () => success([])).reader.fields({ formId }), { formId, fields: [] });
  for (const body of [{ message: { errcode: 0 } }, { message: { errcode: 0 }, data: [] },
    { message: { errcode: 0 }, formFields: null }, { message: { errcode: 0 }, formFields: {} }]) {
    const fixture = setup(t, () => new Response(JSON.stringify(body)));
    await assert.rejects(fixture.reader.fields({ formId }), { code: 'OA_FORM_RESPONSE_INVALID', exitCode: 6 });
  }
});

test('invalid and duplicate field IDs fail closed without echoing upstream data', async (t) => {
  const rows: unknown[][] = [[{}], [{ id: null }], [{ id: '0' }], [{ id: '01' }], [{ id: '-1' }],
    [{ id: '1.0' }], [{ id: '1e3' }], [{ id: rawJson('1.0') }], [{ id: rawJson('1e3') }],
    [{ id: '17\n' }], [{ id: '1'.repeat(129) }], [{ id: true }],
    [{ id: '17' }, { id: 17 }], [null], [privateValue], Array.from({ length: 1001 }, (_, i) => ({ id: String(i + 1) }))];
  for (const fields of rows) {
    const fixture = setup(t, () => success(fields));
    await assert.rejects(fixture.reader.fields({ formId }), error => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'OA_FORM_RESPONSE_INVALID');
      assert.equal(error.exitCode, 6);
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message + JSON.stringify(error), new RegExp(privateValue));
      return true;
    });
  }
});

test('flat workflow metadata enforces text, booleans, and canonical sub-form IDs without nested fallback', async (t) => {
  const bad = [{ dataKey: [] }, { componentKey: {} }, { dataKey: 17 }, { componentKey: 17 },
    { dataKey: rawJson(fieldId) }, { componentKey: rawJson(fieldId) },
    { required: 'true' }, { required: 1 }, { delete: 'false' },
    { subFormId: [] }, { subFormId: {} }, { subFormId: true }, { subFormId: '0' }, { subFormId: '01' },
    { subFormId: '-2' }, { subFormId: '-01' }, { subFormId: '1.0' }, { subFormId: '1e3' }, { subFormId: '17\n' },
    { subFormId: rawJson('-1.0') }, { subFormId: rawJson('1.0') }, { subFormId: rawJson('1e3') },
    { subFormId: '1'.repeat(129) }, { dataKey: 'x'.repeat(129) }, { componentKey: 'x'.repeat(129) }];
  for (const extra of bad) {
    await assert.rejects(setup(t, () => success([{ id: '1', subForm: { id: '2' }, ...extra }])).reader.fields({ formId }), { code: 'OA_FORM_RESPONSE_INVALID' });
  }
  const dataKey = '😀'.repeat(128);
  const componentKey = 'x'.repeat(128);
  const result = await setup(t, () => success([
    { id: '1', dataKey, componentKey, subFormId: '-1' },
    { id: '2', subForm: { id: subFormId, delete: false } },
    { id: '3', subFormId: '1'.repeat(128) },
  ])).reader.fields({ formId });
  assert.equal(result.fields[0]?.dataKey, dataKey);
  assert.equal(result.fields[0]?.componentKey, componentKey);
  assert.equal(result.fields[0]?.subFormId, '-1');
  assert.equal(result.fields[1]?.subFormId, null);
  assert.equal(result.fields[2]?.subFormId, '1'.repeat(128));
});

test('invalid module input and operator overrides are rejected before any request', async (t) => {
  const fixture = setup(t, () => { throw new Error('No form request is allowed.'); });
  for (const input of [null, {}, { formId: '0' }, { formId: '01' }, { formId: ' 1' }, { formId: '1\n' }, { formId: '1'.repeat(129) },
    { formId: 17 }, { formId: '1', userid: '42' }, { formId: '1', operatorId: '42' }, { formId: '1', access_token: privateValue }]) {
    await assert.rejects(fixture.reader.fields(input as FormFieldsInput), { code: 'OA_FORM_INPUT_INVALID', exitCode: 2 });
  }
  assert.equal(fixture.calls.length, 0);
  await assert.rejects(readOaFormFields({ formId: '0' }, { config: { env: {} }, signal: new AbortController().signal }), { code: 'OA_FORM_INPUT_INVALID' });
});

test('the verified operator is rechecked before and after the form response', async (t) => {
  const before = setup(t, () => success([]));
  before.invalidate();
  await assert.rejects(before.reader.fields({ formId }), { code: 'OA_OPERATOR_VERIFICATION_STALE' });
  assert.equal(before.calls.length, 0);
  const after = setup(t, () => { after.invalidate(); return success([{ id: '1' }]); });
  await assert.rejects(after.reader.fields({ formId }), { code: 'OA_OPERATOR_VERIFICATION_STALE' });
  assert.equal(after.calls.length, 1);
});

test('an explicit cancellation stops before dispatch or rejects an in-flight response', async (t) => {
  const early = new AbortController(); early.abort();
  const before = setup(t, () => success([]), { signal: early.signal });
  await assert.rejects(before.reader.fields({ formId }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(before.calls.length, 0);
  const controller = new AbortController();
  const active = setup(t, () => { controller.abort(); return success([{ id: '1' }]); }, { signal: controller.signal });
  await assert.rejects(active.reader.fields({ formId }), { code: 'CANCELLED', exitCode: 130 });
  assert.equal(active.calls.length, 1);
});

test('the shared deadline normalizes cancellation to OA_TIMEOUT without a partial result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started: () => void = () => {};
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const fixture = setup(t, () => { started(); return new Promise<Response>(() => {}); }, { timeoutMs: 50 });
  const pending = fixture.reader.fields({ formId });
  await dispatched;
  t.mock.timers.tick(50);
  await assert.rejects(pending, { code: 'OA_TIMEOUT', exitCode: 5 });
  assert.equal(fixture.calls.length, 1);
});

test('HTTP failures are not retried and auth uncertainty keeps its original typed result', async (t) => {
  const transient = setup(t, () => new Response('{}', { status: 503 }));
  await assert.rejects(transient.reader.fields({ formId }), { exitCode: 5 });
  assert.equal(transient.calls.length, 1);
  const controller = new AbortController();
  const fixture = setup(t, () => success([]), { signal: controller.signal });
  const uncertain = new CliError('AUTH_SESSION_UNCERTAIN', 'Synthetic uncertain session.', { exitCode: 11 });
  const reader = new OaFormReader({ budget: fixture.budget, operator: fixture.operator, request: async () => {
    controller.abort(); throw uncertain;
  } });
  await assert.rejects(reader.fields({ formId }), error => error === uncertain);
  assert.equal(fixture.calls.length, 0);
});
