import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createIssueTrackerApi, serveApi, type ApiServer } from './api.js';
import { generateOpenApi } from './api-openapi.js';
import { generateApiTypes } from './api-types.js';
import { TrackerError } from './errors.js';
import { openProject } from './project.js';
import { PACKAGE_VERSION } from './version.js';
import { toYaml } from './yaml.js';

const help = `Usage: issues-api [serve] [OPTIONS]
       issues-api types [--out FILE] [--cwd DIR] [--config FILE]
       issues-api openapi [--format yaml|json] [--base-path PATH] [--out FILE]

Serve the configured issue tracker as a JSON HTTP API (Hono), or print
TypeScript declarations for a typed hono/client:

  import { hc } from 'hono/client';
  import type { AppType } from './issue-tracker-api';
  const api = hc<AppType>('http://127.0.0.1:4000');

Project options:
  --cwd DIR            Start project discovery from DIR
  --config FILE        Load FILE relative to the selected directory
  --actor NAME         Default actor for command and read contexts
                       (a request can override it with X-Issues-Actor)

Server options:
  --host HOST          Interface to bind (default 127.0.0.1, env ISSUES_API_HOST)
  --port PORT          Port to listen on, 0 for any free port
                       (default 4000, env ISSUES_API_PORT)
  --base-path PATH     Mount every route under PATH, e.g. /api
  --cors ORIGIN        Allow a browser origin; repeat or use * for any
  --token TOKEN        Require "Authorization: Bearer TOKEN"
                       (env ISSUES_API_TOKEN; /health stays public)
  --body-limit BYTES   Maximum request body size (default 1048576)
  --openapi            Serve /openapi.json, /openapi.yaml and a Scalar API
                       reference at /docs (public even with --token)

Realtime (WebSocket, JSON messages):
  /ws/commands         Results of every command [?command=NAME&plugin=ID]
  /ws/issues           Changes of all issues [?id=ID&computed=NAME|*]
  /ws/issues/:id       Snapshot of one issue, then its changes [?computed=]
  With --token, browsers pass ?token=TOKEN on these routes.

Types and openapi options:
  --out FILE           Write the output to FILE instead of stdout
  --format FORMAT      openapi document format: yaml (default) or json

  -h, --help           Show this help
  -v, --version        Print the package version

On start the server prints one JSON line with its URL to stdout.
Restart it after changing the configuration or plugins.
`;

function report(error: unknown): void {
  const problem =
    error instanceof TrackerError ? error : new TrackerError('InternalError', 'API server failed');
  process.stderr.write(JSON.stringify(problem.toJSON()) + '\n');
}

function usage(message: string): number {
  report(new TrackerError('UsageError', `${message}. See issues-api --help.`));
  return 2;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  let values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        cwd: { type: 'string' },
        config: { type: 'string' },
        actor: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        'base-path': { type: 'string' },
        cors: { type: 'string', multiple: true },
        token: { type: 'string' },
        'body-limit': { type: 'string' },
        openapi: { type: 'boolean' },
        format: { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    }));
  } catch {
    return usage('Invalid options');
  }
  if (values.help || values.version) {
    process.stdout.write(values.help ? help : PACKAGE_VERSION + '\n');
    return 0;
  }
  const [command = 'serve', ...rest] = positionals;
  if (rest.length || !['serve', 'types', 'openapi'].includes(command))
    return usage('Unknown command or extra arguments');
  for (const name of [
    'cwd',
    'config',
    'actor',
    'host',
    'port',
    'base-path',
    'token',
    'out',
    'body-limit',
    'format',
  ] as const)
    if (values[name] === '') return usage(`--${name} requires a nonempty value`);
  const project = {
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
    ...(values.config !== undefined ? { path: values.config } : {}),
    ...(values.actor !== undefined ? { actor: values.actor } : {}),
  };

  if (command === 'types' || command === 'openapi') {
    const serverOnly = [
      'host',
      'port',
      'cors',
      'token',
      'body-limit',
      'actor',
      'openapi',
      ...(command === 'types' ? (['base-path', 'format'] as const) : []),
    ] as const;
    if (serverOnly.some((name) => values[name] !== undefined))
      return usage(`Server options are not accepted by issues-api ${command}`);
    const format = values.format ?? 'yaml';
    if (format !== 'yaml' && format !== 'json') return usage('--format must be yaml or json');
    try {
      const session = await openProject(project);
      try {
        let output: string;
        if (command === 'types') output = generateApiTypes(session.description);
        else {
          const document = generateOpenApi(session.description, {
            basePath: values['base-path'] ?? '/',
            bearerAuth: Boolean(process.env.ISSUES_API_TOKEN),
          });
          output = format === 'json' ? JSON.stringify(document, null, 2) + '\n' : toYaml(document);
        }
        if (values.out !== undefined) {
          const target = resolve(values.cwd ?? process.cwd(), values.out);
          await writeFile(target, output);
          process.stdout.write(JSON.stringify({ written: target }) + '\n');
        } else process.stdout.write(output);
      } finally {
        await session.close();
      }
      return 0;
    } catch (error) {
      report(error);
      return 1;
    }
  }

  if (values.out !== undefined || values.format !== undefined)
    return usage('--out and --format are only accepted by issues-api types and openapi');
  const portText = values.port ?? process.env.ISSUES_API_PORT ?? '4000';
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (!(port >= 0 && port <= 65535)) return usage('--port must be an integer from 0 to 65535');
  const bodyLimit = values['body-limit'] === undefined ? undefined : Number(values['body-limit']);
  if (bodyLimit !== undefined && !(Number.isSafeInteger(bodyLimit) && bodyLimit > 0))
    return usage('--body-limit must be a positive integer');
  const hostname = values.host ?? process.env.ISSUES_API_HOST ?? '127.0.0.1';
  const token = values.token ?? (process.env.ISSUES_API_TOKEN || undefined);

  let stopped = false;
  let stop!: (code: number) => void;
  const exit = new Promise<number>((done) => {
    stop = (code) => {
      stopped = true;
      done(code);
    };
  });
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);

  try {
    const api = await createIssueTrackerApi({
      ...project,
      ...(values['base-path'] !== undefined ? { basePath: values['base-path'] } : {}),
      ...(values.cors ? { cors: values.cors } : {}),
      ...(token ? { token } : {}),
      ...(bodyLimit !== undefined ? { maxBodySize: bodyLimit } : {}),
      ...(values.openapi ? { openapi: true } : {}),
    });
    let listening: ApiServer | undefined;
    try {
      // Open storage before listening so migrations or lock problems fail fast.
      await api.project.getTracker();
      if (stopped) return await exit;
      listening = await serveApi(api, { port, hostname });
      listening.server.on('error', () =>
        report(new TrackerError('ServerError', 'HTTP server error')),
      );
      const { address } = listening;
      const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
      const basePath = (values['base-path'] ?? '').replace(/\/+$/, '');
      const url = `http://${host}:${address.port}${basePath}`;
      process.stdout.write(
        JSON.stringify({
          status: 'listening',
          url,
          websocket: `ws://${host}:${address.port}${basePath}/ws`,
          ...(values.openapi ? { docs: `${url}/docs`, openapi: `${url}/openapi.yaml` } : {}),
          host: address.address,
          port: address.port,
          basePath: basePath || '/',
          plugins: api.meta.plugins.map((plugin) => plugin.id),
          commands: Object.keys(api.meta.commands).length,
        }) + '\n',
      );
      return await exit;
    } finally {
      if (listening) await listening.close();
      else await api.close();
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')
      report(new TrackerError('AddressInUse', 'Port is already in use', { port, host: hostname }));
    else report(error);
    return 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
