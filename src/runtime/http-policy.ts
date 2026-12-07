import { isIP } from 'node:net';

/** Canonical RFC1918 IPv4 literals only; this never resolves a hostname. */
export function isPrivateHttpUrl(input: string, url: URL): boolean {
  const hostname = url.hostname;
  if (isIP(hostname) !== 4) return false;
  const authority = /^http:\/\/([^/?#]+)/iu.exec(input)?.[1];
  if (authority?.split(':')[0] !== hostname) return false;
  const [first, second] = hostname.split('.').map(Number);
  return first === 10 || (first === 172 && second! >= 16 && second! <= 31) || (first === 192 && second === 168);
}
