import { issueSchema as baseIssueSchema, resolve } from './core/registry.js';
import { schemaView } from './discovery.js';
import { clone } from './schema.js';
import type {
  CollectionDefinition,
  CommandMode,
  JsonObject,
  Schema,
  TrackerConfig,
  TrackerDescription,
  Workflow,
} from './types.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './version.js';

/** Where an issue field comes from. Computed fields are virtual: resolved on read, never stored. */
export type FieldKind = 'core' | 'stored' | 'computed';

export interface FieldDescriptor {
  /** Core property name, stored field namespace (plugin ID) or qualified computed name. */
  name: string;
  kind: FieldKind;
  /** Plugin that contributes the field, or null for core issue properties. */
  plugin: string | null;
  /** True when the value is resolved on read and is not persisted. */
  virtual: boolean;
  /** True when every stored issue must carry the field. */
  required: boolean;
  /** True when the field can be used in `where` and `orderBy` (subject to scalar rules). */
  queryable: boolean;
  /** Path used in issue queries, e.g. `status` or `fields.labels.values`. Null for virtual fields. */
  queryPath: string | null;
  /** JSON Pointer of the value inside an API issue snapshot. */
  pointer: string;
  /** How to request the value. Virtual fields need `?computed=NAME` (or `*`). */
  select: 'always' | 'computed';
  description?: string;
  schema: Schema;
}

export interface RouteDescriptor {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  description: string;
}

export interface CommandDescriptor {
  name: string;
  /** Owning plugin, or null for core `issues.*` commands. */
  plugin: string | null;
  core: boolean;
  mode: CommandMode;
  readOnly: boolean;
  description?: string;
  input: Schema;
  output: Schema;
  route: RouteDescriptor;
}

export interface CollectionDescriptor {
  name: string;
  plugin: string;
  schema: Schema;
  indexes: { fields: string[]; unique?: boolean }[];
}

export interface HookSummary {
  prepare: number;
  validate: number;
  afterCommit: number;
}

export interface PluginDescriptor {
  id: string;
  version: string;
  dataVersion: number;
  description?: string;
  dependencies: Record<string, string>;
  /** Qualified command names contributed by the plugin. */
  commands: string[];
  /** Field names contributed by the plugin (stored namespace and virtual computed fields). */
  fields: string[];
  /** Stored field namespace (`issue.fields[pluginId]`), if any. */
  storedField: { name: string; required: boolean; schema: Schema } | null;
  /** Qualified names of virtual (computed) fields contributed by the plugin. */
  computed: string[];
  collections: string[];
  hooks: HookSummary;
  /** True when the tracker workflow comes from this plugin. */
  providesWorkflow: boolean;
  /** Schema of plugin options. Option values are never exposed. */
  optionsSchema?: Schema;
  migrations: { from: number; to: number }[];
}

export interface ApiMeta {
  formatVersion: 1;
  package: { name: string; version: string };
  storage: { id: string };
  workflow: Workflow & { source: string | null };
  plugins: PluginDescriptor[];
  commands: Record<string, CommandDescriptor>;
  fields: FieldDescriptor[];
  collections: Record<string, CollectionDescriptor>;
  query: TrackerDescription['query'];
  schema: JsonObject;
  routes: RouteDescriptor[];
}

export const apiRoutes: RouteDescriptor[] = [
  { method: 'GET', path: '/health', description: 'Liveness probe.' },
  { method: 'GET', path: '/meta', description: 'Complete tracker metadata.' },
  { method: 'GET', path: '/meta/plugins', description: 'Installed plugins.' },
  { method: 'GET', path: '/meta/plugins/:id', description: 'One installed plugin.' },
  { method: 'GET', path: '/meta/commands', description: 'Available commands and schemas.' },
  { method: 'GET', path: '/meta/commands/:name', description: 'One command and its schemas.' },
  {
    method: 'GET',
    path: '/meta/fields',
    description: 'Core, stored and virtual issue fields. Filter with ?kind, ?plugin, ?virtual.',
  },
  { method: 'GET', path: '/meta/workflow', description: 'Workflow states and transitions.' },
  { method: 'GET', path: '/meta/schema', description: 'JSON Schemas for issues and queries.' },
  { method: 'GET', path: '/types', description: 'TypeScript declarations for hono/client.' },
  {
    method: 'GET',
    path: '/issues',
    description:
      'List issues. Query: limit, cursor, status (repeatable), where and orderBy (JSON), computed.',
  },
  {
    method: 'POST',
    path: '/issues/query',
    description: 'List issues with a JSON query body and optional computed fields.',
  },
  { method: 'POST', path: '/issues', description: 'Create an issue (issues.create).' },
  {
    method: 'GET',
    path: '/issues/:id',
    description: 'Get an issue. Use ?computed=NAME (repeatable or comma separated) or ?computed=*.',
  },
  { method: 'PATCH', path: '/issues/:id', description: 'Update an issue (issues.update).' },
  {
    method: 'POST',
    path: '/issues/:id/transition',
    description: 'Move an issue to another status (issues.transition).',
  },
  { method: 'POST', path: '/issues/:id/link', description: 'Link issues (issues.link).' },
  { method: 'POST', path: '/issues/:id/unlink', description: 'Unlink issues (issues.unlink).' },
  { method: 'POST', path: '/commands/:name', description: 'Execute any command by name.' },
  {
    method: 'GET',
    path: '/ws/commands',
    description: 'WebSocket stream of command results. Filter with ?command and ?plugin.',
  },
  {
    method: 'GET',
    path: '/ws/issues',
    description: 'WebSocket stream of issue changes. Filter with ?id; add ?computed.',
  },
  {
    method: 'GET',
    path: '/ws/issues/:id',
    description: 'WebSocket stream of one issue: its snapshot, then each change.',
  },
];

const coreDescriptions: Record<string, string> = {
  id: 'Issue identifier.',
  title: 'Issue title.',
  body: 'Issue body.',
  status: 'Workflow status.',
  author: 'Issue author.',
  related: 'Related issue IDs.',
  blockers: 'Blocking issue IDs.',
  subtasks: 'Subtask issue IDs.',
};

export function commandPath(name: string): string {
  return `/commands/${name}`;
}

function ownerOf(qualified: string): string | null {
  const owner = qualified.slice(0, qualified.indexOf('.'));
  return owner === 'issues' ? null : owner;
}

/**
 * Describes what the HTTP API exposes for a configuration: plugins, commands,
 * stored and virtual fields, collections and workflow. Plugin option values
 * are deliberately omitted because they can hold credentials.
 */
export function describeApi(config: TrackerConfig, description: TrackerDescription): ApiMeta {
  const resolved = resolve(config);
  const workflowSource = config.workflow
    ? null
    : (resolved.plugins.find((plugin) => plugin.workflow)?.id ?? null);
  const commands: Record<string, CommandDescriptor> = {};
  for (const [name, command] of Object.entries(description.commands)) {
    const plugin = ownerOf(name);
    commands[name] = {
      name,
      plugin,
      core: plugin === null,
      mode: command.mode,
      readOnly: command.mode === 'read',
      ...(command.description !== undefined ? { description: command.description } : {}),
      input: command.input,
      output: command.output,
      route: {
        method: 'POST',
        path: commandPath(name),
        description: command.description ?? `Execute ${name}.`,
      },
    };
  }

  const issueProperties = description.issueSchema.properties as Record<string, Schema>;
  const coreRequired = new Set(baseIssueSchema.required as string[]);
  const fields: FieldDescriptor[] = Object.entries(issueProperties)
    .filter(([name]) => name !== 'fields')
    .map(([name, schema]) => ({
      name,
      kind: 'core',
      plugin: null,
      virtual: false,
      required: coreRequired.has(name),
      queryable: true,
      queryPath: name,
      pointer: `/issue/${name}`,
      select: 'always',
      ...(coreDescriptions[name] ? { description: coreDescriptions[name] } : {}),
      schema,
    }));
  const required = new Set(description.requiredFields);
  for (const [name, schema] of Object.entries(description.fields))
    fields.push({
      name,
      kind: 'stored',
      plugin: name,
      virtual: false,
      required: required.has(name),
      queryable: true,
      queryPath: `fields.${name}`,
      pointer: `/issue/fields/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`,
      select: 'always',
      ...(typeof schema.description === 'string' ? { description: schema.description } : {}),
      schema,
    });
  for (const [name, computed] of Object.entries(description.computed))
    fields.push({
      name,
      kind: 'computed',
      plugin: ownerOf(name),
      virtual: true,
      required: false,
      queryable: false,
      queryPath: null,
      pointer: `/computed/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`,
      select: 'computed',
      ...(computed.description !== undefined ? { description: computed.description } : {}),
      schema: computed.schema,
    });

  const collections: Record<string, CollectionDescriptor> = {};
  for (const [name, collection] of Object.entries(description.collections) as [
    string,
    CollectionDefinition,
  ][])
    collections[name] = {
      name,
      plugin: name.slice(0, name.indexOf('/')),
      schema: collection.schema,
      indexes: collection.indexes ?? [],
    };

  const plugins: PluginDescriptor[] = description.plugins.map((summary) => {
    const plugin = resolved.byId.get(summary.id)!;
    const storedField = Object.hasOwn(description.fields, summary.id)
      ? {
          name: summary.id,
          required: required.has(summary.id),
          schema: description.fields[summary.id]!,
        }
      : null;
    const computed = Object.keys(description.computed).filter((n) => ownerOf(n) === summary.id);
    return {
      ...summary,
      commands: Object.keys(commands).filter((name) => commands[name]!.plugin === summary.id),
      fields: [...(storedField ? [storedField.name] : []), ...computed],
      storedField,
      computed,
      collections: Object.keys(collections).filter((n) => collections[n]!.plugin === summary.id),
      hooks: {
        prepare: plugin.hooks?.prepare?.length ?? 0,
        validate: plugin.hooks?.validate?.length ?? 0,
        afterCommit: plugin.hooks?.afterCommit?.length ?? 0,
      },
      providesWorkflow: workflowSource === summary.id,
      ...(plugin.optionsSchema ? { optionsSchema: clone(plugin.optionsSchema) } : {}),
      migrations: (plugin.migrations ?? []).map(({ from, to }) => ({ from, to })),
    };
  });

  return clone({
    formatVersion: 1,
    package: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    storage: description.storage,
    workflow: { ...description.workflow, source: workflowSource },
    plugins,
    commands,
    fields,
    collections,
    query: description.query,
    schema: schemaView(description),
    routes: [...apiRoutes, ...Object.values(commands).map((command) => command.route)],
  });
}
