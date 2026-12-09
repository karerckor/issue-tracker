import { createHash } from 'node:crypto';
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  Server,
  type CallToolResult,
  type Resource,
  type Tool,
} from '@modelcontextprotocol/server';
import { querySchema, schemaView, validateIssueQuery } from './discovery.js';
import { checkAbort, fail, TrackerError } from './errors.js';
import { openProject } from './project.js';
import { assertJson, validate } from './schema.js';
import type { CallContext, Schema } from './types.js';
import { PACKAGE_VERSION } from './version.js';

const instructions = [
  'Use tracker_describe or the issues://tracker resources to discover commands, issue fields, and workflow.',
  'Supply an explicit author when creating issues.',
  'Use tracker_get_issue with computed field names to opt into their values. Lists return stored data.',
  'Restart the server after changing the project configuration or plugins.',
].join(' ');

const emptyArguments: Tool['inputSchema'] = { type: 'object', additionalProperties: false };
const nameSchema = { type: 'string', minLength: 1 };

const getArguments = {
  ...emptyArguments,
  properties: { id: nameSchema, computed: { type: 'array', items: nameSchema } },
  required: ['id'],
} satisfies Tool['inputSchema'] & Schema<{ id: string; computed?: string[] }>;

const executeArguments = {
  ...emptyArguments,
  properties: { name: nameSchema, input: {} },
  required: ['name', 'input'],
} satisfies Tool['inputSchema'] & Schema<{ name: string; input: unknown }>;

const wrappedArguments = {
  ...emptyArguments,
  properties: { input: {} },
  required: ['input'],
} satisfies Tool['inputSchema'] & Schema<{ input: unknown }>;

type QualifiedName = `${string}.${string}`;

type RegisteredTool = {
  definition: Tool;
  invoke: (args: Record<string, unknown>, context: CallContext) => object | Promise<object>;
};

function result(payload: object, isError?: true): CallToolResult {
  return {
    structuredContent: { ...payload },
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError } : {}),
  };
}

function toolError(error: unknown): CallToolResult {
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
      return result({ code: error.code, message: error.message, details: error.details }, true);
    } catch {
      // An error with non-JSON details cannot be sent on the wire.
    }
  }
  return result(new TrackerError('InternalError', 'Tool execution failed').toJSON(), true);
}

function acceptsDirectArguments(input: Schema): boolean {
  const { type, properties, patternProperties, additionalProperties } = input;
  const object =
    type === 'object' || (Array.isArray(type) && type.length === 1 && type[0] === 'object');
  // The SDK drops an own __proto__ key when decoding the argument map. An
  // input nested under a named argument preserves all JSON object keys.
  return (
    object &&
    additionalProperties === false &&
    !(properties && Object.hasOwn(properties, '__proto__')) &&
    !Object.keys(patternProperties ?? {}).some((pattern) =>
      new RegExp(pattern, 'u').test('__proto__'),
    )
  );
}

// Give the embedded schema its own document so local references resolve from
// the command schema root. Discovery continues to expose the unmodified schema.
function wrapInput(input: Schema, digest: string): Tool['inputSchema'] {
  if (typeof input !== 'object')
    return { ...wrappedArguments, properties: { input } } as Tool['inputSchema'];
  const { $ref, ...schema } = input;
  const retrievalId = `https://issues.invalid/mcp/command/${digest}/input`;
  const documentId = typeof schema.$id === 'string' ? schema.$id.split('#', 1)[0] : undefined;
  const absoluteId =
    documentId && URL.canParse(documentId, retrievalId)
      ? new URL(documentId, retrievalId).href
      : retrievalId;
  const scoped = {
    ...schema,
    $id: absoluteId,
    // Draft-07 validators need an addressable embedded root. Append the
    // reference to allOf so existing pointer indices remain valid.
    ...($ref ? { allOf: [...((schema.allOf as Schema[] | undefined) ?? []), { $ref }] } : {}),
  };
  assertJson(scoped);
  // ListTools decodes `properties` as a JSON map. Keep the original value
  // schema in a separate definition to preserve its property names on the wire.
  return {
    ...wrappedArguments,
    properties: { input: { $ref: '#/definitions/input' } },
    definitions: { input: scoped },
  };
}

export async function createTaskTrackerMcpServer(options?: {
  cwd?: string;
  path?: string;
  actor?: string;
}): Promise<{ server: Server; close(): Promise<void> }> {
  const project = await openProject(options);
  const { description } = project;
  const tools = new Map<string, RegisteredTool>();
  const register = (
    name: string,
    description: string,
    inputSchema: Tool['inputSchema'],
    readOnlyHint: boolean,
    invoke: RegisteredTool['invoke'],
    command?: string,
  ) => {
    if (tools.has(name)) fail('InvalidConfig', 'MCP tool name collision', { name });
    tools.set(name, {
      definition: {
        name,
        description,
        inputSchema,
        annotations: { readOnlyHint },
        ...(command ? { _meta: { 'issues/command': command } } : {}),
      },
      invoke,
    });
  };

  const execute = async (name: string, input: unknown, context: CallContext) => {
    const command = Object.hasOwn(description.commands, name) ? description.commands[name] : null;
    if (!command) fail('UnknownCommand', 'Unknown command', { command: name });
    validate(command.input, input, name);
    const tracker = await project.getTracker();
    return tracker.execute(name as QualifiedName, input, context);
  };

  register(
    'tracker_describe',
    'Describe the configured tracker, plugins, schemas and workflow.',
    emptyArguments,
    true,
    (args) => {
      validate(emptyArguments, args, 'tracker_describe');
      return metadata;
    },
  );
  register(
    'tracker_get_issue',
    'Get an issue by ID. Include computed field names to resolve their values.',
    getArguments,
    true,
    async (args, context) => {
      validate<{ id: string; computed?: string[] }>(getArguments, args, 'tracker_get_issue');
      const { id, computed } = args;
      for (const field of computed ?? [])
        if (!Object.hasOwn(description.computed, field))
          fail('UnknownComputedField', 'Unknown computed field', { field });
      const tracker = await project.getTracker();
      return tracker.getIssue(id, { computed: computed as QualifiedName[] | undefined, context });
    },
  );
  register(
    'tracker_list_issues',
    'List stored issues with optional filters, ordering and pagination.',
    querySchema as Tool['inputSchema'],
    true,
    async (args, context) => {
      validateIssueQuery(description, args);
      const tracker = await project.getTracker();
      return tracker.listIssues(args, context);
    },
  );
  register(
    'tracker_execute',
    'Execute a qualified command with a JSON input value. Discover command schemas first.',
    executeArguments,
    false,
    (args, context) => {
      validate<{ name: string; input: unknown }>(executeArguments, args, 'tracker_execute');
      return execute(args.name, args.input, context);
    },
  );

  const mcpToolNames = Object.fromEntries(
    Object.entries(description.commands).map(([command, definition]) => {
      const digest = createHash('sha256').update(command).digest('hex');
      const name = /^[A-Za-z0-9._-]{1,64}$/.test(command)
        ? command
        : `tracker_cmd_${digest.slice(0, 52)}`;
      const directArguments = acceptsDirectArguments(definition.input);
      register(
        name,
        definition.description ?? `Execute ${command}.`,
        directArguments
          ? ({ ...definition.input, type: 'object' } as Tool['inputSchema'])
          : wrapInput(definition.input, digest),
        definition.mode === 'read',
        (args, context) => {
          if (directArguments) return execute(command, args, context);
          validate<{ input: unknown }>(wrappedArguments, args, command);
          return execute(command, args.input, context);
        },
        command,
      );
      return [command, name];
    }),
  );

  const metadata = { ...description, mcpToolNames };
  const views = {
    metadata,
    schema: schemaView(description),
    plugins: description.plugins,
    commands: { commands: description.commands, mcpToolNames },
    workflow: description.workflow,
  };
  const resources = new Map(
    Object.entries(views).map(([name, value]): [string, { definition: Resource; text: string }] => {
      const uri = `issues://tracker/${name}`;
      return [
        uri,
        { definition: { name, uri, mimeType: 'application/json' }, text: JSON.stringify(value) },
      ];
    }),
  );

  const server = new Server(
    { name: 'issues-mcp', version: PACKAGE_VERSION },
    { capabilities: { tools: {}, resources: {} }, instructions },
  );

  const active = new Set<Promise<CallToolResult>>();
  let closing: Promise<void> | undefined;
  server.setRequestHandler('tools/list', () => ({
    tools: [...tools.values()].map(({ definition }) => definition),
  }));
  server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
    const tool = tools.get(params.name);
    if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown tool');
    const signal = mcpReq.signal;
    const run = async () => {
      try {
        if (closing) fail('TrackerClosed', 'Tracker is closed');
        checkAbort(signal);
        const payload = await tool.invoke(params.arguments ?? {}, {
          ...project.context,
          signal,
        });
        return result(payload);
      } catch (error) {
        return toolError(error);
      }
    };
    const call = run();
    active.add(call);
    try {
      return await call;
    } finally {
      active.delete(call);
    }
  });
  server.setRequestHandler('resources/list', () => ({
    resources: [...resources.values()].map(({ definition }) => definition),
  }));
  server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', ({ params }) => {
    const resource = resources.get(params.uri);
    if (!resource) throw new ResourceNotFoundError(params.uri);
    return {
      contents: [{ uri: params.uri, mimeType: resource.definition.mimeType, text: resource.text }],
    };
  });

  return {
    server,
    close() {
      closing ??= (async () => {
        try {
          await server.close();
        } finally {
          await Promise.allSettled(active);
          await project.close();
        }
      })();
      return closing;
    },
  };
}
