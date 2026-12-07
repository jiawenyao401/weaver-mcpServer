#!/usr/bin/env node
import { Command, CommanderError, Option } from 'commander';
import { randomUUID, createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { catalogSnapshot, findOperation, operations } from './catalog/operations.js';
import { CliError, publicError } from './runtime/errors.js';
import { successEnvelope, failureEnvelope } from './runtime/envelope.js';
import { readInput, saveResult } from './runtime/io.js';
import { execute } from './runtime/execute.js';
import { version } from './runtime/version.js';

interface GlobalOptions {
  format?: string; config?: string; profile?: string; input?: string; json?: string;
  nonInteractive?: boolean; timeout?: string; output?: string;
  yes?: boolean; idempotencyKey?: string; dryRun?: boolean;
}

const argv = process.argv.slice(2);
const prefix = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
let format = prefix.some((arg, i) => arg === '--format=json' || (arg === '--format' && prefix[i + 1] === 'json')) ? 'json' : 'text';
const requestId = randomUUID();
let operation = 'cli';
let help = '';
let result: unknown;
let finalOptions: GlobalOptions = {};
let mcpMode = false;
let mcpCompleted = false;
let abortReason: CliError | undefined;
const abort = new AbortController();
let timer: ReturnType<typeof setTimeout> | undefined;
const interrupt = (): void => { abortReason = new CliError('CANCELLED', 'The command was cancelled.', { exitCode: 130 }); abort.abort(); };
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

const program = new Command().name('huaqing').description('Independent enterprise CLI for agent harnesses.');
program.version(version).exitOverride().showSuggestionAfterError(false).showHelpAfterError(false);
program.configureOutput({ writeOut: value => { help += value; }, writeErr: () => undefined, outputError: () => undefined });
program.addOption(new Option('--format <format>', 'Output format.').choices(['text', 'json']).default('text'));
program.option('--config <path>', 'Explicit configuration file.').option('--profile <name>', 'Explicit profile.');
program.option('--input <path>', 'Read a JSON object from file, or - for stdin.').option('--json <json>', 'Inline JSON object.');
program.option('--non-interactive', 'Run without prompts.').option('--timeout <ms>', 'Total command deadline, 1–300000 ms.', '30000');
program.option('--output <path>', 'Save a successful JSON result to a new file.');
program.option('--yes', 'Confirm the declared business write.').option('--idempotency-key <key>', 'Stable business execution key.').option('--dry-run', 'Show an offline write plan without network or state writes.');

async function invoke(command: Command, id: string, action: (input: Record<string, unknown>, timeoutMs: number) => Promise<unknown>, commandInput?: Record<string, unknown>): Promise<void> {
  operation = id;
  finalOptions = command.optsWithGlobals<GlobalOptions>();
  format = finalOptions.format ?? format;
  const timeout = Number(finalOptions.timeout);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000) throw new CliError('INVALID_TIMEOUT', 'Timeout must be an integer from 1 to 300000 milliseconds.');
  const definition = findOperation(id);
  const effects = definition?.effects ?? [];
  const changesState = effects.some(effect => effect !== 'read');
  const metered = definition?.metered === true;
  if ((changesState || metered) && finalOptions.output !== undefined) throw new CliError('OUTPUT_NOT_SUPPORTED', 'This operation returns its acknowledged result directly through stdout.');
  timer = setTimeout(() => { abortReason = new CliError('TIMEOUT', 'The command deadline was exceeded.', { exitCode: 5, retryable: !metered && !effects.includes('auth-session-write') && !effects.includes('remote-write') }); abort.abort(); }, timeout);
  let input = await readInput({
    ...(finalOptions.input === undefined ? {} : { input: finalOptions.input }),
    ...(finalOptions.json === undefined ? {} : { json: finalOptions.json }), signal: abort.signal,
  });
  if (id === 'api.raw' && Object.values(commandInput ?? {}).some(value => value !== undefined) &&
      !['provider', 'method', 'path', 'input'].some(key => Object.hasOwn(input, key))) {
    input = { input };
  }
  for (const [key, value] of Object.entries(commandInput ?? {})) {
    if (value === undefined) continue;
    if (Object.hasOwn(input, key)) throw new CliError('INPUT_CONFLICT', 'A value was supplied both on the command line and through JSON.');
    input[key] = value;
  }
  result = await action(input, timeout);
  // A successful state change is authoritative even if a deadline fired during finalization.
  if (changesState || metered) { if (timer) clearTimeout(timer); abortReason = undefined; }
  else if (abortReason) throw abortReason;
}

function context(timeoutMs: number) {
  const profile = finalOptions.profile ?? process.env.HUAQING_PROFILE;
  return {
    config: { ...(finalOptions.config === undefined ? {} : { configPath: finalOptions.config }), signal: abort.signal },
    ...(profile === undefined ? {} : { profile }), signal: abort.signal, timeoutMs,
    execution: { ...(finalOptions.yes === undefined ? {} : { confirm: finalOptions.yes }),
      ...(finalOptions.idempotencyKey === undefined ? {} : { idempotencyKey: finalOptions.idempotencyKey }),
      ...(finalOptions.dryRun === undefined ? {} : { dryRun: finalOptions.dryRun }) },
  };
}

for (const entry of operations) {
  let parent = program;
  for (const part of entry.command.slice(0, -1)) parent = parent.commands.find(command => command.name() === part) ?? parent.command(part);
  const name = entry.command.at(-1)!;
  const command = parent.command(name).description(entry.description);
  if (entry.aliases) command.aliases([...entry.aliases]);
  if (entry.argument) command.argument(entry.argument.required ? `<${entry.argument.name}>` : `[${entry.argument.name}]`);
  const properties = typeof entry.inputSchema === 'object' ? entry.inputSchema.properties : undefined;
  for (const option of entry.options ?? []) {
    const type = properties?.[option.name]?.type;
    const flag = option.name.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
    const projected = new Option(`--${flag}${type === 'boolean' ? '' : ' <value>'}`, option.description);
    if (type === 'integer') projected.argParser(value => {
      const integer = Number(value);
      return /^-?[0-9]+$/u.test(value) && Number.isSafeInteger(integer) ? integer : value;
    });
    command.addOption(projected);
  }
  command.action(async (...args: unknown[]) => {
    const cmd = args.at(-1) as Command;
    const commandInput: Record<string, unknown> = entry.argument ? { [entry.argument.name]: args[0] } : {};
    const options = cmd.opts();
    for (const option of entry.options ?? []) commandInput[option.name] = options[option.name];
    await invoke(cmd, entry.id, (input, timeoutMs) => execute(entry.id, input, context(timeoutMs)), commandInput);
  });
}

program.command('schema <operation>').description('Show an implemented operation schema offline.').action(async (id: string, _options: unknown, command: Command) => {
  await invoke(command, 'catalog.schema', async input => {
    if (Object.keys(input).length) throw new CliError('INVALID_INPUT', 'Schema discovery does not accept business input.');
    const entry = findOperation(id);
    if (!entry) throw new CliError('CAPABILITY_UNAVAILABLE', 'This operation is not implemented in this release.', { exitCode: 6, hint: 'Use huaqing commands list.' });
    return { schemaVersion: 1, availability: 'implemented', ...entry };
  });
});
program.command('commands').command('list').description('List implemented operations offline.')
  .addOption(new Option('--provider <provider>', 'Filter by implemented provider and shared lifecycle commands.').choices(['oa']))
  .action(async (_options: unknown, command: Command) => {
  await invoke(command, 'catalog.list', async input => {
    if (Object.keys(input).some(key => key !== 'provider') || (input.provider !== undefined && !['oa'].includes(input.provider as string))) {
      throw new CliError('INVALID_INPUT', 'Command discovery accepts one implemented provider filter.');
    }
    return catalogSnapshot(input.provider as 'oa' | undefined);
  }, { provider: command.opts().provider });
});
const apiCommand = program.commands.find(command => command.name() === 'api') ?? program.command('api');
apiCommand.command('call <operation>').description('Call an implemented operation using its schema.').action(async (id: string, _options: unknown, command: Command) => {
  await invoke(command, findOperation(id)?.id ?? 'api.call', (input, timeoutMs) => execute(id, input, context(timeoutMs)));
});

const mcpCommand = program.commands.find(command => command.name() === 'mcp') ?? program.command('mcp');
mcpCommand.hook('preSubcommand', (_parent, command) => { if (command.name() === 'serve') mcpMode = true; });
mcpCommand.command('serve').description('Serve explicitly enabled operations over MCP stdio.')
  .option('--stdio', 'Use the MCP stdio transport.')
  .option('--tools <ids>', 'Restrict tools to comma-separated operation IDs.')
  .option('--allow-write', 'Enable explicitly catalogued business write and recovery tools.')
  .option('--file-root <directory>', 'Authorize a stable material read directory; repeat for additional roots.',
    (directory: string, previous: string[]) => [...previous, directory], [] as string[])
  .option('--download-root <directory>', 'Authorize local OA downloads to a private directory; repeat for additional roots.',
    (directory: string, previous: string[]) => [...previous, directory], [] as string[])
  .action(async (_options: unknown, command: Command) => {
    operation = 'mcp.serve';
    const options = command.optsWithGlobals<GlobalOptions & { stdio?: boolean; tools?: string; allowWrite?: boolean; fileRoot?: string[]; downloadRoot?: string[] }>();
    if (!options.stdio || options.yes !== undefined || options.idempotencyKey !== undefined || options.dryRun !== undefined || options.input !== undefined || options.json !== undefined || options.output !== undefined ||
        command.getOptionValueSourceWithGlobals('format') === 'cli') {
      throw new CliError('MCP_OPTIONS_INVALID', 'MCP requires --stdio and does not accept --format, --input, --json or --output.', {
        hint: 'Use huaqing mcp serve --stdio --help. MCP owns stdin and stdout.',
      });
    }
    const timeoutMs = Number(options.timeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) {
      throw new CliError('INVALID_TIMEOUT', 'Timeout must be an integer from 1 to 300000 milliseconds.');
    }
    const profile = options.profile ?? process.env.HUAQING_PROFILE;
    const { runMcpStdio } = await import('./mcp-server/server.js');
    await runMcpStdio({
      config: { ...(options.config === undefined ? {} : { configPath: options.config }) },
      ...(profile === undefined ? {} : { profile }), timeoutMs, signal: abort.signal,
      ...(options.allowWrite === undefined ? {} : { allowWrite: options.allowWrite }), fileRoots: options.fileRoot ?? [],
      downloadRoots: options.downloadRoot ?? [],
      ...(options.tools === undefined ? {} : { tools: options.tools.split(',').map(id => id.trim()) }),
    });
    mcpCompleted = true;
  });

async function main(): Promise<void> {
  try {
    if (!argv.length) { program.outputHelp(); result = { help }; operation = 'cli.help'; }
    else {
      try { await program.parseAsync(argv, { from: 'user' }); }
      catch (error) {
        if (error instanceof CommanderError) {
          if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
            result = { [error.code === 'commander.version' ? 'version' : 'help']: help.trimEnd() };
            operation = error.code === 'commander.version' ? 'cli.version' : 'cli.help';
          } else throw new CliError('INVALID_ARGUMENT', 'Invalid command or command-line arguments.', { hint: 'Use huaqing --help. Supplied argument values are not echoed.' });
        } else throw error;
      }
    }
    // EOF ends the stdio session; native writes blocked by a non-reading peer
    // can remain alive even after transport destruction and completed cleanup.
    if (mcpCompleted) process.exit(0);
    if (result === undefined) throw new CliError('COMMAND_REQUIRED', 'Choose a command.', { hint: 'Use huaqing --help.' });
    let data = result;
    if (finalOptions.output !== undefined) {
      const content = JSON.stringify(result, null, 2) + '\n';
      await saveResult(finalOptions.output, content, abort.signal);
      data = { path: resolve(finalOptions.output), bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
    }
    if (format === 'json') process.stdout.write(JSON.stringify(successEnvelope(operation, data, requestId)) + '\n');
    else process.stdout.write(help || JSON.stringify(data, null, 2) + '\n');
  } catch (error) {
    const observed = publicError(error);
    const failure = observed.code === 'CANCELLED' && abortReason ? abortReason : observed;
    const { envelope, exitCode } = failureEnvelope(operation, failure, requestId);
    if (!mcpMode && format === 'json') process.stdout.write(JSON.stringify(envelope) + '\n');
    process.exitCode = exitCode;
    if (mcpMode) {
      // The MCP runner has completed its bounded cleanup. A blocked native stdout
      // write can survive destroy(), so fatal stdio failures must end this process.
      const exit = () => process.exit(exitCode);
      const guard = setTimeout(exit, 250);
      process.stderr.once('error', exit);
      try {
        process.stderr.write(`${failure.code}: ${failure.message}${failure.hint ? `\n${failure.hint}` : ''}\n`, () => {
          clearTimeout(guard);
          exit();
        });
      } catch { exit(); }
    } else if (format !== 'json') {
      process.stderr.write(`${failure.code}: ${failure.message}${failure.hint ? `\n${failure.hint}` : ''}\n`);
    }
  } finally {
    if (timer) clearTimeout(timer);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
await main();
