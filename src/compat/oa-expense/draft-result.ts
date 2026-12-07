import type { OaDraftResult } from '../../providers/oa/draft-execution.js';

export interface ExpenseDraftObservation {
  serverDefaultsPresent: boolean;
  repeatedNoticeTruncated: boolean;
  position?: { revision: string; travelRowIndices: number[] } | null;
}

export function expenseDraftResult(result: OaDraftResult<ExpenseDraftObservation>, materials: readonly { kind: string }[], missingFacts: readonly string[]) {
  const { observation, ...draft } = result;
  return { ...draft, mode: 'incomplete', businessComplete: false, invoicesLinkedToDraft: false,
    revision: observation?.position?.revision ?? null, travelRowIndices: observation?.position?.travelRowIndices ?? [],
    serverDefaultsPresent: observation?.serverDefaultsPresent ?? null,
    repeatedNoticeTruncated: observation?.repeatedNoticeTruncated ?? null,
    materialCount: materials.length, invoiceMaterialCount: materials.filter(item => item.kind === 'invoice').length,
    missingFacts } as const;
}

export type ExpenseDraftResult = ReturnType<typeof expenseDraftResult>;
