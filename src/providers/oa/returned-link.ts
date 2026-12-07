import { unescape as decodePercentEscapes } from 'node:querystring';
import { CliError } from '../../runtime/errors.js';

const maxLinkLength = 16384;
const oaCredentialParameter = /^(?:accesstoken|acesstoken|refreshtoken|appkey|appsecret|authorization)$/u;

function invalidLink(): never {
  throw new CliError('OA_LINK_RESPONSE_INVALID', 'OA returned an unsupported link or exposed a session credential.', { exitCode: 6 });
}

/** Validate links as returned data. Preserve the original signature encoding. */
export function parseOaReturnedLink(raw: unknown, options: { allowRootRelative?: boolean } = {}): string {
  const rootRelative = options.allowRootRelative === true && typeof raw === 'string' && /^\/(?!\/)/u.test(raw);
  if (typeof raw !== 'string' || raw.length > maxLinkLength ||
      (!rootRelative && !/^https?:\/\/[^/?#]/iu.test(raw)) || /[\\\s\p{Cc}]/u.test(raw)) invalidLink();
  let url: URL;
  try { url = new URL(raw, rootRelative ? 'https://oa-relative.invalid' : undefined); } catch { return invalidLink(); }
  if (!url.hostname || url.username || url.password ||
      [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()]
        .some(key => oaCredentialParameter.test(key.toLowerCase().replace(/[-_.]/gu, '')))) invalidLink();
  return raw;
}

/** The transport holds the active credential and checks these link-bearing responses before projection. */
export function rejectOaSessionEcho(body: Record<string, unknown>, token: string): void {
  const values: unknown[] = [body];
  while (values.length) {
    const value = values.pop();
    if (typeof value === 'string') {
      if (value.includes(token) || (value.includes('%') && decodePercentEscapes(value).includes(token))) invalidLink();
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) values.push(key, child);
    }
  }
}
