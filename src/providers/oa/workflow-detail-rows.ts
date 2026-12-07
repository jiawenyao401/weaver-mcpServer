import type { OaWorkflowDraftPolicy } from '../../runtime/config.js';
import { CliError } from '../../runtime/errors.js';
import type { OaFormField } from './form.js';
import type { readOaDraftRows } from './workflow-draft-state.js';
import { normalizedWorkflowFieldValue, readWorkflowFieldValue, sameWorkflowFieldValue } from './workflow-field-value.js';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' };
const index = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const next = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S', not: { pattern: '[\\u0000-\\u001f\\u007f]' } };
const cellInput = { type: 'object', additionalProperties: false, required: ['fieldId', 'expected', 'value'],
  properties: { fieldId: id, expected: { type: ['string', 'null'], maxLength: 4096 }, value: next } };
export const detailRowsInputSchema = { type: 'array', minItems: 1, maxItems: 32, items: {
  type: 'object', additionalProperties: false, required: ['action', 'subFormId', 'dataIndex', 'fields'],
  properties: { action: { enum: ['add', 'update'] }, subFormId: id, rowId: id, dataIndex: index,
    fields: { type: 'array', minItems: 1, maxItems: 32, items: cellInput } } } };
export const detailRowsContextSchema = { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false,
  required: ['subFormId', 'dataIndex', 'rowId', 'fields'], properties: { subFormId: id, dataIndex: index,
    rowId: { anyOf: [id, { type: 'null' }] }, fields: { type: 'array', maxItems: 1000, items: {
      type: 'object', additionalProperties: false, required: ['fieldId', 'value'], properties: {
        fieldId: id, value: { type: ['string', 'null'], maxLength: 4096 } } } } } } };
export interface DetailRowChange {
  action: 'add' | 'update'; subFormId: string; dataIndex: number; rowId?: string;
  fields: { fieldId: string; expected: string | null; value: string }[];
}
type Definitions = NonNullable<OaWorkflowDraftPolicy['detailFields']>;
type Cells = ReturnType<typeof readOaDraftRows>;

function invalid(): never {
  throw new CliError('OA_WORKFLOW_DETAIL_ROW_CHANGED', 'The selected detail row, its original value or its identity could not be verified. Read the draft context again.', { exitCode: 6 });
}
export function validateDetailChanges(changes: DetailRowChange[], badInput: () => never) {
  const keys = new Set<string>();
  let count = 0;
  for (const row of changes) {
    const key = row.subFormId + ':' + row.dataIndex;
    if (keys.has(key) || (row.action === 'update') !== Boolean(row.rowId) || new Set(row.fields.map(cell => cell.fieldId)).size !== row.fields.length) badInput();
    keys.add(key);
    count += row.fields.length;
    for (const cell of row.fields) {
      if (cell.value === cell.expected || row.action === 'add' && cell.expected !== null) badInput();
    }
  }
  if (count > 32) badInput();
}

export function verifiedDetailFields(definitions: Definitions, fields: readonly OaFormField[]) {
  const byId = new Map(fields.map(f => [f.fieldId, f]));
  return new Map(definitions.map(definition => {
    const field = byId.get(definition.fieldId);
    if (!field || field.subFormId !== definition.subFormId || field.deleted !== false || field.componentKey !== definition.componentKey) invalid();
    return [field.fieldId, definition];
  }));
}

function detailGroups(cells: Cells) {
  const groups = new Map<string, { subFormId: string; dataIndex: number; rowId: string | null; cells: Cells }>();
  for (const cell of cells) {
    if (cell.subFormId === '-1') continue;
    const dataIndex = Number(cell.row.dataIndex);
    if (!Number.isSafeInteger(dataIndex) || dataIndex < 1) invalid();
    const key = cell.subFormId + ':' + dataIndex;
    const group = groups.get(key) ?? { subFormId: cell.subFormId, dataIndex, rowId: null, cells: [] };
    const rowId = cell.row.rowId ?? cell.row.rowid;
    if (typeof rowId === 'string') group.rowId = rowId; // readOaDraftRows has verified all aliases and physical identities.
    group.cells.push(cell);
    groups.set(key, group);
  }
  return groups;
}

export function visibleDetailRows(cells: Cells, allowed: ReturnType<typeof verifiedDetailFields>) {
  const result = [];
  const sections = new Set([...allowed.values()].map(field => field.subFormId));
  for (const { subFormId, dataIndex, rowId, cells: rowCells } of detailGroups(cells).values()) {
    if (!sections.has(subFormId)) continue;
    const fields = [];
    for (const cell of rowCells) {
      const definition = allowed.get(cell.fieldId);
      if (!definition) continue;
      const value = readWorkflowFieldValue(definition.componentKey, cell.row, invalid);
      if (value !== null && typeof value !== 'string') invalid();
      fields.push({ fieldId: cell.fieldId, value });
    }
    result.push({ subFormId, dataIndex, rowId, fields });
  }
  return result.sort((a, b) => a.subFormId.localeCompare(b.subFormId) || a.dataIndex - b.dataIndex);
}

export function planDetailChanges(changes: DetailRowChange[], cells: Cells, allowed: ReturnType<typeof verifiedDetailFields>,
  after: boolean, remainingCellSlots: number) {
  const groups = detailGroups(cells), maxima = new Map<string, number>();
  for (const row of groups.values()) maxima.set(row.subFormId, Math.max(maxima.get(row.subFormId) ?? 0, row.dataIndex));
  const touched = new Set<string>(), newRows = new Set<string>();
  const patch = [];
  for (const change of [...changes].sort((a, b) => a.dataIndex - b.dataIndex)) {
    const key = change.subFormId + ':' + change.dataIndex;
    const group = groups.get(key);
    if (change.action === 'update') {
      if (!group || group.rowId !== change.rowId) invalid();
    } else {
      if (after ? !group : group || change.dataIndex !== (maxima.get(change.subFormId) ?? 0) + 1) invalid();
      maxima.set(change.subFormId, change.dataIndex);
      newRows.add(key);
    }
    for (const field of change.fields) {
      const definition = allowed.get(field.fieldId);
      if (!definition || definition.subFormId !== change.subFormId) invalid();
      const proposed = normalizedWorkflowFieldValue(definition.componentKey, field.value);
      const old = field.expected === null ? null : normalizedWorkflowFieldValue(definition.componentKey, field.expected);
      if (proposed === null || (field.expected !== null && old === null) || sameWorkflowFieldValue(proposed, old)) invalid();
      const current = group?.cells.find(c => c.fieldId === field.fieldId);
      if (!current && --remainingCellSlots < 0) invalid();
      if (!sameWorkflowFieldValue(readWorkflowFieldValue(definition.componentKey, current?.row, invalid), after ? proposed : old)) invalid();
      touched.add(field.fieldId + ':' + change.dataIndex);
      patch.push({ fieldId: field.fieldId, dataIndex: change.dataIndex, content: field.value });
    }
  }
  // OA may instantiate other cells in an appended row. Every previously existing untouched cell remains bound.
  const untouched = cells.filter(cell => !touched.has(cell.key) && !newRows.has(cell.subFormId + ':' + cell.row.dataIndex));
  return { patch, untouched };
}
