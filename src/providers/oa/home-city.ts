import snapshot from './assets/home-city-options.json' with { type: 'json' };
import { CliError } from '../../runtime/errors.js';
import { hashWriteInput } from '../../runtime/write-execution.js';

/** Source snapshot only; no legacy runtime, local-path override, service or inferred district mappings. */
export const homeCityCatalogSha256 = '71c6ecf1773f32cab7303de8acb4718b3458e8f9eba7dbbab4d07c7c03b2e73d';
export const homeCityCatalogFingerprint = hashWriteInput(snapshot);
const expectedFingerprint = 'a4cab1a874adad70def3a2ca8144ec509a7c0e58dc786881a2a0b692dfb2e747';
export interface HomeCityOption { optionId: string; content: string }
export interface HomeCityRecord extends HomeCityOption { countryName: string; provinceName: string; cityName: string }
const text = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001F\\u007F]' } };
export const homeCitySearchInputSchema = { type: 'object', additionalProperties: false, required: ['query'], properties: {
  query: text, limit: { type: 'integer', minimum: 1, maximum: 100 },
} };
export const homeCitySearchOutputSchema = { type: 'object', additionalProperties: false,
  required: ['query', 'items', 'matchedCount', 'truncated', 'catalogSha256'], properties: {
    query: text, items: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false,
      required: ['optionId', 'content', 'countryName', 'provinceName', 'cityName'], properties: {
        optionId: { type: 'string', maxLength: 386, pattern: '^[1-9][0-9]{0,127},[1-9][0-9]{0,127},[1-9][0-9]{0,127}(?![\\s\\S])' },
        content: text, countryName: text, provinceName: text, cityName: text,
      } } }, matchedCount: { type: 'integer', minimum: 0, maximum: 369 }, truncated: { type: 'boolean' },
    catalogSha256: { const: homeCityCatalogSha256 },
  } };
let records: readonly HomeCityRecord[] | undefined;
let byId: ReadonlyMap<string, HomeCityRecord> | undefined;
function corrupt(): never { throw new CliError('OA_CITY_CATALOG_INVALID', 'The packaged OA city catalog is invalid or changed.', { exitCode: 6 }); }
function invalid(): never { throw new CliError('OA_CITY_INPUT_INVALID', 'Use a bounded city query or an exact optionId/content pair from the packaged OA catalog.', { exitCode: 2 }); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,127}$/u.exec(value)?.[0] === value; }
function name(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 100 && value.trim() === value &&
  Buffer.from(value, 'utf8').toString('utf8') === value && !/[\u0000-\u001F\u007F]/u.test(value); }

function catalog(): readonly HomeCityRecord[] {
  if (records) return records;
  if (homeCityCatalogFingerprint !== expectedFingerprint || snapshot.schemaVersion !== 1 || snapshot.source !== 'administrative_area.sql' ||
    !name(snapshot.countryName) || !id(snapshot.countryId) || !Array.isArray(snapshot.provinces) || snapshot.provinces.length !== 34) corrupt();
  const out: HomeCityRecord[] = [], provinceIds = new Set<string>();
  for (const province of snapshot.provinces) {
    if (!name(province.provinceName) || !id(province.provinceId) || provinceIds.has(province.provinceId) ||
      province.optionId !== `${snapshot.countryId},${province.provinceId}` || province.content !== `${snapshot.countryName}/${province.provinceName}` ||
      !Array.isArray(province.cities) || !province.cities.length) corrupt();
    provinceIds.add(province.provinceId);
    for (const city of province.cities) {
      if (!name(city.cityName) || !id(city.cityId) || city.optionId !== `${snapshot.countryId},${province.provinceId},${city.cityId}` ||
        city.content !== `${snapshot.countryName}/${province.provinceName}/${city.cityName}`) corrupt();
      out.push(Object.freeze({ countryName: snapshot.countryName, provinceName: province.provinceName, cityName: city.cityName,
        optionId: city.optionId, content: city.content }));
    }
  }
  if (out.length !== 369 || new Set(out.map(record => record.optionId)).size !== out.length) corrupt();
  records = Object.freeze(out); byId = new Map(out.map(record => [record.optionId, record]));
  return records;
}

/** A City label and its three IDs must belong to the same recorded country/province/city row. */
export function validateHomeCityOption(value: unknown): HomeCityOption {
  try { hashWriteInput(value); } catch { return invalid(); }
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.optionId !== 'string' || typeof value.content !== 'string') invalid();
  catalog();
  const record = byId!.get(value.optionId);
  if (!record || value.content !== record.content) invalid();
  return { optionId: record.optionId, content: record.content };
}

/** Offline candidates only. Ambiguity remains visible; this never selects the first result or encodes a county as a city. */
export function searchHomeCities(input: { query: string; limit?: number }): { query: string; items: HomeCityRecord[]; matchedCount: number; truncated: boolean; catalogSha256: string } {
  try { hashWriteInput(input); } catch { return invalid(); }
  if (!object(input) || Object.keys(input).some(key => !['query', 'limit'].includes(key)) || typeof input.query !== 'string' || /[\u0000-\u001F\u007F]/u.test(input.query) || !name(input.query.trim()) ||
    input.query.length > 100 || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)) invalid();
  const query = input.query.normalize('NFC').trim(), tokens = query.split(/\s+/u), limit = input.limit ?? 20;
  const matches = catalog().filter(record => tokens.every(token => record.content.includes(token) || record.optionId === token));
  return { query, items: matches.slice(0, limit).map(record => ({ ...record })), matchedCount: matches.length,
    truncated: matches.length > limit, catalogSha256: homeCityCatalogSha256 };
}
