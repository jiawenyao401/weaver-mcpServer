import type { FileReadPolicy } from '../../runtime/file-read-policy.js';
import { MAX_OA_MATERIAL_FILES, OA_INSPECT_MEDIA_TYPES, snapshotOaMaterials } from './attachments.js';
import { MAX_OA_ATTACHMENT_BYTES } from './transport.js';

const batch = { type: 'array', minItems: 1, maxItems: MAX_OA_MATERIAL_FILES };

export const oaFileInspectInputSchema = {
  type: 'object', additionalProperties: false, required: ['paths'],
  properties: { paths: { ...batch, items: { type: 'string', minLength: 1, maxLength: 4096 } } },
};

export const oaFileInspectOutputSchema = {
  type: 'object', additionalProperties: false, required: ['files'],
  properties: { files: { ...batch, items: {
    type: 'object', additionalProperties: false, required: ['index', 'sha256', 'mediaType', 'byteLength'],
    properties: {
      index: { type: 'integer', minimum: 0, maximum: MAX_OA_MATERIAL_FILES - 1 },
      sha256: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' },
      mediaType: { enum: OA_INSPECT_MEDIA_TYPES },
      byteLength: { type: 'integer', minimum: 1, maximum: MAX_OA_ATTACHMENT_BYTES },
    },
  } } },
};

export async function inspectOaFiles(paths: readonly string[], options: { signal: AbortSignal; fileReadPolicy?: FileReadPolicy | undefined }) {
  const files = await snapshotOaMaterials(paths, options);
  return { files: files.map(({ sha256, mediaType, byteLength }, index) => ({ index, sha256, mediaType, byteLength })) };
}
