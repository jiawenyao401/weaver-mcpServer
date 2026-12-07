import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { snapshotOaAttachments, snapshotOaMaterials, type OaAttachmentSnapshot } from '../src/providers/oa/attachments.js';
import { OaInvoiceAdmission, type AdmissionExpectedFacts, type ValidatedInvoiceUpload } from '../src/providers/oa/invoice-admission.js';
import type { VerifiedOaOperator } from '../src/providers/oa/identity.js';
import { OaBudget, type OaClient } from '../src/providers/oa/session.js';
import { OaTransport, type OaRequest } from '../src/providers/oa/transport.js';
import { CliError } from '../src/runtime/errors.js';
import { failureEnvelope } from '../src/runtime/envelope.js';

const PDF = Buffer.from('%PDF-1.7\nsynthetic original invoice\n%%EOF');
const operatorId = '9007199254740993123';
const infoId = '9007199254740993999';
const tenantKey = 'SYNTHETIC_INVOICE_TENANT';
const CANARY = 'PRIVATE_INVOICE_ADMISSION_BODY';
const facts: AdmissionExpectedFacts = { number: '26317000000000000017', date: '2026-05-21', buyer: 'Synthetic Company', totalAmount: '1218.00' };
const uploadData = { id: 'file-1', ids: ['file-1'], fileType: '.PDF', ocrMap: '{"source":"exact-upload-map"}' };
const info = (id: string | null = infoId) => ({ id, number: facts.number,
  comm_info: { pro: { date: facts.date }, buyer: { company: facts.buyer }, price: { total: facts.totalAmount } } });
const success = (data: unknown) => ({ message: { errcode: '0' }, data });
const recognized = (value: unknown = info()) => success({ infos: [{ ret: { ret: '0' }, info: value }] });

test('nested invoice rejection codes use the same bounded diagnostic without exposing upstream text', async t => {
  for (const response of [success({ res_base: { ret: 1014, msg: CANARY }, infos: [] }),
    success({ infos: [{ ret: { ret: '1014', msg: CANARY }, info: info() }] })]) {
    const f = await uploaded(t, [response]), saved = await f.admission.save(f.upload);
    assert.deepEqual(saved.knownIds, []);
    try { f.admission.validateRecognition(saved, facts);assert.fail('Expected nested rejection'); }
    catch (caught) {
      failure('OA_INVOICE_ADMISSION_REJECTED')(caught);
      const envelope = failureEnvelope('oa.expense.invoice.save', caught, 'synthetic').envelope;
      assert.deepEqual(envelope.error.upstreamError, { code: '1014', stage: 'invoice-save' });
      assert.equal(JSON.stringify(envelope).includes(CANARY), false);
    }
  }
});

test('failed invoice recognition retains its item rejection without accepting any receipt IDs', async t => {
  const response = success({ fail: true, infos: [
    { ret: { ret: '0' }, info: info() },
    { ret: { ret: 2069, message: CANARY }, info: info('17') },
  ] });
  for (const [action, stage] of [['preview', 'invoice-preview'], ['save', 'invoice-save']] as const) {
    const f = await uploaded(t, [response]);
    const ack = await f.admission[action](f.upload);
    assert.deepEqual(ack.knownIds, []);
    assert.throws(() => f.admission.validateRecognition(ack, facts), error => {
      failure('OA_INVOICE_POLICY_REJECTED')(error);
      const { envelope } = failureEnvelope('oa.expense.invoice.save', error, 'synthetic');
      assert.deepEqual(envelope.error.upstreamError, { code: '2069', stage });
      assert.equal(JSON.stringify(envelope).includes(CANARY), false);
      return true;
    });
    assert.equal(f.calls.length, 2);
  }
});

async function original(t: TestContext): Promise<OaAttachmentSnapshot> {
  const directory = await mkdtemp(join(tmpdir(), 'huaqing-invoice-admission-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'original.pdf');
  await writeFile(path, PDF);
  return (await snapshotOaAttachments([path]))[0]!;
}
function failure(code: string, exitCode = 6) {
  return (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code); assert.equal(error.exitCode, exitCode); assert.equal(error.retryable, false);
    assert.equal((error.message + JSON.stringify(error)).includes(CANARY), false);
    return true;
  };
}
function fixture(t: TestContext, responses: readonly (Record<string, unknown> | (() => Record<string, unknown>))[], signal?: AbortSignal) {
  const budget = new OaBudget(3000, signal);
  t.after(() => budget.dispose());
  let current = true;
  const calls: OaRequest[] = [];
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 1, expiresAt: 2,
    query(fields = {}) {
      if (!current) throw new CliError('OA_OPERATOR_VERIFICATION_STALE', 'Synthetic stale actor.', { exitCode: 6 });
      return { ...fields, userid: operatorId };
    }, json() { throw new Error('Invoice admission requires source-confirmed string userid.'); } };
  const request: OaClient['request'] = async (value, options) => {
    assert.equal(options?.signal, budget.signal); assert.equal(options?.preserveNumbers, true);
    const response = responses[calls.length]; assert.ok(response, 'Unexpected invoice request');
    calls.push(value); return typeof response === 'function' ? response() : response;
  };
  return { admission: new OaInvoiceAdmission({ request, operator, budget, tenantKey }), request, operator, budget, calls,
    invalidate() { current = false; } };
}
async function uploaded(t: TestContext, remaining: readonly (Record<string, unknown> | (() => Record<string, unknown>))[] = [], signal?: AbortSignal) {
  const f = fixture(t, [success(uploadData), ...remaining], signal);
  const acknowledgement = await f.admission.upload(await original(t));
  return { ...f, upload: f.admission.validateUpload(acknowledgement) };
}

test('single original uses runtime-owned multipart, one direct save and strict stored readback', async t => {
  const snapshot = await original(t);
  await writeFile(snapshot.path, '%PDF-1.7\nreplaced after preparation');
  const budget = new OaBudget(3000); t.after(() => budget.dispose());
  const requests: Request[] = [];
  const raw = (JSON as JSON & { rawJSON(value: string): object }).rawJSON;
  const numericSource = { ...info(), id: raw(infoId), comm_info: { ...info().comm_info,
    price: { total: raw('1218.000000') } } };
  const responses = [success(uploadData), recognized(numericSource), recognized(numericSource)];
  const transport = new OaTransport({ baseUrl: 'https://oa.example.invalid/papi/openapi', environment: 'test', fetch: async (input, init) => {
    requests.push(new Request(input, init)); return new Response(JSON.stringify(responses[requests.length - 1]));
  } });
  const operator: VerifiedOaOperator = { operatorId, verifiedAt: 1, expiresAt: 2,
    query: (fields = {}) => ({ ...fields, userid: operatorId }), json: () => { throw new Error('Unexpected numeric actor.'); } };
  const admission = new OaInvoiceAdmission({ operator, budget, tenantKey,
    request: (value, options) => transport.request(value, async () => 'SYNTHETIC_ACCESS_TOKEN', options) });
  const ack = await admission.upload(snapshot); assert.deepEqual(ack.knownIds, ['file-1']);
  const upload = admission.validateUpload(ack);
  const saved = await admission.save(upload); assert.deepEqual(saved.knownIds, [infoId]);
  assert.deepEqual(admission.validateRecognition(saved, facts), { infoId });
  await admission.verifyStored(infoId, facts);
  const first = requests[0]!;
  assert.equal(new URL(first.url).pathname, '/papi/openapi/api/inc/file/v1/uploadFileSpilit');
  assert.equal(new URL(first.url).search, '');
  assert.equal(first.headers.get('tenantKey'), tenantKey);
  const form = await first.formData();
  assert.deepEqual([...form.keys()].sort(), ['access_token', 'file', 'ocr', 'userid']);
  assert.equal(form.get('access_token'), 'SYNTHETIC_ACCESS_TOKEN'); assert.equal(form.get('ocr'), '1');
  assert.equal(form.get('userid'), operatorId);
  const file = form.get('file'); assert.ok(file instanceof File); assert.equal(file.name, snapshot.name);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PDF);
  for (const [index, isSave] of [[1, 0]] as const) {
    const request = requests[index]!; assert.equal(new URL(request.url).pathname, '/papi/openapi/api/inc/biz/v1/ocr');
    assert.equal(new URL(request.url).search, ''); assert.equal(request.headers.get('tenantKey'), tenantKey);
    assert.deepEqual(await request.json(), { access_token: 'SYNTHETIC_ACCESS_TOKEN', userid: operatorId, image_index: 'file-1',
      fileTypeStr: 'pdf', ocrMap: uploadData.ocrMap, flag: 13, operate_type: 0, is_save: isSave });
  }
  assert.deepEqual(await requests[2]!.json(), { ids: [infoId], userid: operatorId });
  assert.equal(new URL(requests[2]!.url).searchParams.get('userid'), operatorId);
});

test('forged/image snapshots and cross-context upload proofs never dispatch a write', async t => {
  const snapshot = await original(t);
  const f = fixture(t, []);
  await assert.rejects(f.admission.upload({ ...snapshot }), failure('OA_ATTACHMENT_SNAPSHOT_INVALID', 2));
  const imagePath = join(snapshot.path, '..', 'original.png');
  await writeFile(imagePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const image = (await snapshotOaMaterials([imagePath]))[0]!;
  await assert.rejects(f.admission.upload(image), failure('OA_ATTACHMENT_SNAPSHOT_INVALID', 2));
  assert.throws(() => f.admission.validateUpload({ knownIds: ['file-1'], originalType: 'pdf' }), failure('OA_INVOICE_ADMISSION_INPUT_INVALID', 2));
  await assert.rejects(f.admission.save({ imageIndex: 'file-1', fileType: 'pdf', ocrMap: '{}' } as ValidatedInvoiceUpload), failure('OA_INVOICE_ADMISSION_INPUT_INVALID', 2));
  const other = await uploaded(t);
  await assert.rejects(f.admission.preview(other.upload), failure('OA_INVOICE_ADMISSION_INPUT_INVALID', 2));
  assert.equal(f.calls.length, 0);
});

test('all upload IDs are preserved and deduplicated before a multi-file acknowledgement is rejected', async t => {
  const snapshot = await original(t);
  const f = fixture(t, [success({ ...uploadData, ids: ['file-2', 'file-1', 'file-2'] })]);
  const ack = await f.admission.upload(snapshot);
  assert.deepEqual(ack.knownIds, ['file-1', 'file-2']); assert.ok(Object.isFrozen(ack)); assert.ok(Object.isFrozen(ack.knownIds));
  assert.throws(() => f.admission.validateUpload(ack), failure('OA_INVOICE_UPLOAD_RESPONSE_INVALID'));
  assert.equal(f.calls.length, 1);
});

test('the receipt domain preserves 100 IDs in full and explicitly rejects a 101st rather than truncating', async t => {
  const snapshot = await original(t);
  const hundred = Array.from({ length: 100 }, (_, index) => 'file-' + (index + 1));
  const f = fixture(t, [success({ ...uploadData, id: hundred[0], ids: hundred })]);
  const ack = await f.admission.upload(snapshot); assert.deepEqual(ack.knownIds, hundred);
  assert.throws(() => f.admission.validateUpload(ack), failure('OA_INVOICE_UPLOAD_RESPONSE_INVALID'));
  for (const data of [{ ...uploadData, ids: [...hundred, 'file-101'] }, { ...uploadData, id: 'distinct', ids: hundred }]) {
    const over = fixture(t, [success(data)]);
    await assert.rejects(over.admission.upload(snapshot), failure('OA_INVOICE_UPLOAD_RESPONSE_INVALID'));
    assert.equal(over.calls.length, 1);
  }
  const rows = Array.from({ length: 100 }, (_, index) => ({ ret: { ret: '0' }, info: info(String(index + 1)) }));
  const recognizedHundred = await uploaded(t, [success({ infos: rows })]);
  const saved = await recognizedHundred.admission.save(recognizedHundred.upload);
  assert.deepEqual(saved.knownIds, rows.map(row => row.info.id));
  assert.throws(() => recognizedHundred.admission.validateRecognition(saved, facts), failure('OA_INVOICE_ADMISSION_RESPONSE_INVALID'));
  const recognizedOver = await uploaded(t, [success({ infos: [...rows, rows[0]] })]);
  await assert.rejects(recognizedOver.admission.save(recognizedOver.upload), failure('OA_INVOICE_ADMISSION_RESPONSE_INVALID'));
});

test('upload rejections and malformed success fields retain no false successful IDs and never replay', async t => {
  const snapshot = await original(t);
  for (const [data, code] of [
    [{ ...uploadData, res_base: { ret: '2059', message: CANARY } }, 'OA_INVOICE_POLICY_REJECTED'],
    [{ ...uploadData, fail: true }, 'OA_INVOICE_ADMISSION_REJECTED'],
    [{ ...uploadData, fail: 'false' }, 'OA_INVOICE_UPLOAD_RESPONSE_INVALID'],
    [{ ...uploadData, res_base: {} }, 'OA_INVOICE_UPLOAD_RESPONSE_INVALID'],
    [{ ...uploadData, infos: [{ ret: { ret: '1705' }, info: info() }] }, 'OA_INVOICE_DUPLICATE'],
  ] as const) {
    const f = fixture(t, [success(data)]); const ack = await f.admission.upload(snapshot);
    assert.deepEqual(ack.knownIds, []); assert.throws(() => f.admission.validateUpload(ack), failure(code)); assert.equal(f.calls.length, 1);
  }
  for (const data of [{ ...uploadData, fileType: 'pdf\n' }, { ...uploadData, ocrMap: '' }, { ...uploadData, ids: ['bad/id'] },
    { ...uploadData, id: 'file-1\n' }, { ...uploadData, fileType: 'png' }]) {
    const f = fixture(t, [success(data)]); const ack = await f.admission.upload(snapshot);
    assert.throws(() => f.admission.validateUpload(ack), failure('OA_INVOICE_UPLOAD_RESPONSE_INVALID')); assert.equal(f.calls.length, 1);
  }
});

test('failed foreign duplicate IDs are excluded, while mixed per-item successes are retained before rejection', async t => {
  for (const code of ['1686', '1705', '2059', '2069']) {
    const f = await uploaded(t, [success({ infos: [{ ret: { ret: code, message: CANARY }, info: info('17') }] })]);
    const ack = await f.admission.save(f.upload); assert.deepEqual(ack.knownIds, []);
    assert.throws(() => f.admission.validateRecognition(ack, facts), failure(code === '1686' ? 'OA_INVOICE_ALREADY_ADDED' : code === '1705' ? 'OA_INVOICE_DUPLICATE' : 'OA_INVOICE_POLICY_REJECTED'));
    assert.equal(f.calls.length, 2);
  }
  const f = await uploaded(t, [success({ infos: [{ ret: { ret: '0' }, info: info() }, { ret: { ret: '1705' }, info: info('17') }] })]);
  const ack = await f.admission.save(f.upload); assert.deepEqual(ack.knownIds, [infoId]);
  assert.throws(() => f.admission.validateRecognition(ack, facts), failure('OA_INVOICE_DUPLICATE'));
});

test('preview permits a temporary absent ID, but saved admission requires a canonical positive entity ID', async t => {
  for (const id of [null, '0', undefined]) {
    const row = info(id ?? null); if (id === undefined) delete (row as { id?: string | null }).id;
    const f = await uploaded(t, [recognized(row), recognized(row)]);
    assert.deepEqual(f.admission.validateRecognition(await f.admission.preview(f.upload), facts), { infoId: null });
    const saved = await f.admission.save(f.upload); assert.deepEqual(saved.knownIds, []);
    assert.throws(() => f.admission.validateRecognition(saved, facts), failure('OA_INVOICE_ADMISSION_RESPONSE_INVALID'));
  }
  const f = await uploaded(t, [recognized(info('17'))]);
  const preview = await f.admission.preview(f.upload); assert.deepEqual(preview.knownIds, ['17']);
  assert.deepEqual(f.admission.validateRecognition(preview, facts), { infoId: '17' });
});

test('model facts match exactly without rounding or inventing dates, buyer names or invoice numbers', async t => {
  for (const total of ['1218', '1218.0', '1218.000000']) {
    const value = info(); value.comm_info.price.total = total;
    const f = await uploaded(t, [recognized(value)]);
    assert.deepEqual(f.admission.validateRecognition(await f.admission.preview(f.upload), facts), { infoId });
  }
  const differentNumber = info(); differentNumber.number = '26317000000000000018';
  const timestampDate = info(); timestampDate.comm_info.pro.date = '1779321600';
  const differentBuyer = info(); differentBuyer.comm_info.buyer.company = 'Another Company';
  for (const value of [differentNumber, timestampDate, differentBuyer,
    ...['1218.001', '1218.01', '1.218e3', '01218.00', '1218.00\n'].map(total => {
      const value = info(); value.comm_info.price.total = total; return value;
    })]) {
    const f = await uploaded(t, [recognized(value)]); const ack = await f.admission.preview(f.upload);
    assert.throws(() => f.admission.validateRecognition(ack, facts), failure('OA_INVOICE_FACT_MISMATCH'));
  }
});

test('outer success is insufficient when recognition wrappers, counts or nested statuses are ambiguous', async t => {
  for (const data of [{}, { infos: [] }, { infos: [info()] }, { infos: [{ info: info() }] },
    { infos: [{ ret: { ret: '0' }, info: info('01') }] }, { infos: [{ ret: { ret: '0' }, info: info(infoId + '\n') }] },
    { infos: [{ ret: { ret: '0' }, info: info() }], fail: 'false' },
    { infos: [{ ret: { ret: '0' }, info: info() }], res_base: {} }]) {
    const f = await uploaded(t, [success(data)]); const ack = await f.admission.save(f.upload);
    assert.throws(() => f.admission.validateRecognition(ack, facts), failure('OA_INVOICE_ADMISSION_RESPONSE_INVALID'));
  }
  for (const data of [{ infos: [{ ret: { ret: '0' }, info: info() }], fail: true },
    { infos: [{ ret: { ret: '0' }, info: info() }], res_base: { ret: '7', message: CANARY } }]) {
    const f = await uploaded(t, [success(data)]); const ack = await f.admission.save(f.upload);
    assert.deepEqual(ack.knownIds, []);
    assert.throws(() => f.admission.validateRecognition(ack, facts), failure('OA_INVOICE_ADMISSION_REJECTED'));
  }
});

test('stored verification requires one explicit exact-ID success and retains full buyer evidence internally', async t => {
  const valid = { ret: { ret: '0' }, info: info() };
  const wrongBuyer = info(); wrongBuyer.comm_info.buyer.company = 'Another Company';
  for (const [rows, code] of [
    [[], 'OA_INVOICE_ADMISSION_RESPONSE_INVALID'], [[valid, valid], 'OA_INVOICE_ADMISSION_RESPONSE_INVALID'],
    [[{ info: info() }], 'OA_INVOICE_ADMISSION_RESPONSE_INVALID'],
    [[{ ret: { ret: '0' }, info: info('17') }], 'OA_INVOICE_ADMISSION_RESPONSE_INVALID'],
    [[{ ...valid, info: { ...info(), fid: '17' } }], 'OA_INVOICE_ADMISSION_RESPONSE_INVALID'],
    [[{ ret: { ret: '1705', message: CANARY }, info: info() }], 'OA_INVOICE_DUPLICATE'],
    [[{ ret: { ret: '0' }, info: wrongBuyer }], 'OA_INVOICE_FACT_MISMATCH'],
  ] as const) {
    const f = fixture(t, [success({ infos: rows })]);
    await assert.rejects(f.admission.verifyStored(infoId, facts), failure(code)); assert.equal(f.calls.length, 1);
  }
  const f = fixture(t, [recognized()]); await f.admission.verifyStored(infoId, facts);
  assert.deepEqual(f.calls[0], { method: 'POST', path: '/api/inc/biz/v1/get', tenantKey, query: { userid: operatorId }, json: { ids: [infoId], userid: operatorId } });
});

test('before-dispatch cancellation/staleness stops HTTP; acknowledged IDs survive late cancellation for ledger recording', async t => {
  const snapshot = await original(t);
  const before = new AbortController(); before.abort(); const cancelled = fixture(t, [], before.signal);
  await assert.rejects(cancelled.admission.upload(snapshot), failure('CANCELLED', 130)); assert.equal(cancelled.calls.length, 0);
  const stale = fixture(t, []); stale.invalidate();
  await assert.rejects(stale.admission.upload(snapshot), failure('OA_OPERATOR_VERIFICATION_STALE')); assert.equal(stale.calls.length, 0);
  const during = new AbortController();
  const late = fixture(t, [() => { during.abort(); return success(uploadData); }], during.signal);
  const ack = await late.admission.upload(snapshot); assert.deepEqual(ack.knownIds, ['file-1']);
  assert.throws(() => late.admission.validateUpload(ack), failure('CANCELLED', 130));
  const lateActor = fixture(t, [() => { lateActor.invalidate(); return success(uploadData); }]);
  const acknowledged = await lateActor.admission.upload(snapshot); assert.deepEqual(acknowledged.knownIds, ['file-1']);
  assert.throws(() => lateActor.admission.validateUpload(acknowledged), failure('OA_OPERATOR_VERIFICATION_STALE'));
  const afterSave = new AbortController();
  const saved = await uploaded(t, [() => { afterSave.abort(); return recognized(); }], afterSave.signal);
  const saveAck = await saved.admission.save(saved.upload); assert.deepEqual(saveAck.knownIds, [infoId]);
  assert.throws(() => saved.admission.validateRecognition(saveAck, facts), failure('CANCELLED', 130));
});

test('invalid expected facts are rejected before stored reads, without accepting identity aliases or missing money', async t => {
  const f = fixture(t, []);
  for (const value of [{ ...facts, number: '0'.repeat(20) }, { ...facts, date: '2026-02-30' }, { ...facts, totalAmount: '1218' },
    { ...facts, totalAmount: '0.00' }, { ...facts, buyer: '' }, { ...facts, buyer: 'Synthetic\nCompany' }, { ...facts, userid: operatorId }]) {
    await assert.rejects(f.admission.verifyStored(infoId, value as AdmissionExpectedFacts), failure('OA_INVOICE_ADMISSION_INPUT_INVALID', 2));
  }
  assert.equal(f.calls.length, 0);
});
