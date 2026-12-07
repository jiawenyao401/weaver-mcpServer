export interface ErrorOptions {
  exitCode?: number;
  hint?: string;
  retryable?: boolean;
  details?: unknown;
}

export const upstreamStages = ['oa-auth', 'oa-business', 'file-preview', 'invoice-upload', 'invoice-preview', 'invoice-save',
  'invoice-query', 'invoice-inspect', 'invoice-verify', 'workflow-detail', 'workflow-create', 'workflow-save', 'workflow-submit'] as const;
export type UpstreamStage = typeof upstreamStages[number];
export interface UpstreamError { readonly code: string; readonly stage: UpstreamStage }
const upstreamCodePattern = /^[1-9][0-9]{0,9}(?![\s\S])/;
export const upstreamErrorSchema = { type: 'object', additionalProperties: false, required: ['code', 'stage'],
  properties: { code: { type: 'string', pattern: upstreamCodePattern.source }, stage: { enum: upstreamStages } } };
const upstreamErrors = new WeakMap<object, UpstreamError>();

/** A closed numeric code and internal stage are the only upstream values safe to project. */
export function copyUpstreamError(value: unknown): UpstreamError | undefined {
  try {
    if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).length !== 2) return undefined;
    const code = Object.getOwnPropertyDescriptor(value, 'code'), stage = Object.getOwnPropertyDescriptor(value, 'stage');
    if (!code || !('value' in code) || !stage || !('value' in stage) ||
        typeof code.value !== 'string' || !upstreamCodePattern.test(code.value) || !upstreamStages.includes(stage.value)) return undefined;
    return Object.freeze({ code: code.value, stage: stage.value as UpstreamStage });
  } catch { return undefined; }
}

/** Brand only codes extracted at the transport boundary, never arbitrary error details or text. */
export function withUpstreamError<T extends CliError>(error: T, code: unknown, stage: UpstreamStage): T {
  const diagnostic = copyUpstreamError({ code: typeof code === 'number' && Number.isSafeInteger(code) ? String(code) : code, stage });
  if (diagnostic) upstreamErrors.set(error, diagnostic);
  return error;
}
export function readUpstreamError(error: unknown): UpstreamError | undefined {
  return error !== null && typeof error === 'object' ? upstreamErrors.get(error) : undefined;
}

/** Messages and details must be public-safe; never pass upstream bodies or secrets. */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly hint?: string;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: string, message: string, options: ErrorOptions = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = options.exitCode ?? 2;
    this.retryable = options.retryable ?? false;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function publicError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  return new CliError('INTERNAL_ERROR', 'The command could not be completed.', {
    exitCode: 70,
    hint: 'Check the installation and run huaqing doctor. No internal error details were printed.',
  });
}
