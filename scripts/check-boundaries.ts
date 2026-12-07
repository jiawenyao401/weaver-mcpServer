import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const sourceRoot = fileURLToPath(new URL('src/', root));
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8')) as { dependencies: Record<string, string> };
const forbidden = /(?:weaver-work-cli|oa[-_]sdk|(?:^|\/)xasp(?:\/|$))/;
for (const name of Object.keys(manifest.dependencies)) {
  if (forbidden.test(name)) throw new Error(`Legacy runtime dependency: ${name}`);
}
async function inspect(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { await inspect(path); continue; }
    if (!entry.name.endsWith('.ts')) continue;
    const text = await readFile(path, 'utf8');
    const name = relative(sourceRoot, path).replaceAll('\\', '/');
    const imports = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?|\brequire\s*\()\s*['"]([^'"]+)['"]/g)].map(match => match[1]!);
    if (imports.some(specifier => forbidden.test(specifier) || /^(?:\/|[A-Za-z]:|file:)/.test(specifier))) {
      throw new Error(`Non-portable or legacy import in ${name}`);
    }
    if (imports.some(specifier => specifier === 'better-sqlite3') && name !== 'runtime/state.ts') throw new Error(`State persistence must use runtime/state: ${name}`);
    if (imports.some(specifier => specifier === '@napi-rs/keyring') && name !== 'runtime/credentials.ts') throw new Error(`Credential access must use runtime/credentials: ${name}`);
    const compatibilityImports = imports.filter(specifier => specifier.includes('/compat/'));
    if ((name.startsWith('providers/') || ['runtime/state.ts', 'runtime/write-execution.ts'].includes(name)) &&
        (compatibilityImports.length || imports.some(specifier => specifier.includes('/shortcuts/')))) {
      throw new Error(`Provider and ledger code cannot depend on business compatibility code: ${name}`);
    }
    if (!name.startsWith('compat/') && compatibilityImports.some(specifier => !specifier.endsWith('/registry.js'))) {
      throw new Error(`Compatibility code must enter through its registry: ${name}`);
    }
    if ((name.startsWith('shortcuts/') || name.startsWith('compat/')) && /\bfetch\s*\(|\bprocess\.(?:stdout|stderr|env)\b|\bconsole\./.test(text)) {
      throw new Error(`Business adapter bypasses the shared runtime: ${name}`);
    }
  }
}
// File URL conversion keeps Windows drive letters and paths with spaces intact.
await inspect(sourceRoot);
console.log('Module boundaries verified.');
