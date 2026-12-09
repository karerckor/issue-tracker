import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { TrackerError } from './errors.js';
import { createTaskTrackerMcpServer } from './mcp.js';
import { PACKAGE_VERSION } from './version.js';

const help = `Usage: issues-mcp [--cwd DIR] [--config FILE] [--actor NAME]

Serve the configured issue tracker over MCP stdio.

  --cwd DIR      Start project discovery from DIR
  --config FILE  Load FILE relative to the selected directory
  --actor NAME   Supply an actor for command and read contexts
  -h, --help     Show this help
  -v, --version  Print the package version
`;

function report(error: unknown): void {
  const problem =
    error instanceof TrackerError ? error : new TrackerError('InternalError', 'MCP server failed');
  process.stderr.write(JSON.stringify(problem.toJSON()) + '\n');
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        cwd: { type: 'string' },
        config: { type: 'string' },
        actor: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    }));
    if ([values.cwd, values.config, values.actor].some((value) => value === ''))
      throw new Error('Options require nonempty values');
  } catch {
    report(new TrackerError('UsageError', 'Invalid options. See issues-mcp --help.'));
    return 2;
  }
  if (values.help || values.version) {
    process.stdout.write(values.help ? help : PACKAGE_VERSION + '\n');
    return 0;
  }

  let stopped = false;
  let stop!: (code: number) => void;
  const exit = new Promise<number>((resolve) => {
    stop = (code) => {
      stopped = true;
      resolve(code);
    };
  });
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);

  try {
    const { server, close } = await createTaskTrackerMcpServer({
      cwd: values.cwd,
      path: values.config,
      actor: values.actor,
    });
    try {
      server.onclose = () => stop(0);
      server.onerror = () => {
        report(new TrackerError('ProtocolError', 'MCP transport or request error'));
      };
      if (!stopped) await server.connect(new StdioServerTransport());
      return await exit;
    } finally {
      await close();
    }
  } catch (error) {
    report(error);
    return 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
