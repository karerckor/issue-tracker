import type { Schema, TrackerDescription } from './types.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './version.js';

type Node = Schema | boolean | undefined;

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function key(name: string): string {
  return identifier.test(name) ? name : JSON.stringify(name);
}

function pad(depth: number): string {
  return '  '.repeat(depth);
}

function literal(value: unknown, depth: number): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `readonly [${value.map((v) => literal(v, depth)).join(', ')}]`;
  const entries = Object.entries(value);
  if (!entries.length) return '{}';
  return `{\n${entries
    .map(([k, v]) => `${pad(depth + 1)}${key(k)}: ${literal(v, depth + 1)};`)
    .join('\n')}\n${pad(depth)}}`;
}

function union(types: string[]): string {
  const unique = [...new Set(types)];
  if (!unique.length) return 'never';
  if (unique.includes('unknown')) return 'unknown';
  return unique.length === 1 ? unique[0]! : unique.map(group).join(' | ');
}

function intersection(types: string[]): string {
  const relevant = [...new Set(types)].filter((type) => type !== 'unknown');
  if (!relevant.length) return 'unknown';
  return relevant.length === 1 ? relevant[0]! : relevant.map(group).join(' & ');
}

function group(type: string): string {
  const simple =
    /^[\w$.<>[\]]+$/.test(type) || /^"(?:[^"\\]|\\.)*"$/.test(type) || singleBlock(type);
  return simple ? type : `(${type})`;
}

/** True when the whole type is one `{ ... }` or `[ ... ]` literal, optionally followed by `[]`. */
function singleBlock(type: string): boolean {
  const body = type.replace(/(\[\])+$/, '');
  if (!body.startsWith('{') && !body.startsWith('[')) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[' || char === '(') depth++;
    else if (char === '}' || char === ']' || char === ')') {
      depth--;
      if (depth === 0 && i !== body.length - 1) return false;
    }
  }
  return depth === 0;
}

function pointer(root: Schema, ref: string): Node {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const part = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~');
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part))
      return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current as Node;
}

/**
 * Converts a draft-07 JSON Schema to a TypeScript type expression. Recursive
 * and external references degrade to `unknown` so the output always compiles.
 */
export function schemaToType(schema: Node, root: Schema = schema as Schema, depth = 0): string {
  return convert(schema, root, depth, []);
}

function convert(
  node: Node,
  root: Schema,
  depth: number,
  stack: object[],
  parent?: Schema,
): string {
  if (node === true || node === undefined) return 'unknown';
  if (node === false) return 'never';
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return 'unknown';
  if (stack.includes(node) || stack.length > 32) return 'unknown';
  const next = [...stack, node];
  if (typeof node.$ref === 'string') return convert(pointer(root, node.$ref), root, depth, next);
  if (Object.hasOwn(node, 'const')) return literal(node.const, depth);
  if (Array.isArray(node.enum)) return union(node.enum.map((value) => literal(value, depth)));

  const parts: string[] = [];
  const constraint = requiredConstraint(node, root, depth, next, parent);
  const base = constraint ?? typed(node, root, depth, next);
  if (base !== undefined) parts.push(base);
  // Subschemas that only list required names refine the properties of this schema.
  const scope = node.properties ? node : parent;
  if (Array.isArray(node.allOf))
    parts.push(...node.allOf.map((item) => convert(item as Node, root, depth, next, scope)));
  for (const keyword of ['anyOf', 'oneOf'] as const)
    if (Array.isArray(node[keyword]))
      parts.push(
        union((node[keyword] as Node[]).map((item) => convert(item, root, depth, next, scope))),
      );
  return intersection(parts);
}

function requiredConstraint(
  node: Schema,
  root: Schema,
  depth: number,
  stack: object[],
  parent?: Schema,
): string | undefined {
  if (
    !parent ||
    !Array.isArray(node.required) ||
    node.type !== undefined ||
    node.properties !== undefined ||
    node.additionalProperties !== undefined ||
    node.patternProperties !== undefined
  )
    return undefined;
  const properties = (parent.properties ?? {}) as Record<string, Node>;
  const lines = (node.required as string[]).map(
    (name) =>
      `${pad(depth + 1)}${key(name)}: ${
        Object.hasOwn(properties, name)
          ? convert(properties[name], root, depth + 1, stack)
          : 'unknown'
      };`,
  );
  return lines.length ? `{\n${lines.join('\n')}\n${pad(depth)}}` : undefined;
}

function typed(node: Schema, root: Schema, depth: number, stack: object[]): string | undefined {
  let types = node.type === undefined ? [] : [node.type].flat().map(String);
  if (!types.length) {
    if (node.properties || node.additionalProperties !== undefined || node.required)
      types = ['object'];
    else if (node.items !== undefined) types = ['array'];
    else return undefined;
  }
  return union(
    types.map((type) => {
      switch (type) {
        case 'string':
          return 'string';
        case 'number':
        case 'integer':
          return 'number';
        case 'boolean':
          return 'boolean';
        case 'null':
          return 'null';
        case 'array':
          return arrayType(node, root, depth, stack);
        case 'object':
          return objectType(node, root, depth, stack);
        default:
          return 'unknown';
      }
    }),
  );
}

function arrayType(node: Schema, root: Schema, depth: number, stack: object[]): string {
  const items = node.items as Node | Node[];
  if (Array.isArray(items)) {
    const tuple = items.map((item) => convert(item, root, depth, stack));
    const rest =
      node.additionalItems === false
        ? []
        : [`...${group(convert(node.additionalItems as Node, root, depth, stack))}[]`];
    return `[${[...tuple, ...rest].join(', ')}]`;
  }
  return `${group(convert(items, root, depth, stack))}[]`;
}

function objectType(node: Schema, root: Schema, depth: number, stack: object[]): string {
  const properties = (node.properties ?? {}) as Record<string, Node>;
  const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : []);
  const lines = Object.entries(properties).map(
    ([name, value]) =>
      `${pad(depth + 1)}${key(name)}${required.has(name) ? '' : '?'}: ${convert(value, root, depth + 1, stack)};`,
  );
  const additional = node.additionalProperties as Node;
  const patterns = node.patternProperties as Record<string, Node> | undefined;
  let index: string | undefined;
  if (patterns && Object.keys(patterns).length) index = 'unknown';
  else if (additional === undefined || additional === true) index = 'unknown';
  else if (additional !== false)
    // An index signature must cover every named property, so keep it precise only without them.
    index = lines.length ? 'unknown' : convert(additional, root, depth + 1, stack);
  if (index !== undefined) lines.push(`${pad(depth + 1)}[key: string]: ${index};`);
  return lines.length ? `{\n${lines.join('\n')}\n${pad(depth)}}` : '{}';
}

function interfaceBody(entries: [string, string][]): string {
  return entries.length
    ? `{\n${entries.map(([name, type]) => `  ${key(name)}: ${type};`).join('\n')}\n}`
    : '{}';
}

const staticDeclarations = `export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type JsonSchema = { [key: string]: unknown };

export interface Page<T> {
  items: T[];
  cursor?: string;
}
export type QueryScalar = string | number | boolean | null;
export type QueryPredicate =
  | { field: string; op: 'eq'; value: QueryScalar }
  | { field: string; op: 'contains'; value: QueryScalar }
  | { field: string; op: 'in'; value: QueryScalar[] };
export interface IssueQuery {
  where?: QueryPredicate[];
  orderBy?: { field: string; direction?: 'asc' | 'desc' }[];
  limit?: number;
  cursor?: string;
}
export type ComputedSelection = ComputedFieldName | '*';
export interface IssueSearch extends IssueQuery {
  /** Virtual fields to resolve for each listed issue. Use '*' for all. */
  computed?: ComputedSelection[];
}
export interface IssueSnapshot {
  issue: Issue;
  revision: number;
  /** Present only when computed fields were requested. */
  computed?: Partial<ComputedFields>;
}
export interface ChangedIssue {
  id: string;
  revision: number;
}
export interface HookWarning {
  pluginId: string;
  code: string;
  message: string;
}
export interface CommandResult<T> {
  data: T;
  changedIssues: ChangedIssue[];
  warnings: HookWarning[];
}
export interface ApiError {
  code: string;
  message: string;
  details: JsonObject;
}

export type FieldKind = 'core' | 'stored' | 'computed';
export interface FieldDescriptor {
  name: string;
  kind: FieldKind;
  plugin: PluginId | null;
  /** True for computed fields: resolved on read and never stored. */
  virtual: boolean;
  required: boolean;
  queryable: boolean;
  queryPath: string | null;
  pointer: string;
  select: 'always' | 'computed';
  description?: string;
  schema: JsonSchema;
}
export interface RouteDescriptor {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  description: string;
}
export type CommandMode = 'read' | 'write' | 'action';
export interface CommandDescriptor {
  name: CommandName;
  plugin: PluginId | null;
  core: boolean;
  mode: CommandMode;
  readOnly: boolean;
  description?: string;
  input: JsonSchema;
  output: JsonSchema;
  route: RouteDescriptor;
}
export interface CollectionDescriptor {
  name: string;
  plugin: PluginId;
  schema: JsonSchema;
  indexes: { fields: string[]; unique?: boolean }[];
}
export interface PluginDescriptor {
  id: PluginId;
  version: string;
  dataVersion: number;
  description?: string;
  dependencies: Record<string, string>;
  commands: CommandName[];
  fields: string[];
  storedField: { name: string; required: boolean; schema: JsonSchema } | null;
  computed: ComputedFieldName[];
  collections: string[];
  hooks: { prepare: number; validate: number; afterCommit: number };
  providesWorkflow: boolean;
  optionsSchema?: JsonSchema;
  migrations: { from: number; to: number }[];
}
export interface Workflow {
  initial: WorkflowStatus;
  states: WorkflowStatus[];
  transitions: [WorkflowStatus, WorkflowStatus][];
}
export interface TrackerMeta {
  formatVersion: 1;
  package: { name: string; version: string };
  storage: { id: string };
  workflow: Workflow & { source: PluginId | null };
  plugins: PluginDescriptor[];
  commands: { [K in CommandName]: CommandDescriptor & { name: K } };
  fields: FieldDescriptor[];
  collections: Record<string, CollectionDescriptor>;
  query: {
    schema: JsonSchema;
    operators: string[];
    computed: false;
    maxPageSize: number;
  };
  schema: JsonObject;
  routes: RouteDescriptor[];
}

interface EventBase {
  /** Monotonic sequence number for this server process. */
  seq: number;
  time: string;
  requestId?: string;
  actor?: string;
}
type CommandOwner<N extends string> = N extends \`issues.\${string}\`
  ? null
  : N extends \`\${infer P}.\${string}\`
    ? P
    : string;
/** Result of a command executed through the API; \`command\` narrows input and data. */
export type CommandExecutedEvent = {
  [N in CommandName]: EventBase & {
    type: 'command.executed';
    command: N;
    plugin: CommandOwner<N>;
    mode: Commands[N]['mode'];
    ok: true;
    input: Commands[N]['input'];
    result: CommandResult<Commands[N]['output']>;
  };
}[CommandName];
export type CommandFailedEvent = {
  [N in CommandName]: EventBase & {
    type: 'command.failed';
    command: N;
    plugin: CommandOwner<N>;
    mode: Commands[N]['mode'];
    ok: false;
    /** The submitted input; it may not match the schema. */
    input: unknown;
    error: ApiError;
    /** Issues an action committed before it failed. */
    changedIssues: ChangedIssue[];
  };
}[CommandName];
export type CommandEvent = CommandExecutedEvent | CommandFailedEvent;
export interface IssueChangedEvent extends EventBase {
  type: 'issue.changed';
  id: string;
  /** Revision written by the command; the snapshot can be newer. */
  revision: number;
  command: CommandName;
  snapshot: IssueSnapshot | null;
}
export interface IssueSnapshotEvent {
  type: 'issue.snapshot';
  id: string;
  /** Null when the issue does not exist (yet). */
  snapshot: IssueSnapshot | null;
}
export type StreamControlEvent =
  | { type: 'ready'; stream: 'commands' | 'issues' | 'issue'; filters: JsonObject }
  | { type: 'error'; error: ApiError }
  | { type: 'pong' };
/** Messages of /ws/commands. */
export type CommandStreamEvent = CommandEvent | StreamControlEvent;
/** Messages of /ws/issues. */
export type IssuesStreamEvent = IssueChangedEvent | StreamControlEvent;
/** Messages of /ws/issues/:id. */
export type IssueStreamEvent = IssueSnapshotEvent | IssueChangedEvent | StreamControlEvent;
/** Client messages accepted by every stream. */
export type StreamClientMessage = { type: 'ping' };

type ErrorStatus = 400 | 401 | 404 | 409 | 413 | 500 | 503;
type Socket<Q> = { input: { query?: Q }; output: {}; outputFormat: 'ws'; status: 101 };
type SocketWithParam<Q> = {
  input: { param: { id: string }; query?: Q };
  output: {};
  outputFormat: 'ws';
  status: 101;
};
type StreamAuth = {
  /** Bearer token for browsers, which cannot set WebSocket headers. */
  token?: string;
};
type Endpoint<I, O> =
  | { input: I; output: O; outputFormat: 'json'; status: 200 }
  | { input: I; output: ApiError; outputFormat: 'json'; status: ErrorStatus };
type ComputedQuery = { computed?: ComputedSelection | ComputedSelection[] };
type ListQuery = ComputedQuery & {
  limit?: string;
  cursor?: string;
  status?: WorkflowStatus | WorkflowStatus[];
  /** JSON encoded QueryPredicate[]. */
  where?: string;
  /** JSON encoded IssueQuery['orderBy']. */
  orderBy?: string;
};
type IssueParam = { param: { id: string } };
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandEndpoint<N extends CommandName> = Endpoint<
  { json: Commands[N]['input'] },
  CommandResult<Commands[N]['output']>
>;
type CommandRoutes = {
  [N in CommandName as \`/commands/\${N}\`]: { $post: CommandEndpoint<N> };
};

export type ApiSchema = CommandRoutes & {
  '/health': { $get: Endpoint<{}, { ok: true; version: string }> };
  '/meta': { $get: Endpoint<{}, TrackerMeta> };
  '/meta/plugins': { $get: Endpoint<{}, PluginDescriptor[]> };
  '/meta/plugins/:id': { $get: Endpoint<{ param: { id: string } }, PluginDescriptor> };
  '/meta/commands': { $get: Endpoint<{}, TrackerMeta['commands']> };
  '/meta/commands/:name': { $get: Endpoint<{ param: { name: string } }, CommandDescriptor> };
  '/meta/fields': {
    $get: Endpoint<
      { query?: { kind?: FieldKind | FieldKind[]; plugin?: string | string[]; virtual?: 'true' | 'false' } },
      FieldDescriptor[]
    >;
  };
  '/meta/workflow': { $get: Endpoint<{}, TrackerMeta['workflow']> };
  '/meta/schema': { $get: Endpoint<{}, JsonObject> };
  '/types': { $get: { input: {}; output: string; outputFormat: 'text'; status: 200 } };
  '/issues': {
    $get: Endpoint<{ query?: ListQuery }, Page<IssueSnapshot>>;
    $post: CommandEndpoint<'issues.create'>;
  };
  '/issues/query': { $post: Endpoint<{ json: IssueSearch }, Page<IssueSnapshot>> };
  '/issues/:id': {
    $get: Endpoint<IssueParam & { query?: ComputedQuery }, IssueSnapshot>;
    $patch: Endpoint<
      IssueParam & { json: Without<Commands['issues.update']['input'], 'id'> },
      CommandResult<Commands['issues.update']['output']>
    >;
  };
  '/issues/:id/transition': {
    $post: Endpoint<
      IssueParam & { json: Without<Commands['issues.transition']['input'], 'id'> },
      CommandResult<Commands['issues.transition']['output']>
    >;
  };
  '/issues/:id/link': {
    $post: Endpoint<
      IssueParam & { json: Without<Commands['issues.link']['input'], 'id'> },
      CommandResult<Commands['issues.link']['output']>
    >;
  };
  '/issues/:id/unlink': {
    $post: Endpoint<
      IssueParam & { json: Without<Commands['issues.unlink']['input'], 'id'> },
      CommandResult<Commands['issues.unlink']['output']>
    >;
  };
  '/commands/:name': {
    $post: Endpoint<{ param: { name: string }; json: unknown }, CommandResult<unknown>>;
  };
  /** WebSocket: CommandStreamEvent messages. */
  '/ws/commands': {
    $get: Socket<
      StreamAuth & { command?: CommandName | CommandName[]; plugin?: PluginId | 'issues' | (PluginId | 'issues')[] }
    >;
  };
  /** WebSocket: IssuesStreamEvent messages. */
  '/ws/issues': {
    $get: Socket<StreamAuth & ComputedQuery & { id?: string | string[] }>;
  };
  /** WebSocket: IssueStreamEvent messages. */
  '/ws/issues/:id': { $get: SocketWithParam<StreamAuth & ComputedQuery> };
};

/** Pass to hc: \`hc<AppType>('http://localhost:4000')\`. */
export type AppType = Hono<{}, ApiSchema, '/'>;
`;

const coreInputs: Record<string, (fields: string) => string> = {
  'issues.create': (fields) => `{
      id?: string;
      title: string;
      body?: string;
      author: string;
      status?: WorkflowStatus;
      related?: string[];
      blockers?: string[];
      subtasks?: string[];
      fields?: ${fields};
    }`,
  'issues.update': (fields) => `{
      id: string;
      expectedRevision?: number;
      changes: { title?: string; body?: string; fields?: ${fields} };
    }`,
  'issues.transition': () => `{ id: string; status: WorkflowStatus; expectedRevision?: number }`,
};

/**
 * Generates self-contained TypeScript declarations describing the HTTP API of
 * a configuration. The only import is `hono` (type-only), so a frontend can use
 * the file with `hc<AppType>()` without installing the tracker package.
 */
export function generateApiTypes(description: TrackerDescription): string {
  const required = new Set(description.requiredFields);
  const issueProperties = description.issueSchema.properties as Record<string, Schema>;
  const fieldEntries = Object.entries(description.fields).map(
    ([name, schema]) =>
      [`${key(name)}${required.has(name) ? '' : '?'}`, schemaToType(schema, schema, 1)] as const,
  );
  const storedFields = fieldEntries.length
    ? `{\n${fieldEntries.map(([name, type]) => `  ${name}: ${type};`).join('\n')}\n}`
    : '{}';
  // Fields are validated per namespace, so inputs may name any registered subset.
  const fieldsInput = 'Partial<IssueFields>';

  const issueEntries: [string, string][] = Object.entries(issueProperties).map(([name, schema]) => [
    name,
    name === 'status'
      ? 'WorkflowStatus'
      : name === 'fields'
        ? 'IssueFields'
        : schemaToType(schema, schema, 1),
  ]);
  const computedEntries: [string, string][] = Object.entries(description.computed).map(
    ([name, { schema }]) => [name, schemaToType(schema, schema, 1)],
  );
  const commandEntries: [string, string][] = Object.entries(description.commands).map(
    ([name, command]) => {
      const input =
        coreInputs[name]?.(fieldsInput) ?? schemaToType(command.input, command.input, 2);
      const output = schemaToType(command.output, command.output, 2);
      const doc = command.description
        ? `\n    /** ${command.description.replaceAll('*/', '*\\/')} */`
        : '';
      return [
        name,
        `{${doc}\n    mode: ${JSON.stringify(command.mode)};\n    input: ${input};\n    output: ${output};\n  }`,
      ];
    },
  );
  const plugins = description.plugins.map((plugin) => JSON.stringify(plugin.id));

  return [
    `// Generated by issues-api (${PACKAGE_NAME} ${PACKAGE_VERSION}). Do not edit.`,
    '// Regenerate with `issues-api types` after changing plugins or the tracker configuration.',
    "import type { Hono } from 'hono';",
    '',
    `export type WorkflowStatus = ${union(description.workflow.states.map((s) => JSON.stringify(s)))};`,
    `export type PluginId = ${union(plugins)};`,
    'export type CommandName = keyof Commands;',
    'export type ComputedFieldName = keyof ComputedFields;',
    '',
    '/** Stored plugin fields, keyed by plugin ID (`issue.fields[pluginId]`). */',
    `export interface IssueFields ${storedFields}`,
    '/** Virtual fields: resolved on read when requested with `computed`, never stored. */',
    `export interface ComputedFields ${interfaceBody(computedEntries)}`,
    `export interface Issue ${interfaceBody(issueEntries)}`,
    `export interface Commands ${interfaceBody(commandEntries)}`,
    '',
    staticDeclarations,
  ].join('\n');
}
