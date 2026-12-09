import { timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  serve,
  upgradeWebSocket as nodeUpgradeWebSocket,
  type ServerType,
} from '@hono/node-server';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { UpgradeWebSocket, WSContext } from 'hono/ws';
import { WebSocketServer } from 'ws';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { requestId } from 'hono/request-id';
import { EventHub, type CommandOutcome, type EventStream, type Subscriber } from './api-events.js';
import { describeApi, type ApiMeta, type RouteDescriptor } from './api-meta.js';
import { generateOpenApi, scalarPage } from './api-openapi.js';
import { generateApiTypes } from './api-types.js';
import { validateIssueQuery } from './discovery.js';
import { fail, TrackerError } from './errors.js';
import { openProject, type ProjectOptions, type ProjectSession } from './project.js';
import { assertJson, validate } from './schema.js';
import type { CallContext, ChangedIssue, JsonObject, Predicate, Query } from './types.js';
import { PACKAGE_VERSION } from './version.js';
import { toYaml } from './yaml.js';

export { describeApi, apiRoutes, commandPath } from './api-meta.js';
export type {
  ApiMeta,
  CollectionDescriptor,
  CommandDescriptor,
  FieldDescriptor,
  FieldKind,
  HookSummary,
  PluginDescriptor,
  RouteDescriptor,
} from './api-meta.js';
export { generateApiTypes, schemaToType } from './api-types.js';
export { generateOpenApi, embedSchema, scalarPage, type OpenApiOptions } from './api-openapi.js';
export { EventHub } from './api-events.js';
export type * from './api-events.js';
export { toYaml } from './yaml.js';

export interface ApiAppOptions {
  /** Prefix for every route, e.g. `/api`. Defaults to no prefix. */
  basePath?: string;
  /** Allowed CORS origins. Use `*` for any origin. CORS is disabled when empty. */
  cors?: string[];
  /** Require `Authorization: Bearer TOKEN` on every route except `/health`. */
  token?: string;
  /** Maximum request body size in bytes. Defaults to 1 MiB. */
  maxBodySize?: number;
  /** Serve `/openapi.json`, `/openapi.yaml` and a Scalar reference at `/docs`. */
  openapi?: boolean;
  /**
   * WebSocket upgrade helper of the hosting runtime. Defaults to the Node.js
   * helper of `@hono/node-server`, which needs `serve({ websocket })` (see `serveApi`).
   */
  upgradeWebSocket?: UpgradeWebSocket<any, any>;
}

export interface IssueTrackerApi {
  app: Hono;
  meta: ApiMeta;
  types: string;
  /** OpenAPI 3.1 document of this API. */
  openapi: JsonObject;
  /** Realtime fan-out of command results and issue changes. */
  events: EventHub;
  project: ProjectSession;
  /** Stop accepting requests, wait for running ones and close storage. */
  close(): Promise<void>;
}

/** Header that overrides the server actor for one request. */
export const ACTOR_HEADER = 'x-issues-actor';

/** Server-side WebSocket send buffer above which a slow subscriber is disconnected. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

const statuses: Record<string, 400 | 401 | 404 | 409 | 413 | 426 | 500 | 503> = {
  ValidationError: 400,
  InvalidJson: 400,
  UsageError: 400,
  UnknownComputedField: 400,
  TransitionNotAllowed: 400,
  RelationCycle: 400,
  ReadOnly: 400,
  Aborted: 400,
  Unauthorized: 401,
  NotFound: 404,
  IssueNotFound: 404,
  RecordNotFound: 404,
  UnknownCommand: 404,
  UnknownPlugin: 404,
  Conflict: 409,
  SchemaChanged: 409,
  MigrationRequired: 409,
  WorkflowChangeRequired: 409,
  PayloadTooLarge: 413,
  UpgradeRequired: 426,
  StorageBusy: 503,
  TrackerClosed: 503,
};

type Problem = { code: string; message: string; details: JsonObject };

/** Converts thrown values to the wire format without leaking internal errors. */
export function toProblem(error: unknown): { status: number; body: Problem } {
  // A project may load the plugin SDK through its own installation.
  if (
    error instanceof Error &&
    error.name === 'TrackerError' &&
    'code' in error &&
    typeof error.code === 'string' &&
    'details' in error &&
    error.details !== null &&
    typeof error.details === 'object' &&
    !Array.isArray(error.details)
  ) {
    try {
      assertJson(error.details);
      return {
        status: statuses[error.code] ?? 500,
        body: { code: error.code, message: error.message, details: error.details as JsonObject },
      };
    } catch {
      // Non-JSON details cannot be sent on the wire.
    }
  }
  return {
    status: 500,
    body: new TrackerError('InternalError', 'Request failed').toJSON(),
  };
}

function normalizeBasePath(path = ''): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!trimmed.startsWith('/') || /[?#\s]/.test(trimmed))
    fail('UsageError', 'Base path must start with / and contain no query, fragment or spaces', {
      basePath: path,
    });
  return trimmed;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail('InvalidJson', 'Request body is not valid JSON');
  }
}

function objectBody(value: unknown, source: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail('ValidationError', 'Request body must be a JSON object', { source });
  return value as Record<string, unknown>;
}

/** Issues that an action committed before it failed; their changes remain. */
function committedBefore(problem: { code: string; details: object }): ChangedIssue[] {
  const receipts = (problem.details as { receipts?: unknown }).receipts;
  if (problem.code !== 'ActionFailed' || !Array.isArray(receipts)) return [];
  return receipts.flatMap((receipt) =>
    Array.isArray(receipt?.changedIssues) ? (receipt.changedIssues as ChangedIssue[]) : [],
  );
}

function parseJsonParameter(value: string | undefined, name: string): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    fail('ValidationError', 'Query parameter must be JSON', { parameter: name });
  }
}

/**
 * Builds the Hono application for an opened project. The app is untyped at
 * the TypeScript level because its routes depend on the loaded plugins; use
 * `generateApiTypes` (or `issues-api types`) for a typed `hc` client.
 */
export function createApiApp(
  project: ProjectSession,
  options: ApiAppOptions = {},
): Omit<IssueTrackerApi, 'project'> {
  const { description } = project;
  const basePath = normalizeBasePath(options.basePath);
  const described = describeApi(project.config, description);
  const docsRoutes: RouteDescriptor[] = options.openapi
    ? [
        { method: 'GET', path: '/openapi.json', description: 'OpenAPI 3.1 document (JSON).' },
        { method: 'GET', path: '/openapi.yaml', description: 'OpenAPI 3.1 document (YAML).' },
        { method: 'GET', path: '/docs', description: 'Scalar API reference.' },
      ]
    : [];
  const meta: ApiMeta = { ...described, routes: [...described.routes, ...docsRoutes] };
  const types = generateApiTypes(description);
  const openapi = generateOpenApi(description, {
    basePath: basePath || '/',
    bearerAuth: Boolean(options.token),
  });
  const upgrade = (options.upgradeWebSocket ?? nodeUpgradeWebSocket) as UpgradeWebSocket<any, any>;
  const events = new EventHub(async (id, computed) => {
    const tracker = await project.getTracker();
    try {
      return await tracker.getIssue(id, {
        ...(computed.length ? { computed: computed as `${string}.${string}`[] } : {}),
        context: project.context,
      });
    } catch (error) {
      if (error instanceof TrackerError && error.code === 'IssueNotFound') return null;
      throw error;
    }
  });
  const maxBodySize = options.maxBodySize ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 1)
    fail('UsageError', 'Body size limit must be a positive integer', { maxBodySize });
  const computedNames = Object.keys(description.computed);
  const active = new Set<Promise<unknown>>();
  let closing = false;

  const api = basePath ? new Hono().basePath(basePath) : new Hono();
  api.use(requestId());
  if (options.cors?.length) {
    const origins = options.cors;
    api.use(
      cors({
        origin: origins.includes('*') ? '*' : origins,
        allowHeaders: ['Content-Type', 'Authorization', 'X-Issues-Actor', 'X-Request-Id'],
        allowMethods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
        exposeHeaders: ['X-Request-Id'],
        maxAge: 600,
      }),
    );
  }
  api.use(async (c, next) => {
    if (closing) fail('TrackerClosed', 'API server is shutting down');
    const run = next();
    active.add(run);
    try {
      await run;
    } finally {
      active.delete(run);
    }
  });
  const publicPaths = new Set(
    ['/health', ...(options.openapi ? ['/openapi.json', '/openapi.yaml', '/docs'] : [])].map(
      (path) => basePath + path,
    ),
  );
  if (options.token) {
    const token = options.token;
    api.use(async (c, next) => {
      if (c.req.method === 'OPTIONS' || publicPaths.has(c.req.path)) return next();
      const header = c.req.header('authorization') ?? '';
      const match = /^Bearer\s+(.+)$/i.exec(header);
      // Browsers cannot set headers on a WebSocket handshake.
      const given =
        match?.[1] ?? (c.req.path.startsWith(`${basePath}/ws/`) ? c.req.query('token') : undefined);
      if (given === undefined || !sameToken(given, token)) {
        c.header('WWW-Authenticate', 'Bearer');
        fail('Unauthorized', 'A valid bearer token is required');
      }
      return next();
    });
  }
  api.use(
    bodyLimit({
      maxSize: maxBodySize,
      onError: () => fail('PayloadTooLarge', 'Request body is too large', { maxBodySize }),
    }),
  );
  api.onError((error, c) => {
    const { status, body } = toProblem(error);
    return c.json(body, status as 400);
  });
  api.notFound((c) =>
    c.json(new TrackerError('NotFound', 'Route not found', { path: c.req.path }).toJSON(), 404),
  );

  const callContext = (c: Context): CallContext => {
    const actor = c.req.header(ACTOR_HEADER)?.trim();
    return {
      ...project.context,
      ...(actor ? { actor } : {}),
      requestId: c.get('requestId'),
      signal: c.req.raw.signal,
    };
  };

  const selectComputed = (values: unknown[]): string[] | undefined => {
    const names = values
      .flatMap((value) => {
        if (typeof value !== 'string')
          fail('ValidationError', 'Computed field names must be strings');
        return value.split(',');
      })
      .map((name) => name.trim())
      .filter(Boolean);
    if (!names.length) return undefined;
    const selected = names.includes('*') ? computedNames : [...new Set(names)];
    for (const field of selected)
      if (!Object.hasOwn(description.computed, field))
        fail('UnknownComputedField', 'Unknown computed field', { field });
    return selected;
  };

  const execute = async (name: string, input: unknown, c: Context) => {
    const command = Object.hasOwn(description.commands, name) ? description.commands[name] : null;
    if (!command) fail('UnknownCommand', 'Unknown command', { command: name });
    const context = callContext(c);
    const owner = name.slice(0, name.indexOf('.'));
    const outcome: Omit<CommandOutcome, 'changedIssues'> = {
      command: name,
      plugin: owner === 'issues' ? null : owner,
      mode: command.mode,
      input,
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      ...(context.actor !== undefined ? { actor: context.actor } : {}),
    };
    try {
      validate(command.input, input, name);
      const tracker = await project.getTracker();
      const result = await tracker.execute(name as `${string}.${string}`, input, context);
      events.publish({ ...outcome, result, changedIssues: result.changedIssues });
      return result;
    } catch (error) {
      const { body } = toProblem(error);
      events.publish({ ...outcome, error: body, changedIssues: committedBefore(body) });
      throw error;
    }
  };

  const list = async (query: Query, computed: string[] | undefined, c: Context) => {
    validateIssueQuery(description, query);
    const tracker = await project.getTracker();
    const context = callContext(c);
    const page = await tracker.listIssues(query, context);
    if (!computed) return page;
    // Each item is re-read with its virtual fields so values match the returned revision.
    const items = [];
    for (const item of page.items)
      items.push(
        await tracker.getIssue(item.issue.id, {
          computed: computed as `${string}.${string}`[],
          context,
        }),
      );
    return { ...page, items };
  };

  api.get('/health', (c) => c.json({ ok: true, version: PACKAGE_VERSION }));

  api.get('/meta', (c) => c.json(meta));
  api.get('/meta/plugins', (c) => c.json(meta.plugins));
  api.get('/meta/plugins/:id', (c) => {
    const id = c.req.param('id');
    const plugin = meta.plugins.find((p) => p.id === id);
    if (!plugin) fail('UnknownPlugin', 'Unknown plugin', { plugin: id });
    return c.json(plugin);
  });
  api.get('/meta/commands', (c) => c.json(meta.commands));
  api.get('/meta/commands/:name', (c) => {
    const name = c.req.param('name');
    if (!Object.hasOwn(meta.commands, name))
      fail('UnknownCommand', 'Unknown command', { command: name });
    return c.json(meta.commands[name]);
  });
  api.get('/meta/fields', (c) => {
    const kinds = c.req.queries('kind')?.flatMap((value) => value.split(','));
    const plugins = c.req.queries('plugin')?.flatMap((value) => value.split(','));
    const virtual = c.req.query('virtual');
    if (virtual !== undefined && virtual !== 'true' && virtual !== 'false')
      fail('ValidationError', 'virtual must be true or false', { parameter: 'virtual' });
    return c.json(
      meta.fields.filter(
        (field) =>
          (!kinds || kinds.includes(field.kind)) &&
          (!plugins || (field.plugin !== null && plugins.includes(field.plugin))) &&
          (virtual === undefined || String(field.virtual) === virtual),
      ),
    );
  });
  api.get('/meta/workflow', (c) => c.json(meta.workflow));
  api.get('/meta/schema', (c) => c.json(meta.schema));
  api.get('/types', (c) => {
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Content-Disposition', 'inline; filename="issue-tracker-api.d.ts"');
    return c.body(types);
  });

  api.get('/issues', async (c) => {
    const query: Query = {};
    const limit = c.req.query('limit');
    if (limit !== undefined) {
      if (!/^\d+$/.test(limit))
        fail('ValidationError', 'limit must be a positive integer', { parameter: 'limit' });
      query.limit = Number(limit);
    }
    const cursor = c.req.query('cursor');
    if (cursor !== undefined) query.cursor = cursor;
    const where = parseJsonParameter(c.req.query('where'), 'where');
    if (where !== undefined) query.where = where as Predicate[];
    const orderBy = parseJsonParameter(c.req.query('orderBy'), 'orderBy');
    if (orderBy !== undefined) query.orderBy = orderBy as Query['orderBy'];
    const status = c.req.queries('status')?.flatMap((value) => value.split(','));
    if (status?.length) {
      if (query.where !== undefined && !Array.isArray(query.where))
        fail('ValidationError', 'where must be an array', { parameter: 'where' });
      query.where = [...(query.where ?? []), { field: 'status', op: 'in', value: status }];
    }
    return c.json(await list(query, selectComputed(c.req.queries('computed') ?? []), c));
  });
  api.post('/issues/query', async (c) => {
    const body = objectBody((await jsonBody(c)) ?? {}, 'query');
    const { computed, ...query } = body;
    if (computed !== undefined && !Array.isArray(computed))
      fail('ValidationError', 'computed must be an array of field names', { source: 'query' });
    return c.json(await list(query as Query, selectComputed(computed ?? []), c));
  });
  api.post('/issues', async (c) => c.json(await execute('issues.create', await jsonBody(c), c)));
  api.get('/issues/:id', async (c) => {
    const tracker = await project.getTracker();
    const computed = selectComputed(c.req.queries('computed') ?? []);
    return c.json(
      await tracker.getIssue(c.req.param('id'), {
        ...(computed ? { computed: computed as `${string}.${string}`[] } : {}),
        context: callContext(c),
      }),
    );
  });

  const issueCommand = (command: string) => async (c: Context) => {
    const body = objectBody(await jsonBody(c), command);
    const id = c.req.param('id');
    if (Object.hasOwn(body, 'id') && body.id !== id)
      fail('ValidationError', 'Body id does not match the route', { source: command });
    return c.json(await execute(command, { ...body, id }, c));
  };
  api.patch('/issues/:id', issueCommand('issues.update'));
  api.post('/issues/:id/transition', issueCommand('issues.transition'));
  api.post('/issues/:id/link', issueCommand('issues.link'));
  api.post('/issues/:id/unlink', issueCommand('issues.unlink'));

  api.post('/commands/:name', async (c) =>
    c.json(await execute(c.req.param('name'), await jsonBody(c), c)),
  );

  const stream = (
    kind: EventStream,
    setup: (c: Context) => {
      filters: JsonObject;
      subscriber: Omit<Subscriber, 'stream' | 'send' | 'close'>;
      initial?: (subscriber: Subscriber) => Promise<void>;
    },
  ): [MiddlewareHandler, MiddlewareHandler] => [
    upgrade((c: Context) => {
      // Runs before the upgrade check, so it must not have side effects.
      const { filters, subscriber, initial } = setup(c);
      let unsubscribe: (() => void) | undefined;
      return {
        onOpen(_event: Event, ws: WSContext) {
          if (events.closed) return ws.close(1001, 'Server shutting down');
          const raw = ws.raw as { bufferedAmount?: number } | undefined;
          const active: Subscriber = {
            ...subscriber,
            stream: kind,
            send(event) {
              if (ws.readyState !== 1) return;
              if ((raw?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES)
                return ws.close(1013, 'Subscriber is too slow');
              ws.send(JSON.stringify(event));
            },
            close: (code, reason) => ws.close(code, reason),
          };
          unsubscribe = events.add(active);
          active.send({ type: 'ready', stream: kind, filters });
          if (initial) events.run(() => initial(active));
        },
        onMessage(event: MessageEvent, ws: WSContext) {
          let message: unknown;
          try {
            message = JSON.parse(String(event.data));
          } catch {}
          const reply =
            message &&
            typeof message === 'object' &&
            (message as { type?: unknown }).type === 'ping'
              ? { type: 'pong' }
              : {
                  type: 'error',
                  error: new TrackerError(
                    'UnknownMessage',
                    'Only {"type":"ping"} is accepted',
                  ).toJSON(),
                };
          if (ws.readyState === 1) ws.send(JSON.stringify(reply));
        },
        onClose() {
          unsubscribe?.();
        },
        onError() {
          unsubscribe?.();
        },
      };
    }),
    () => fail('UpgradeRequired', 'This route requires a WebSocket connection'),
  ];
  const queryList = (c: Context, name: string) =>
    c.req
      .queries(name)
      ?.flatMap((value) => value.split(','))
      .map((value) => value.trim())
      .filter(Boolean);

  api.get(
    '/ws/commands',
    ...stream('commands', (c) => {
      const commands = queryList(c, 'command');
      const plugins = queryList(c, 'plugin');
      return {
        filters: {
          ...(commands ? { command: commands } : {}),
          ...(plugins ? { plugin: plugins } : {}),
        },
        subscriber: {
          ...(commands?.length ? { commands: new Set(commands) } : {}),
          ...(plugins?.length ? { plugins: new Set(plugins) } : {}),
        },
      };
    }),
  );
  api.get(
    '/ws/issues',
    ...stream('issues', (c) => {
      const ids = queryList(c, 'id');
      const computed = selectComputed(c.req.queries('computed') ?? []);
      return {
        filters: { ...(ids?.length ? { id: ids } : {}), ...(computed ? { computed } : {}) },
        subscriber: {
          ...(ids?.length ? { ids: new Set(ids) } : {}),
          ...(computed ? { computed } : {}),
        },
      };
    }),
  );
  api.get(
    '/ws/issues/:id',
    ...stream('issue', (c) => {
      const id = c.req.param('id')!;
      const computed = selectComputed(c.req.queries('computed') ?? []);
      return {
        filters: { id, ...(computed ? { computed } : {}) },
        subscriber: { ids: new Set([id]), ...(computed ? { computed } : {}) },
        async initial(subscriber) {
          const tracker = await project.getTracker();
          let snapshot = null;
          try {
            snapshot = await tracker.getIssue(id, {
              ...(computed ? { computed: computed as `${string}.${string}`[] } : {}),
              context: project.context,
            });
          } catch (error) {
            if (!(error instanceof TrackerError && error.code === 'IssueNotFound'))
              return subscriber.send({ type: 'error', error: toProblem(error).body });
          }
          subscriber.send({ type: 'issue.snapshot', id, snapshot });
        },
      };
    }),
  );

  if (options.openapi) {
    const yaml = toYaml(openapi);
    const page = scalarPage(`${basePath}/openapi.json`);
    api.get('/openapi.json', (c) => c.json(openapi));
    api.get('/openapi.yaml', (c) => {
      c.header('Content-Type', 'application/yaml; charset=utf-8');
      return c.body(yaml);
    });
    api.get('/docs', (c) => c.html(page));
  }

  let closed: Promise<void> | undefined;
  return {
    app: api as unknown as Hono,
    meta,
    types,
    openapi,
    events,
    close() {
      closed ??= (async () => {
        closing = true;
        await Promise.allSettled(active);
        await events.close();
      })();
      return closed;
    },
  };
}

/** Loads the project configuration and builds the HTTP API for it. */
export async function createIssueTrackerApi(
  options: ProjectOptions & ApiAppOptions = {},
): Promise<IssueTrackerApi> {
  const project = await openProject(options);
  try {
    const built = createApiApp(project, options);
    let closing: Promise<void> | undefined;
    return {
      ...built,
      project,
      close() {
        closing ??= (async () => {
          try {
            await built.close();
          } finally {
            await project.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await project.close();
    throw error;
  }
}

export interface ApiServer {
  server: ServerType;
  address: AddressInfo;
  /** Close realtime streams, drain requests, close storage and stop listening. */
  close(): Promise<void>;
}

/** Listens on Node.js with WebSocket support for the realtime streams. */
export async function serveApi(
  api: Pick<IssueTrackerApi, 'app' | 'close'>,
  options: { port?: number; hostname?: string } = {},
): Promise<ApiServer> {
  const websockets = new WebSocketServer({ noServer: true });
  const server = await new Promise<ServerType>((ready, reject) => {
    const created = serve(
      {
        fetch: api.app.fetch,
        port: options.port ?? 4000,
        hostname: options.hostname ?? '127.0.0.1',
        websocket: { server: websockets as never },
      },
      () => ready(created),
    );
    created.once('error', reject);
  });
  let closing: Promise<void> | undefined;
  return {
    server,
    address: server.address() as AddressInfo,
    close() {
      closing ??= (async () => {
        try {
          await api.close();
        } finally {
          await new Promise<void>((done) => {
            const http = server as Server;
            http.close(() => done());
            http.closeIdleConnections?.();
            // Stalled keep-alive clients must not block shutdown forever.
            setTimeout(() => http.closeAllConnections?.(), 5000).unref();
          });
          websockets.close();
        }
      })();
      return closing;
    },
  };
}
