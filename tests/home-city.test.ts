import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { homeCityCatalogFingerprint, homeCityCatalogSha256, searchHomeCities, validateHomeCityOption } from '../src/providers/oa/home-city.js';
import { hashWriteInput } from '../src/runtime/write-execution.js';

const chengdu = { optionId: '691955639858126848,691956554887487506,691956554887487508', content: '中国/四川省/成都市' };
const shenzhen = { optionId: '691955639858126848,691956413153566728,691956421651226644', content: '中国/广东省/深圳市' };
test('packaged source snapshot identity and semantic fingerprint are fixed and all 369 exact City pairs validate', () => {
  const bytes = readFileSync(new URL('../src/providers/oa/assets/home-city-options.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), homeCityCatalogSha256);
  assert.equal(hashWriteInput(JSON.parse(bytes.toString('utf8'))), homeCityCatalogFingerprint);
  const all = searchHomeCities({ query: '中国', limit: 100 });
  assert.equal(all.matchedCount, 369); assert.equal(all.items.length, 100); assert.equal(all.truncated, true);
  const snapshot = JSON.parse(bytes.toString('utf8'));
  for (const province of snapshot.provinces) for (const city of province.cities) {
    assert.deepEqual(validateHomeCityOption({ optionId: city.optionId, content: city.content }), { optionId: city.optionId, content: city.content });
  }
});
test('city search is offline, bounded and preserves ambiguity rather than picking the first result', () => {
  const exact = searchHomeCities({ query: '四川省 成都市' });
  assert.equal(exact.matchedCount, 1); assert.equal(exact.items[0]!.optionId, chengdu.optionId); assert.equal(exact.items[0]!.content, chengdu.content); assert.equal(exact.truncated, false);
  const ambiguous = searchHomeCities({ query: '中国', limit: 1 }); assert.equal(ambiguous.items.length, 1); assert.equal(ambiguous.matchedCount, 369); assert.equal(ambiguous.truncated, true);
  assert.deepEqual(searchHomeCities({ query: '武侯区' }).items, []);
  assert.deepEqual(searchHomeCities({ query: '不存在的城市' }).items, []);
  assert.equal(searchHomeCities({ query: shenzhen.optionId }).items[0]!.content, shenzhen.content);
  assert.equal(searchHomeCities({ query: '北京市' }).items[0]!.content, '中国/北京市/北京市');
});
test('city pairing rejects labels from a different row, truncated cascades, district IDs, added overrides and malformed inputs', () => {
  for (const bad of [{ ...chengdu, content: shenzhen.content }, { ...chengdu, content: chengdu.content + ' ' },
    { ...chengdu, optionId: chengdu.optionId.split(',').slice(0, 2).join(',') }, { ...chengdu, optionId: '510000,510100,510107' },
    { ...chengdu, endpoint: 'https://arbitrary.invalid' }, { optionId: 123, content: chengdu.content }, null]) {
    assert.throws(() => validateHomeCityOption(bad), { code: 'OA_CITY_INPUT_INVALID', exitCode: 2 });
  }
  assert.deepEqual(validateHomeCityOption(chengdu), chengdu);
});
test('city queries reject getters, unknown fields, control characters and invalid limits without returning input values', () => {
  for (const bad of [{}, { query: null }, { query: '' }, { query: '   ' }, { query: '成都市\n' }, { query: '\ud800' },
    { query: '中'.repeat(101) }, { query: '成都', limit: 0 }, { query: '成都', limit: 1.5 }, { query: '成都', limit: 101 },
    { query: '成都', sourcePath: '/arbitrary/private-path' }]) {
    assert.throws(() => searchHomeCities(bad as never), { code: 'OA_CITY_INPUT_INVALID', exitCode: 2 });
  }
  let reads = 0; const bad = { get query() { reads++; return '成都'; } };
  assert.throws(() => searchHomeCities(bad), { code: 'OA_CITY_INPUT_INVALID' }); assert.equal(reads, 0);
});
test('returned city records are isolated snapshots and cannot alter later validation or discovery', () => {
  const result = searchHomeCities({ query: '成都市' }); result.items[0]!.content = '改写';
  assert.deepEqual(validateHomeCityOption(chengdu), chengdu);
  assert.equal(searchHomeCities({ query: '成都市' }).items[0]!.content, chengdu.content);
});
