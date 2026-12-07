import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { catalogSnapshot, findOperation, mcpToolName, oaTaskTitles } from '../src/catalog/operations.js';
import { assertRegistry } from '../src/runtime/execute.js';

assertRegistry();
const path = new URL('../docs/generated/command-catalog.json', import.meta.url);
const content = JSON.stringify(catalogSnapshot(), null, 2) + '\n';
const routesPath = new URL('../skills/huaqing-shared/references/oa-task-routes.md', import.meta.url);
const routes = [
  '# OA 常用任务入口', '',
  '优先选择本次任务与宿主已开放工具匹配的行。工具名称以宿主实际展示为准。其他任务可查所属 Skill。', '',
  '| 任务 | MCP 工具 |', '| --- | --- |',
  ...Array.from(oaTaskTitles, ([id, title]) => {
    const operation = findOperation(id);
    if (!operation?.mcp) throw new Error(`OA task route has no MCP operation: ${id}`);
    return `| ${title} | \`${mcpToolName(id)}\` |`;
  }), '',
].join('\n');
if (process.argv.includes('--check')) {
  if (await readFile(path, 'utf8') !== content) throw new Error('Catalog drift. Run npm run catalog:generate.');
  if (await readFile(routesPath, 'utf8') !== routes) throw new Error('OA Skill route drift. Run npm run catalog:generate.');
} else {
  await mkdir(new URL('../docs/generated/', import.meta.url), { recursive: true });
  await writeFile(path, content);
  await writeFile(routesPath, routes);
}
