import { Server, WebStandardStreamableHTTPServerTransport, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { findOperation, mcpToolName } from '../catalog/operations.js';
import { createToolExecutor } from '../mcp-server/operations.js';
import { CliError } from '../runtime/errors.js';
import { version } from '../runtime/version.js';
import { authenticate, type ServiceConfig } from './config.js';
import { materialTransfer, provisionMaterialRoot, remoteSchema, remoteMaterialOutput, resolveMaterialInputs,
  startMaterialDownload } from './materials.js';
import { authActionFor, authTools, businessInvocation, publicServiceFailure, runAuthTool } from './auth-tools.js';

function downloadSchema<T>(value: T): T {
  const schema = structuredClone(value) as { oneOf?: { properties?: { data?: unknown } }[] };
  const success = schema.oneOf?.[0]?.properties;
  if (success?.data) success.data = remoteSchema(success.data);
  return schema as T;
}

function writeEmpty(response: ServerResponse, status: number): void {
  if (!response.headersSent) response.writeHead(status, { 'Cache-Control': 'no-store' });
  response.end();
}

async function respond(request: IncomingMessage, response: ServerResponse, config: ServiceConfig): Promise<void> {
  if (request.url === '/healthz' && request.method === 'GET') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end('{"ok":true}\n');
    return;
  }
  const transferring = request.url === '/materials' || request.url?.startsWith('/materials/');
  if (request.url !== '/mcp' && !transferring) { writeEmpty(response, 404); return; }
  const origin = request.headers.origin;
  if (origin !== undefined && !config.allowedOrigins?.includes(origin)) { writeEmpty(response, 403); return; }
  const principal = authenticate(config, request.headers.authorization);
  if (!principal) {
    response.setHeader('WWW-Authenticate', 'Bearer realm="oa-mcp-server"');
    writeEmpty(response, 401);
    return;
  }
  if (transferring) { await materialTransfer(request, response, config, principal); return; }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    writeEmpty(response, 405);
    return;
  }
  const root = await provisionMaterialRoot(config, principal);
  const onClose = new AbortController();
  response.once('close', () => onClose.abort());
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 4 * 1024 * 1024 });
  const server = new Server({ name: 'oa-mcp-server', version }, { capabilities: { tools: {} },
    cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' } } });
  server.onerror = () => {};
  async function business(signal: AbortSignal, readCredentials: boolean, requireApp = false) {
    if (!principal!.tools.length) return;
    const context = readCredentials ? await businessInvocation(config, principal!, signal, requireApp) : { config: config.runtime };
    return createToolExecutor({ config: context.config, timeoutMs: config.timeoutMs,
      profile: principal!.profile, tools: principal!.tools, allowWrite: principal!.allowWrite,
      fileRoots: [root], downloadRoots: [root],
      ...(principal!.recoveryOperations ? { recoveryOperations: principal!.recoveryOperations } : {}) });
  }
  server.setRequestHandler('tools/list', async (method, ctx) => {
    if (method.params?.cursor) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unexpected cursor.');
    const signal = AbortSignal.any([ctx.mcpReq.signal, onClose.signal]);
    const executor = await business(signal, false);
    const tools = (await executor?.list() ?? []).map(tool => ({
      ...tool,
      ...(tool.name === 'huaqing_oa_file_download'
        ? { description: 'Download an authorized OA attachment into private material storage. Fetch the returned material ID.' }
        : tool.name === 'huaqing_oa_expense_invoice_save'
          ? { description: tool.description + ' OCR PDF materials require an explicit expenseType. The service verifies the stored filename and content before sending the original to OA.' }
          : {}),
      inputSchema: remoteSchema(tool.inputSchema) as typeof tool.inputSchema,
      ...(tool.outputSchema && tool.name === 'huaqing_oa_file_download'
        ? { outputSchema: downloadSchema(tool.outputSchema) } : {}),
    }));
    return { tools: principal.manageAuth ? [...authTools, ...tools] : tools };
  });
  server.setRequestHandler('tools/call', async (method, ctx) => {
    const { name, arguments: input } = method.params;
    const signal = AbortSignal.any([ctx.mcpReq.signal, onClose.signal]);
    const action = authActionFor(name);
    if (action !== undefined) {
      const audit = { event: 'oa-auth', action, profile: principal.profile };
      if (!principal.manageAuth) {
        process.stderr.write(JSON.stringify({ ...audit, outcome: 'denied' }) + '\n');
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The requested tool is unavailable.');
      }
      const result = await runAuthTool(config, principal, action, input, signal);
      process.stderr.write(JSON.stringify({ ...audit, outcome: result.isError ? 'failed' : 'complete',
        exitCode: result._meta?.['huaqing/exitCode'] }) + '\n');
      return result;
    }
    const id = principal.tools.find(operation => mcpToolName(operation) === name);
    if (!id) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The requested tool is unavailable.');
    try {
      const permitted = await business(signal, false);
      if (!(await permitted?.list())?.some(tool => tool.name === name)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'The requested tool is unavailable.');
      }
      const requiresOa = findOperation(id)?.mcp?.requires === 'oa';
      const local = ['operations.status', 'oa.identity.show', 'auth.status'].includes(id);
      const executor = await business(signal, requiresOa && !local, requiresOa && !local);
      const paths = new Map<string, string>();
      const materialInput = findOperation(id)?.mcp?.files !== undefined || id.startsWith('operations.');
      let prepared: unknown;
      try { prepared = materialInput ? await resolveMaterialInputs(input, root, paths) : input; }
      catch (error) {
        if (id === 'operations.reconcile' && error instanceof CliError && error.code === 'OA_MATERIAL_INVALID') {
          throw new CliError('OA_RECOVERY_MATERIAL_UNAVAILABLE', 'The original material is no longer accessible to this caller.',
            { exitCode: 6, hint: 'Use operations.status with the original execution ID and verify the recorded OA object before taking further action.' });
        }
        throw error;
      }
      if (name === 'huaqing_oa_file_download' && prepared && typeof prepared === 'object' && 'input' in prepared &&
          prepared.input !== null && typeof prepared.input === 'object' && !Array.isArray(prepared.input)) {
        const download = await startMaterialDownload(root);
        let published = false;
        try {
          Object.assign(prepared.input, { targetPath: download.path });
          const result = await executor!.call(name, prepared, signal);
          if (result.isError) return result;
          const data = (result.structuredContent as { data: { bytes: number; sha256: string } }).data;
          await download.publish(data.bytes, data.sha256);
          published = true;
          paths.set(download.path, download.id);
          const output = remoteMaterialOutput(result.structuredContent, paths);
          return { ...result, structuredContent: output as typeof result.structuredContent,
            content: [{ type: 'text', text: JSON.stringify(output) }] };
        } finally { if (!published) await download.cancel(); }
      }
      const result = await executor!.call(name, prepared, signal);
      if (!paths.size) return result;
      const output = remoteMaterialOutput(result.structuredContent, paths);
      return { ...result, structuredContent: output as typeof result.structuredContent,
        content: [{ type: 'text', text: JSON.stringify(output) }] };
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      if (error instanceof CliError) return publicServiceFailure(id, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'The OA operation could not be completed.');
    }
  });
  await server.connect(transport);
  try {
    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'content-length', 'mcp-protocol-version']) {
      const value = request.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const webRequest = new Request('https://oa-mcp.invalid/mcp', {
      method: request.method, headers, signal: onClose.signal,
      body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: 'half',
    } as RequestInit);
    const result = await transport.handleRequest(webRequest);
    response.writeHead(result.status, { ...Object.fromEntries(result.headers), 'Cache-Control': 'no-store' });
    if (result.body) await pipeline(Readable.fromWeb(result.body as Parameters<typeof Readable.fromWeb>[0]), response);
    else response.end();
  } finally { await server.close(); }
}

export async function startService(config: ServiceConfig) {
  const handler = (request: IncomingMessage, response: ServerResponse) => {
    void respond(request, response, config).catch(() => writeEmpty(response, 500));
  };
  const server = config.tls ? createTlsServer({
    cert: await readFile(config.tls.certificate), key: await readFile(config.tls.privateKey),
    minVersion: 'TLSv1.2',
  }, handler) : createServer(handler);
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listenPort, config.listenHost, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server;
}
