import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { text } from 'node:stream/consumers';
import { migrate, reconfigureWorkflow } from './core/admin.js';
import { querySchema, schemaView, validateIssueQuery } from './discovery.js';
import { checkAbort, fail, TrackerError } from './errors.js';
import { openProject } from './project.js';
import { assertJson, validate } from './schema.js';
import type { Schema } from './types.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './version.js';

const help = `Usage: issues [--cwd DIR] [--config FILE] [--actor NAME] COMMAND

  issues init [--storage-dir DIR]
  issues describe | plugins | schema
  issues commands [NAME] | help [NAME]
  issues get ID [--computed FIELD[,FIELD] ...]
  issues get [--computed FIELD[,FIELD] ...] -- ID
  issues list [--input JSON | --input-file FILE | --stdin]
  issues exec NAME [INPUT OPTIONS]
  issues NAME [INPUT OPTIONS]
  issues migrate
  issues workflow --input '{"statusMap":{"old":"new"}}'

Use create, update, transition, link and unlink as aliases for issues.*.
Command inputs accept --input JSON, --input-file FILE, --stdin or schema property flags.
Use issues help NAME to see a command's input schema.
`;

const aliases = new Set(['create', 'update', 'transition', 'link', 'unlink']);
const globalOptions = new Map<string, 'cwd' | 'path' | 'actor'>([
  ['cwd', 'cwd'],
  ['config', 'path'],
  ['actor', 'actor'],
]);
const configNames = new Set(['issues.config.json', 'issues.config.js', 'issues.config.ts']);
const inputSources = new Set(['input', 'input-file', 'stdin']);
const workflowInput: Schema<{ statusMap?: Record<string, string> }> = {
  type: 'object',
  properties: {
    statusMap: {
      type: 'object',
      additionalProperties: { type: 'string', minLength: 1 },
    },
  },
  additionalProperties: false,
};

class UsageError extends TrackerError {}

function usage(message: string): never {
  throw new UsageError('InvalidUsage', message);
}

function flag(argument: string): { name: string; value?: string } {
  const equals = argument.indexOf('=');
  return equals === -1
    ? { name: argument.slice(2) }
    : { name: argument.slice(2, equals), value: argument.slice(equals + 1) };
}

function readGlobals(args: string[]) {
  const options: { cwd?: string; path?: string; actor?: string } = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      rest.push(...args.slice(i));
      break;
    }
    const parsed = flag(arg);
    const key = arg.startsWith('--') ? globalOptions.get(parsed.name) : undefined;
    if (!key) {
      rest.push(arg);
      continue;
    }
    if (options[key] !== undefined) usage(`Duplicate option --${parsed.name}`);
    const next = args[i + 1];
    if (parsed.value === undefined && (next === undefined || next.startsWith('--')))
      usage(`Missing value for --${parsed.name}`);
    const value = parsed.value ?? args[++i]!;
    if (key !== 'actor' && !value) usage(`Missing value for --${parsed.name}`);
    options[key] = value;
  }
  return { options, rest, cwd: resolve(options.cwd ?? process.cwd()) };
}

function* readFlags(args: string[]): Iterable<[string, string | undefined]> {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--') || arg === '--') usage('Expected an option starting with --');
    const parsed = flag(arg);
    const next = args[i + 1];
    const value =
      parsed.value === undefined && next !== undefined && !next.startsWith('--')
        ? args[++i]
        : parsed.value;
    yield [parsed.name, value];
  }
}

function expectEmpty(args: string[]): void {
  if (args.length) usage('Unexpected arguments');
}

function requiredValue(name: string, value: string | undefined): string {
  if (value === undefined) usage(`Missing value for --${name}`);
  return value;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    usage('Invalid JSON input');
  }
}

function validateUsage<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof TrackerError && error.code === 'ValidationError')
      throw new UsageError(error.code, error.message, error.details);
    throw error;
  }
}

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function flagValue(name: string, value: string | undefined, schema: Schema): unknown {
  const types = new Set(
    schema.type !== undefined
      ? [schema.type].flat()
      : Array.isArray(schema.enum)
        ? schema.enum.map(jsonType)
        : Object.hasOwn(schema, 'const')
          ? [jsonType(schema.const)]
          : [],
  );
  if (types.size === 1 && types.has('boolean') && value === undefined) return true;
  const raw = requiredValue(name, value);
  if (types.size === 1 && types.has('string')) return raw;
  if (types.size === 0 || types.has('string')) usage(`Use a JSON input source for --${name}`);
  return parseJson(raw);
}

async function readInput<T>(
  args: string[],
  schema: Schema<T>,
  source: string,
  cwd: string,
  signal: AbortSignal,
): Promise<T> {
  const flags = new Map<string, string | undefined>();
  for (const [name, value] of readFlags(args)) {
    if (flags.has(name)) usage(`Duplicate option --${name}`);
    flags.set(name, value);
  }
  const selected = [...inputSources].find((name) => flags.has(name));
  let input: unknown;
  if (selected) {
    if (flags.size !== 1) usage('Choose one JSON input source or property flags');
    const value = flags.get(selected);
    if (selected === 'stdin') {
      if (value !== undefined) usage('--stdin does not take a value');
      input = parseJson(await text(addAbortSignal(signal, process.stdin)));
    } else {
      const explicit = requiredValue(selected, value);
      if (selected === 'input') input = parseJson(explicit);
      else {
        const content = await readFile(resolve(cwd, explicit), { encoding: 'utf8', signal }).catch(
          () => {
            checkAbort(signal);
            usage('Could not read the input file');
          },
        );
        input = parseJson(content);
      }
    }
  } else {
    const properties = schema.properties as Record<string, Schema> | undefined;
    input = Object.fromEntries(
      [...flags].map(([name, value]) => {
        if (!properties || !Object.hasOwn(properties, name)) usage(`Unknown option --${name}`);
        return [name, flagValue(name, value, properties[name]!)];
      }),
    );
  }
  return validateUsage(() => {
    validate(schema, input, source);
    return input;
  });
}

async function init(cwd: string, path: string | undefined, args: string[], signal: AbortSignal) {
  let storageDirectory: string | undefined;
  for (const [name, value] of readFlags(args)) {
    if (name !== 'storage-dir') usage(`Unknown option --${name}`);
    if (storageDirectory !== undefined) usage('Duplicate option --storage-dir');
    storageDirectory = requiredValue(name, value);
    if (!storageDirectory.length || storageDirectory.includes('\0'))
      usage('Expected a directory path for --storage-dir');
  }
  const file = resolve(cwd, path ?? 'issues.config.json');
  if (extname(file) !== '.json') usage('init requires a JSON config path');
  const projectDirectory = await stat(cwd).catch(() => undefined);
  if (!projectDirectory?.isDirectory())
    fail('InvalidConfig', 'The project path must be an existing directory');
  try {
    if ((await readdir(dirname(file))).some((name) => configNames.has(name)))
      fail('ConfigExists', 'An issue tracker config already exists');
    checkAbort(signal);
    const config = {
      storage: {
        use: `${PACKAGE_NAME}/storage-json`,
        options: { directory: storageDirectory ?? '.issues' },
      },
      plugins: [{ use: `${PACKAGE_NAME}/plugins/default-statuses` }],
    };
    await writeFile(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    if (error instanceof TrackerError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      fail('ConfigExists', 'An issue tracker config already exists');
    fail('ConfigWriteError', 'Could not create the issue tracker config');
  }
  return { path: file };
}

type QualifiedName = `${string}.${string}`;

function commandName(name: string): QualifiedName {
  if (aliases.has(name)) return `issues.${name}`;
  if (name.includes('.')) return name as QualifiedName;
  throw new UsageError('UnknownCommand', 'Unknown command', { command: name });
}

type ProjectSession = Awaited<ReturnType<typeof openProject>>;

async function runProjectCommand(
  project: ProjectSession,
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
) {
  const { config, description } = project;
  const context = { ...project.context, signal };
  const tracker = async () => {
    checkAbort(signal);
    return await project.getTracker();
  };
  const commandInfo = (name: QualifiedName) => {
    if (!Object.hasOwn(description.commands, name))
      throw new UsageError('UnknownCommand', 'Unknown command', { command: name });
    return description.commands[name]!;
  };

  switch (command) {
    case 'describe':
      expectEmpty(args);
      return description;
    case 'plugins':
      expectEmpty(args);
      return description.plugins;
    case 'commands':
    case 'help':
      if (args.length > 1 || args[0]?.startsWith('-')) usage('Expected a command name');
      return args[0] === undefined ? description.commands : commandInfo(commandName(args[0]));
    case 'schema':
      expectEmpty(args);
      return schemaView(description);
    case 'get': {
      const delimiter = args.indexOf('--');
      const [id, ...rest] = delimiter === -1 ? args : args.slice(delimiter + 1);
      if (!id || (delimiter === -1 && id.startsWith('--'))) usage('Expected an issue ID');
      if (delimiter !== -1) expectEmpty(rest);
      const flags = delimiter === -1 ? rest : args.slice(0, delimiter);
      const computed: QualifiedName[] = [];
      for (const [name, value] of readFlags(flags)) {
        if (name !== 'computed') usage(`Unknown option --${name}`);
        for (const field of requiredValue(name, value).split(',')) {
          if (!Object.hasOwn(description.computed, field))
            throw new UsageError('UnknownComputedField', 'Unknown computed field', { field });
          computed.push(field as QualifiedName);
        }
      }
      return await (await tracker()).getIssue(id, { computed, context });
    }
    case 'list': {
      const input = await readInput(args, querySchema, 'list', cwd, signal);
      validateUsage(() => validateIssueQuery(description, input));
      return await (await tracker()).listIssues(input, context);
    }
    case 'migrate':
      expectEmpty(args);
      checkAbort(signal);
      return await migrate(config);
    case 'workflow': {
      const input = await readInput(args, workflowInput, 'workflow', cwd, signal);
      checkAbort(signal);
      return await reconfigureWorkflow(config, input);
    }
    default: {
      const name = command === 'exec' ? args.shift() : command;
      if (!name || name.startsWith('--')) usage('Expected a command name');
      const qualified = commandName(name);
      const input = await readInput(args, commandInfo(qualified).input, qualified, cwd, signal);
      return await (await tracker()).execute(qualified, input, context);
    }
  }
}

function normalizeError(error: unknown, signal: AbortSignal): TrackerError {
  if (error !== null && typeof error === 'object') {
    try {
      const { name, code, message, details } = error as Partial<TrackerError>;
      if (
        (error instanceof TrackerError || name === 'TrackerError') &&
        typeof code === 'string' &&
        typeof message === 'string' &&
        details &&
        typeof details === 'object' &&
        !Array.isArray(details)
      ) {
        assertJson(details);
        const ErrorType = error instanceof UsageError ? UsageError : TrackerError;
        return new ErrorType(code, message, structuredClone(details));
      }
    } catch {
      // Formatting a malformed plugin error must still produce a valid error document.
    }
  }
  if (signal.aborted) return new TrackerError('Aborted', 'Operation was cancelled');
  return new TrackerError('InternalError', 'The issue tracker operation failed');
}

export async function main(args: string[]): Promise<number> {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  // Node's signal listeners do not keep the process alive while a plugin awaits cancellation.
  const pendingCommand = setInterval(() => {}, 60_000);
  let project: ProjectSession | undefined;
  let problem: TrackerError | undefined;
  let succeeded = false;
  try {
    const { options, rest, cwd } = readGlobals(args);
    const command = rest.shift();
    if (command === undefined || command === '--help' || (command === 'help' && !rest.length)) {
      expectEmpty(rest);
      process.stdout.write(help);
    } else if (command === '--version') {
      expectEmpty(rest);
      process.stdout.write(`${PACKAGE_VERSION}\n`);
    } else {
      let output: unknown;
      if (command === 'init') output = await init(cwd, options.path, rest, signal);
      else {
        if (command.startsWith('-')) usage('Expected a command');
        project = await openProject({ ...options, cwd });
        checkAbort(signal);
        output = await runProjectCommand(project, command, rest, cwd, signal);
      }
      process.stdout.write(JSON.stringify(output) + '\n');
    }
    succeeded = true;
  } catch (error) {
    problem = normalizeError(error, signal);
  } finally {
    try {
      await project?.close();
    } catch (error) {
      problem ??= new TrackerError('CleanupError', 'Could not close the issue tracker', {
        causeCode: normalizeError(error, signal).code,
      });
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
      clearInterval(pendingCommand);
    }
  }

  if (!succeeded && signal.aborted)
    problem ??= new TrackerError('Aborted', 'Operation was cancelled');
  if (!problem) return 0;
  process.stderr.write(JSON.stringify(problem.toJSON()) + '\n');
  // A returned receipt remains successful even if a signal or cleanup follows the commit.
  if (succeeded) return 0;
  if (
    signal.aborted ||
    problem.code === 'Aborted' ||
    (problem.code === 'ActionFailed' && problem.details.causeCode === 'Aborted')
  )
    return 130;
  return problem instanceof UsageError ? 2 : 1;
}
