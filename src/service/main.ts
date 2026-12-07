import { once } from 'node:events';
import { readServiceConfig } from './config.js';
import { startService } from './http.js';

async function main(): Promise<void> {
  const config = process.argv[2];
  if (!config || process.argv.length !== 3) throw new Error('Pass the absolute path to the service deployment configuration.');
  const server = await startService(await readServiceConfig(config));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The service could not bind an Internet socket.');
  process.stdout.write(JSON.stringify({ ready: true, port: address.port }) + '\n');
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try { await once(server, 'close'); }
  finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

void main().catch(() => {
  process.stderr.write('OA MCP service failed to start or stopped unexpectedly. Check the private deployment configuration.\n');
  process.exitCode = 1;
});
