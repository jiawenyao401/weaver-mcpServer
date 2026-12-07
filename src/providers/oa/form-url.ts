import type { OaConnectionConfig } from '../../runtime/config.js';
import { executionIdSchema } from '../../runtime/write-execution.js';

export const oaFormUrlSchema = { type: ['string', 'null'], pattern: '^https?://' };

export interface OaWorkflowWriteReceipt {
  requestId: string;
  state: 'draft-saved' | 'submitted';
  formUrl: string | null;
  executionId: string;
}

export const oaWorkflowWriteReceiptSchema = { anyOf: [{ type: 'null' }, {
  type: 'object', additionalProperties: false, required: ['requestId', 'state', 'formUrl', 'executionId'],
  properties: { requestId: { type: 'string', pattern: '^[1-9][0-9]{0,127}$' }, state: { enum: ['draft-saved', 'submitted'] },
    formUrl: oaFormUrlSchema, executionId: executionIdSchema },
}] };

export function oaWorkflowWriteReceipt(requestId: string | null, state: OaWorkflowWriteReceipt['state'] | null,
  formUrl: string | null, execution: { executionId: string } | null): OaWorkflowWriteReceipt | null {
  return requestId === null || state === null || execution === null
    ? null : { requestId, state, formUrl, executionId: execution.executionId };
}

/** Browser navigation uses only the configured Web address and the confirmed OA request ID. */
export function oaFormUrl(connection: Pick<OaConnectionConfig, 'webBaseUrl'> | undefined, requestId: string | null): string | null {
  if (!connection?.webBaseUrl || requestId === null || !/^[1-9][0-9]{0,127}(?![\s\S])/u.test(requestId)) return null;
  const url = new URL(connection.webBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/sp/workflow/flowpage/view/${requestId}`;
  url.search = '';
  url.hash = '';
  return url.href;
}
