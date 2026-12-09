import { querySchema } from './discovery.js';
import { clone } from './schema.js';
import type { JsonObject, JsonValue, TrackerDescription } from './types.js';
import { PACKAGE_VERSION } from './version.js';

export interface OpenApiOptions {
  /** Server URL or path prefix, e.g. `/api`. Defaults to `/`. */
  basePath?: string;
  /** Declare bearer authentication (the server runs with a token). */
  bearerAuth?: boolean;
  title?: string;
}

type Json = JsonObject;

const mapKeywords = ['properties', 'patternProperties', 'definitions', '$defs', 'dependencies'];
const schemaKeywords = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'propertyNames',
  'if',
  'then',
  'else',
  'not',
];
const listKeywords = ['allOf', 'anyOf', 'oneOf'];

/**
 * Re-roots a standalone draft-07 schema at `#/components/schemas/NAME`:
 * local references are rewritten, `$schema`/`$id` are dropped, and tuple
 * `items` arrays become OpenAPI 3.1 (JSON Schema 2020-12) `prefixItems`.
 */
export function embedSchema(schema: unknown, component: string): JsonValue {
  const prefix = `#/components/schemas/${component.replaceAll('~', '~0').replaceAll('/', '~1')}`;
  const walk = (node: unknown): JsonValue => {
    if (node === null || typeof node !== 'object' || Array.isArray(node))
      return clone(node) as JsonValue;
    const source = node as Record<string, unknown>;
    const out: Json = {};
    for (const [name, value] of Object.entries(source)) {
      if (name === '$schema' || name === '$id') continue;
      if (name === '$ref' && typeof value === 'string')
        out.$ref = value.startsWith('#') ? prefix + value.slice(1) : value;
      else if (mapKeywords.includes(name) && value && typeof value === 'object')
        out[name] = Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            // Draft-07 `dependencies` mixes schemas and required-name arrays.
            Array.isArray(item) ? (clone(item) as JsonValue) : walk(item),
          ]),
        );
      else if (schemaKeywords.includes(name)) out[name] = walk(value);
      else if (listKeywords.includes(name) && Array.isArray(value)) out[name] = value.map(walk);
      else if (name === 'items') {
        if (Array.isArray(value)) out.prefixItems = value.map(walk);
        else out.items = walk(value);
      } else out[name] = clone(value) as JsonValue;
    }
    if (Array.isArray(source.items)) {
      delete out.additionalItems;
      if (source.additionalItems !== undefined) out.items = walk(source.additionalItems);
    }
    return out;
  };
  return walk(schema);
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: Json, description = 'Success') => ({
  description,
  content: { 'application/json': { schema } },
});
const body = (schema: Json, required = true) => ({
  required,
  content: { 'application/json': { schema } },
});
const pathParam = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'string' },
});
const queryParam = (name: string, description: string, schema: Json, explode = true) => ({
  name,
  in: 'query',
  required: false,
  description,
  schema,
  ...(schema.type === 'array' ? { style: 'form', explode } : {}),
});
const errors = {
  '4XX': { $ref: '#/components/responses/Error' },
  '5XX': { $ref: '#/components/responses/Error' },
};
const strings = { type: 'array', items: { type: 'string' } };
const object = (properties: Json, required: string[] = Object.keys(properties)): Json => ({
  type: 'object',
  properties,
  required,
});

function staticSchemas(description: TrackerDescription): Json {
  const changedIssue = object({ id: { type: 'string' }, revision: { type: 'integer' } });
  const apiError = object({
    code: { type: 'string' },
    message: { type: 'string' },
    details: { type: 'object' },
  });
  const descriptorRoute = object({
    method: { enum: ['GET', 'POST', 'PATCH'] },
    path: { type: 'string' },
    description: { type: 'string' },
  });
  const eventBase = {
    seq: { type: 'integer', description: 'Monotonic sequence number for this server process' },
    time: { type: 'string', format: 'date-time' },
    requestId: { type: 'string' },
    actor: { type: 'string' },
  };
  const commandCommon = {
    command: { type: 'string' },
    plugin: { type: ['string', 'null'] },
    mode: { enum: ['read', 'write', 'action'] },
    input: {},
  };
  const snapshotOrNull = { oneOf: [ref('IssueSnapshot'), { type: 'null' }] };
  return {
    ApiError: apiError,
    ChangedIssue: changedIssue,
    HookWarning: object({
      pluginId: { type: 'string' },
      code: { type: 'string' },
      message: { type: 'string' },
    }),
    IssueQuery: embedSchema(querySchema, 'IssueQuery') as Json,
    IssueSearch: (() => {
      const search = embedSchema(querySchema, 'IssueSearch') as Json;
      search.properties = {
        ...(search.properties as Json),
        computed: {
          type: 'array',
          items: { enum: [...Object.keys(description.computed), '*'] },
          description: 'Virtual fields to resolve for each issue; `*` selects all.',
        },
      };
      return search;
    })(),
    IssuePage: object(
      { items: { type: 'array', items: ref('IssueSnapshot') }, cursor: { type: 'string' } },
      ['items'],
    ),
    RouteDescriptor: descriptorRoute,
    PluginDescriptor: object(
      {
        id: { type: 'string' },
        version: { type: 'string' },
        dataVersion: { type: 'integer' },
        description: { type: 'string' },
        dependencies: { type: 'object', additionalProperties: { type: 'string' } },
        commands: strings,
        fields: strings,
        storedField: {
          oneOf: [
            object({ name: { type: 'string' }, required: { type: 'boolean' }, schema: {} }),
            { type: 'null' },
          ],
        },
        computed: strings,
        collections: strings,
        hooks: object({
          prepare: { type: 'integer' },
          validate: { type: 'integer' },
          afterCommit: { type: 'integer' },
        }),
        providesWorkflow: { type: 'boolean' },
        optionsSchema: { type: 'object' },
        migrations: {
          type: 'array',
          items: object({ from: { type: 'integer' }, to: { type: 'integer' } }),
        },
      },
      [
        'id',
        'version',
        'dataVersion',
        'dependencies',
        'commands',
        'fields',
        'storedField',
        'computed',
        'collections',
        'hooks',
        'providesWorkflow',
        'migrations',
      ],
    ),
    CommandDescriptor: object(
      {
        name: { type: 'string' },
        plugin: { type: ['string', 'null'] },
        core: { type: 'boolean' },
        mode: { enum: ['read', 'write', 'action'] },
        readOnly: { type: 'boolean' },
        description: { type: 'string' },
        input: {},
        output: {},
        route: ref('RouteDescriptor'),
      },
      ['name', 'plugin', 'core', 'mode', 'readOnly', 'input', 'output', 'route'],
    ),
    FieldDescriptor: object(
      {
        name: { type: 'string' },
        kind: { enum: ['core', 'stored', 'computed'] },
        plugin: { type: ['string', 'null'] },
        virtual: { type: 'boolean', description: 'Computed on read and never stored' },
        required: { type: 'boolean' },
        queryable: { type: 'boolean' },
        queryPath: { type: ['string', 'null'] },
        pointer: { type: 'string' },
        select: { enum: ['always', 'computed'] },
        description: { type: 'string' },
        schema: {},
      },
      [
        'name',
        'kind',
        'plugin',
        'virtual',
        'required',
        'queryable',
        'queryPath',
        'pointer',
        'select',
        'schema',
      ],
    ),
    Workflow: object({
      initial: { type: 'string' },
      states: strings,
      transitions: {
        type: 'array',
        items: {
          type: 'array',
          prefixItems: [{ type: 'string' }, { type: 'string' }],
          items: false,
        },
      },
      source: { type: ['string', 'null'] },
    }),
    TrackerMeta: object({
      formatVersion: { const: 1 },
      package: object({ name: { type: 'string' }, version: { type: 'string' } }),
      storage: object({ id: { type: 'string' } }),
      workflow: ref('Workflow'),
      plugins: { type: 'array', items: ref('PluginDescriptor') },
      commands: { type: 'object', additionalProperties: ref('CommandDescriptor') },
      fields: { type: 'array', items: ref('FieldDescriptor') },
      collections: { type: 'object' },
      query: { type: 'object' },
      schema: { type: 'object' },
      routes: { type: 'array', items: ref('RouteDescriptor') },
    }),
    CommandEvent: {
      oneOf: [
        object(
          {
            type: { const: 'command.executed' },
            ...eventBase,
            ...commandCommon,
            ok: { const: true },
            result: object({
              data: {},
              changedIssues: { type: 'array', items: ref('ChangedIssue') },
              warnings: { type: 'array', items: ref('HookWarning') },
            }),
          },
          ['type', 'seq', 'time', 'command', 'plugin', 'mode', 'ok', 'input', 'result'],
        ),
        object(
          {
            type: { const: 'command.failed' },
            ...eventBase,
            ...commandCommon,
            ok: { const: false },
            error: ref('ApiError'),
            changedIssues: { type: 'array', items: ref('ChangedIssue') },
          },
          [
            'type',
            'seq',
            'time',
            'command',
            'plugin',
            'mode',
            'ok',
            'input',
            'error',
            'changedIssues',
          ],
        ),
      ],
    },
    IssueChangedEvent: object(
      {
        type: { const: 'issue.changed' },
        ...eventBase,
        id: { type: 'string' },
        revision: { type: 'integer' },
        command: { type: 'string' },
        snapshot: snapshotOrNull,
      },
      ['type', 'seq', 'time', 'id', 'revision', 'command', 'snapshot'],
    ),
    IssueSnapshotEvent: object({
      type: { const: 'issue.snapshot' },
      id: { type: 'string' },
      snapshot: snapshotOrNull,
    }),
    StreamControlEvent: {
      oneOf: [
        object({
          type: { const: 'ready' },
          stream: { enum: ['commands', 'issues', 'issue'] },
          filters: { type: 'object' },
        }),
        object({ type: { const: 'error' }, error: ref('ApiError') }),
        object({ type: { const: 'pong' } }),
      ],
    },
  };
}

/**
 * Builds an OpenAPI 3.1 document for the HTTP API of a configuration,
 * including one operation per plugin command and the realtime streams.
 */
export function generateOpenApi(
  description: TrackerDescription,
  options: OpenApiOptions = {},
): Json {
  const schemas: Json = staticSchemas(description);
  schemas.Issue = embedSchema(description.issueSchema, 'Issue');
  // Stored plugin fields, as typed namespaces of issue.fields.
  (schemas.Issue as Json).properties = {
    ...((schemas.Issue as Json).properties as Json),
    fields: {
      type: 'object',
      properties: Object.fromEntries(
        Object.keys(description.fields).map((name) => [name, ref(`fields.${name}`)]),
      ),
      required: description.requiredFields,
      additionalProperties: { type: 'object' },
    },
  };
  for (const [name, schema] of Object.entries(description.fields))
    schemas[`fields.${name}`] = embedSchema(schema, `fields.${name}`);
  for (const [name, computed] of Object.entries(description.computed))
    schemas[`computed.${name}`] = {
      ...(embedSchema(computed.schema, `computed.${name}`) as Json),
      ...(computed.description ? { description: computed.description } : {}),
    };
  schemas.ComputedFields = {
    type: 'object',
    description: 'Virtual fields: resolved on read when requested, never stored.',
    properties: Object.fromEntries(
      Object.keys(description.computed).map((name) => [name, ref(`computed.${name}`)]),
    ),
    additionalProperties: false,
  };
  schemas.IssueSnapshot = object(
    {
      issue: ref('Issue'),
      revision: { type: 'integer', minimum: 1 },
      computed: ref('ComputedFields'),
    },
    ['issue', 'revision'],
  );

  const tags: Json[] = [
    { name: 'Issues', description: 'Core issue routes (aliases of issues.* commands).' },
    { name: 'Meta', description: 'Plugins, commands, stored and virtual fields, workflow.' },
    { name: 'Realtime', description: 'WebSocket streams of command results and issue changes.' },
  ];
  const plugins = new Map(description.plugins.map((plugin) => [plugin.id, plugin]));
  const paths: Json = {};
  const commandResult = (name: string) => ({
    type: 'object',
    properties: {
      data: ref(`commands.${name}.output`),
      changedIssues: { type: 'array', items: ref('ChangedIssue') },
      warnings: { type: 'array', items: ref('HookWarning') },
    },
    required: ['data', 'changedIssues', 'warnings'],
  });
  const usedTags = new Set<string>();
  for (const [name, command] of Object.entries(description.commands)) {
    schemas[`commands.${name}.input`] = embedSchema(command.input, `commands.${name}.input`);
    schemas[`commands.${name}.output`] = embedSchema(command.output, `commands.${name}.output`);
    const owner = name.slice(0, name.indexOf('.'));
    const tag = owner === 'issues' ? 'Core commands' : `Plugin: ${owner}`;
    if (!usedTags.has(tag)) {
      usedTags.add(tag);
      const plugin = plugins.get(owner);
      tags.push({
        name: tag,
        description:
          plugin?.description ??
          (plugin
            ? `Commands of the ${owner} plugin (${plugin.version}).`
            : 'Core issue commands.'),
      });
    }
    paths[`/commands/${name}`] = {
      post: {
        operationId: name,
        tags: [tag],
        summary: command.description ?? `Execute ${name}`,
        description: `Mode: \`${command.mode}\`${command.mode === 'read' ? ' (read-only)' : ''}.`,
        requestBody: body(ref(`commands.${name}.input`)),
        responses: { 200: json(commandResult(name)), ...errors },
      },
    };
  }

  const computedParam = queryParam(
    'computed',
    'Virtual fields to resolve: repeat, separate with commas, or `*` for all.',
    { type: 'array', items: { type: 'string' } },
  );
  const issueId = pathParam('id', 'Issue ID');
  const issueCommand = (name: string, summary: string) => {
    const input = embedSchema(description.commands[name]!.input, `commands.${name}.input`) as Json;
    const properties = { ...(input.properties as Json) };
    delete properties.id;
    return {
      tags: ['Issues'],
      operationId: `issues_${name.slice(7)}_route`,
      summary,
      parameters: [issueId],
      requestBody: body({
        ...input,
        properties,
        required: ((input.required as string[]) ?? []).filter((key) => key !== 'id'),
      }),
      responses: { 200: json(commandResult(name)), ...errors },
    };
  };
  const get = (
    operationId: string,
    tag: string,
    summary: string,
    schema: Json,
    extra: Json = {},
  ) => ({
    get: {
      operationId,
      tags: [tag],
      summary,
      ...extra,
      responses: { 200: json(schema), ...errors },
    },
  });
  const websocket = (operationId: string, summary: string, events: Json, parameters: Json[]) => ({
    get: {
      operationId,
      tags: ['Realtime'],
      summary,
      description:
        'WebSocket endpoint. Messages are JSON server events; send `{"type":"ping"}` to receive `{"type":"pong"}`. ' +
        'Browsers cannot set headers on a WebSocket, so pass the bearer token as `?token=` when the server requires one.',
      'x-websocket': true,
      parameters: [
        ...parameters,
        ...(options.bearerAuth
          ? [queryParam('token', 'Bearer token for browser clients', { type: 'string' })]
          : []),
      ],
      responses: {
        101: {
          description: 'Switching protocols. Each message matches the event schema.',
          content: {
            'application/json': { schema: { oneOf: [events, ref('StreamControlEvent')] } },
          },
        },
        426: { $ref: '#/components/responses/Error' },
        ...errors,
      },
    },
  });

  Object.assign(paths, {
    '/health': get(
      'health',
      'Meta',
      'Liveness probe',
      object({ ok: { const: true }, version: { type: 'string' } }),
      {
        security: [],
      },
    ),
    '/meta': get('getMeta', 'Meta', 'All tracker metadata', ref('TrackerMeta')),
    '/meta/plugins': get('listPlugins', 'Meta', 'Installed plugins', {
      type: 'array',
      items: ref('PluginDescriptor'),
    }),
    '/meta/plugins/{id}': get('getPlugin', 'Meta', 'One plugin', ref('PluginDescriptor'), {
      parameters: [pathParam('id', 'Plugin ID')],
    }),
    '/meta/commands': get('listCommands', 'Meta', 'Available commands', {
      type: 'object',
      additionalProperties: ref('CommandDescriptor'),
    }),
    '/meta/commands/{name}': get('getCommand', 'Meta', 'One command', ref('CommandDescriptor'), {
      parameters: [pathParam('name', 'Qualified command name')],
    }),
    '/meta/fields': get(
      'listFields',
      'Meta',
      'Core, stored and virtual issue fields',
      { type: 'array', items: ref('FieldDescriptor') },
      {
        parameters: [
          queryParam('kind', 'Field kinds', {
            type: 'array',
            items: { enum: ['core', 'stored', 'computed'] },
          }),
          queryParam('plugin', 'Plugin IDs', { type: 'array', items: { type: 'string' } }),
          queryParam('virtual', 'Only virtual (true) or stored (false) fields', {
            enum: ['true', 'false'],
          }),
        ],
      },
    ),
    '/meta/workflow': get('getWorkflow', 'Meta', 'Workflow', ref('Workflow')),
    '/meta/schema': get('getSchema', 'Meta', 'JSON Schema view', { type: 'object' }),
    '/types': {
      get: {
        operationId: 'getTypes',
        tags: ['Meta'],
        summary: 'TypeScript declarations for hono/client',
        responses: {
          200: {
            description: 'Declarations',
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
          ...errors,
        },
      },
    },
    '/issues': {
      get: {
        operationId: 'listIssues',
        tags: ['Issues'],
        summary: 'List issues',
        parameters: [
          queryParam('limit', 'Page size', { type: 'integer', minimum: 1, maximum: 1000 }),
          queryParam('cursor', 'Cursor from the previous page (repeat the same filters)', {
            type: 'string',
          }),
          queryParam('status', 'Statuses to include', {
            type: 'array',
            items: { enum: description.workflow.states },
          }),
          queryParam('where', 'JSON encoded predicate array', { type: 'string' }),
          queryParam('orderBy', 'JSON encoded order array', { type: 'string' }),
          computedParam,
        ],
        responses: { 200: json(ref('IssuePage')), ...errors },
      },
      post: {
        operationId: 'createIssue',
        tags: ['Issues'],
        summary: 'Create an issue (issues.create)',
        requestBody: body(ref('commands.issues.create.input')),
        responses: { 200: json(commandResult('issues.create')), ...errors },
      },
    },
    '/issues/query': {
      post: {
        operationId: 'queryIssues',
        tags: ['Issues'],
        summary: 'List issues with a JSON query',
        requestBody: body(ref('IssueSearch'), false),
        responses: { 200: json(ref('IssuePage')), ...errors },
      },
    },
    '/issues/{id}': {
      get: {
        operationId: 'getIssue',
        tags: ['Issues'],
        summary: 'Get an issue',
        parameters: [issueId, computedParam],
        responses: { 200: json(ref('IssueSnapshot')), ...errors },
      },
      patch: issueCommand('issues.update', 'Update an issue (issues.update)'),
    },
    '/issues/{id}/transition': {
      post: issueCommand('issues.transition', 'Change status (issues.transition)'),
    },
    '/issues/{id}/link': { post: issueCommand('issues.link', 'Link issues (issues.link)') },
    '/issues/{id}/unlink': { post: issueCommand('issues.unlink', 'Unlink issues (issues.unlink)') },
    '/commands/{name}': {
      post: {
        operationId: 'executeCommand',
        tags: ['Core commands'],
        summary: 'Execute any command by name',
        parameters: [pathParam('name', 'Qualified command name')],
        requestBody: body({}),
        responses: {
          200: json(
            object({
              data: {},
              changedIssues: { type: 'array', items: ref('ChangedIssue') },
              warnings: { type: 'array', items: ref('HookWarning') },
            }),
          ),
          ...errors,
        },
      },
    },
    '/ws/commands': websocket('streamCommands', 'Stream command results', ref('CommandEvent'), [
      queryParam('command', 'Only these commands', { type: 'array', items: { type: 'string' } }),
      queryParam('plugin', 'Only commands of these plugins (`issues` for core)', {
        type: 'array',
        items: { type: 'string' },
      }),
    ]),
    '/ws/issues': websocket(
      'streamIssues',
      'Stream changes of all (or selected) issues',
      ref('IssueChangedEvent'),
      [
        queryParam('id', 'Only these issue IDs', { type: 'array', items: { type: 'string' } }),
        computedParam,
      ],
    ),
    '/ws/issues/{id}': websocket(
      'streamIssue',
      'Stream one issue: its current snapshot, then every change',
      { oneOf: [ref('IssueSnapshotEvent'), ref('IssueChangedEvent')] },
      [issueId, computedParam],
    ),
  });

  return clone({
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'Issue Tracker API',
      version: PACKAGE_VERSION,
      description: [
        'JSON HTTP API of a configured issue tracker.',
        `Plugins: ${description.plugins.map((p) => `\`${p.id}\` ${p.version}`).join(', ') || 'none'}.`,
        `Workflow: ${description.workflow.states.map((s) => `\`${s}\``).join(' → ')}.`,
      ].join('\n\n'),
    },
    servers: [{ url: options.basePath?.replace(/\/+$/, '') || '/' }],
    tags,
    paths,
    components: {
      schemas,
      responses: { Error: json(ref('ApiError'), 'Error') },
      ...(options.bearerAuth
        ? { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }
        : {}),
    },
    ...(options.bearerAuth ? { security: [{ bearer: [] }] } : {}),
  }) as Json;
}

/** HTML page that renders the document with Scalar from its CDN. */
export function scalarPage(specUrl: string, title = 'Issue Tracker API'): string {
  // The toolbar adds hosted-service prompts that do not apply to a self-hosted API.
  const config = JSON.stringify({
    url: specUrl,
    showDeveloperTools: 'never',
  }).replaceAll('<', '\\u003c');
  const safeTitle = title.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${safeTitle}</title>
    <link rel="icon" href="data:," />
  </head>
  <body>
    <div id="app"></div>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1"></script>
    <script>
      Scalar.createApiReference('#app', ${config});
    </script>
  </body>
</html>
`;
}
