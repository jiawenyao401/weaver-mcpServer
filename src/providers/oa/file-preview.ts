import { Ajv } from 'ajv';
import { CliError } from '../../runtime/errors.js';
import { verifyOaOperator } from './identity.js';
import { parseOaReturnedLink } from './returned-link.js';
import { withOaClient, type OaInvocationContext } from './session.js';
import { isOaFileId } from './transport.js';

const fileId = { type: 'string', pattern: '^[1-9][0-9]{0,18}(?![\\s\\S])' };
const plugTypes = ['WPS_MIDDLE_STATION_GENERIC', 'YOZO_FCS'] as const;
const plugType = { type: 'string', enum: plugTypes };

export const oaFilePreviewInputSchema = {
  type: 'object', additionalProperties: false, required: ['fileId', 'plugType'], properties: { fileId, plugType },
};
export const oaFilePreviewOutputSchema = {
  type: 'object', additionalProperties: false, required: ['fileId', 'plugType', 'previewUrl'],
  properties: { fileId, plugType, previewUrl: { type: 'string', minLength: 1, maxLength: 16384 } },
};

interface PreviewInput { fileId: string; plugType: typeof plugTypes[number] }
const validatePreview = new Ajv({ strict: true, ownProperties: true }).compile<PreviewInput>(oaFilePreviewInputSchema);

/** Retrieve the URL issued by the chosen OA preview service without requesting that URL. */
export async function runOaFilePreview(raw: unknown, context: OaInvocationContext) {
  if (!validatePreview(raw) || !isOaFileId(raw.fileId)) {
    throw new CliError('OA_FILE_PREVIEW_INPUT_INVALID', 'Provide an exact OA file ID and a supported preview plugin.', { exitCode: 2 });
  }
  const { fileId, plugType } = raw;
  return withOaClient(context, async client => {
    const operator = await verifyOaOperator(client);
    const exactFileId = (JSON as JSON & { rawJSON(text: string): object }).rawJSON(fileId);
    const response = await client.request({ method: 'POST', path: '/api/file/online/getFilePreviewUrl',
      query: operator.query(), json: { fileId: exactFileId, plugType } });
    operator.query();
    const data = response.data;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new CliError('OA_FILE_PREVIEW_RESPONSE_INVALID', 'OA returned missing or invalid preview data.', { exitCode: 6 });
    }
    return { fileId, plugType, previewUrl: parseOaReturnedLink((data as Record<string, unknown>).previewUrl) };
  }, { requireOperator: true });
}
