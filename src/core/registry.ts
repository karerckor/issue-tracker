import { satisfies, valid } from 'semver';
import type {
  AnyPlugin,
  AnyCommand,
  ComputedDefinition,
  PersistedPlugin,
  Schema,
  StoreRegistry,
  TrackerConfig,
  Workflow,
  Query,
} from '../types.js';
import { assertJson, canonical, checkSchema, clone, validate } from '../schema.js';
import { fail } from '../errors.js';
import { validateQueryShape } from '../query.js';

export const issueSchema: Schema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'title',
    'body',
    'status',
    'author',
    'related',
    'blockers',
    'subtasks',
    'fields',
  ],
  properties: {
    id: { type: 'string', minLength: 1 },
    title: { type: 'string', pattern: '\\S' },
    body: { type: 'string' },
    status: { type: 'string', minLength: 1 },
    author: { type: 'string', pattern: '\\S' },
    related: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
    blockers: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
    subtasks: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
    fields: { type: 'object', additionalProperties: { type: 'object' } },
  },
};
export interface Resolved {
  plugins: AnyPlugin[];
  byId: Map<string, AnyPlugin>;
  workflow: Workflow;
  commands: Map<string, { owner: string; definition: AnyCommand }>;
  computed: Map<string, { owner: string; definition: ComputedDefinition<any> }>;
  schemas: Record<string, PersistedPlugin>;
}
const namePattern = /^[a-z][a-zA-Z0-9_-]*$/;
function capture<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => capture(item)) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, capture(item)]),
    ) as T;
  return value;
}
export function validateWorkflow(workflow: Workflow): void {
  assertJson(workflow);
  if (
    !workflow ||
    !Array.isArray(workflow.states) ||
    !workflow.states.length ||
    workflow.states.some((s) => typeof s !== 'string' || !s) ||
    new Set(workflow.states).size !== workflow.states.length ||
    !workflow.states.includes(workflow.initial) ||
    !Array.isArray(workflow.transitions)
  )
    fail('InvalidConfig', 'Invalid workflow');
  for (const edge of workflow.transitions)
    if (
      !Array.isArray(edge) ||
      edge.length !== 2 ||
      !workflow.states.includes(edge[0]) ||
      !workflow.states.includes(edge[1])
    )
      fail('InvalidConfig', 'Invalid workflow transition');
}
export function resolve(config: TrackerConfig): Resolved {
  if (!config?.storage || typeof config.storage.open !== 'function')
    fail('InvalidConfig', 'A storage plugin is required');
  if (config.plugins !== undefined && !Array.isArray(config.plugins))
    fail('InvalidConfig', 'plugins must be an array');
  const source = [...(config.plugins ?? [])],
    byId = new Map<string, AnyPlugin>();
  for (const p of source) {
    if (p?.description !== undefined && typeof p.description !== 'string')
      fail('InvalidConfig', 'Plugin description must be a string');
    if (!p || !namePattern.test(p.id) || ['issues', 'system'].includes(p.id) || byId.has(p.id))
      fail('PluginConflict', 'Invalid or duplicate plugin ID');
    if (!valid(p.version) || !Number.isSafeInteger(p.dataVersion) || p.dataVersion < 1)
      fail('InvalidConfig', 'Invalid plugin version', { pluginId: p.id });
    assertJson(p.options ?? {});
    if (p.optionsSchema) {
      checkSchema(p.optionsSchema, p.id);
      validate(p.optionsSchema, p.options ?? {}, p.id);
    }
    byId.set(p.id, p);
  }
  const plugins: AnyPlugin[] = [];
  const remaining = new Set(source);
  while (remaining.size) {
    const next = source.find(
      (p) =>
        remaining.has(p) &&
        Object.keys(p.dependencies ?? {}).every((id) => plugins.some((done) => done.id === id)),
    );
    if (!next) {
      for (const p of remaining)
        for (const id of Object.keys(p.dependencies ?? {}))
          if (!byId.has(id))
            fail('DependencyError', 'Missing plugin dependency', {
              pluginId: p.id,
              dependency: id,
            });
      fail('DependencyError', 'Cyclic plugin dependencies');
    }
    for (const [id, range] of Object.entries(next.dependencies ?? {}))
      if (typeof range !== 'string' || !satisfies(byId.get(id)!.version, range))
        fail('DependencyError', 'Incompatible plugin dependency', {
          pluginId: next.id,
          dependency: id,
        });
    plugins.push(next);
    remaining.delete(next);
  }
  const providers = plugins.filter((p) => p.workflow);
  const workflow = config.workflow ?? (providers.length === 1 ? providers[0]!.workflow : undefined);
  if (!workflow) fail('InvalidConfig', 'Exactly one workflow is required');
  validateWorkflow(workflow);
  const commands: Resolved['commands'] = new Map(),
    computed: Resolved['computed'] = new Map(),
    schemas: Resolved['schemas'] = {};
  for (const p of plugins) {
    if (p.hooks !== undefined) {
      if (!p.hooks || typeof p.hooks !== 'object' || Array.isArray(p.hooks))
        fail('InvalidConfig', 'Invalid hook configuration', { pluginId: p.id });
      for (const phase of ['prepare', 'validate', 'afterCommit'] as const) {
        const hooks = p.hooks[phase];
        if (hooks === undefined) continue;
        if (!Array.isArray(hooks))
          fail('InvalidConfig', 'Hook phase must be an array', { pluginId: p.id, phase });
        for (const hook of hooks) {
          if (!hook || typeof hook !== 'object' || typeof hook.handler !== 'function')
            fail('InvalidConfig', 'Invalid hook handler', { pluginId: p.id, phase });
          const on = (hook as { on?: unknown }).on;
          if (
            on !== undefined &&
            (!Array.isArray(on) || on.some((name) => typeof name !== 'string' || !name))
          )
            fail('InvalidConfig', 'Invalid hook subscription', { pluginId: p.id, phase });
        }
      }
    }
    if (p.fields) checkSchema(p.fields, p.id);
    const collections: PersistedPlugin['collections'] = {};
    for (const [name, def] of Object.entries(p.collections ?? {})) {
      if (!namePattern.test(name) || !def?.schema)
        fail('PluginConflict', 'Invalid collection', { pluginId: p.id });
      checkSchema(def.schema, `${p.id}/${name}`);
      for (const index of def.indexes ?? [])
        if (
          !Array.isArray(index.fields) ||
          !index.fields.length ||
          index.fields.some((f) => typeof f !== 'string' || !f) ||
          (index.unique !== undefined && typeof index.unique !== 'boolean')
        )
          fail('InvalidConfig', 'Invalid index', { pluginId: p.id });
      collections[`${p.id}/${name}`] = clone(def);
    }
    schemas[p.id] = {
      dataVersion: p.dataVersion,
      ...(p.fields ? { fields: clone(p.fields) } : {}),
      ...(p.fieldsRequired ? { fieldsRequired: true } : {}),
      collections,
    };
    for (const [name, def] of Object.entries(p.commands ?? {})) {
      if (
        !namePattern.test(name) ||
        !['read', 'write', 'action'].includes(def.mode) ||
        typeof def.handler !== 'function'
      )
        fail('PluginConflict', 'Invalid command', { pluginId: p.id });
      checkSchema(def.input, `${p.id}.${name}.input`);
      if (def.description !== undefined && typeof def.description !== 'string')
        fail('InvalidConfig', 'Command description must be a string', { pluginId: p.id });
      checkSchema(def.output, `${p.id}.${name}.output`);
      commands.set(`${p.id}.${name}`, { owner: p.id, definition: def });
    }
    for (const [name, def] of Object.entries(p.computed ?? {})) {
      if (!namePattern.test(name) || typeof def.resolve !== 'function')
        fail('PluginConflict', 'Invalid computed field', { pluginId: p.id });
      checkSchema(def.schema, `${p.id}.${name}`);
      if (def.description !== undefined && typeof def.description !== 'string')
        fail('InvalidConfig', 'Computed description must be a string', { pluginId: p.id });
      computed.set(`${p.id}.${name}`, { owner: p.id, definition: def });
    }
  }
  const captured = plugins.map((plugin) => capture(plugin));
  return {
    plugins: captured,
    byId: new Map(captured.map((plugin) => [plugin.id, plugin])),
    workflow: clone(workflow),
    commands: new Map([...commands].map(([name, value]) => [name, capture(value)])),
    computed: new Map([...computed].map(([name, value]) => [name, capture(value)])),
    schemas,
  };
}
export function requireEpoch(registry: StoreRegistry, epoch: number): void {
  if (registry.schemaEpoch !== epoch)
    fail('SchemaChanged', 'Storage schema changed; reopen the tracker');
}
export function sameSchema(a: PersistedPlugin, b: PersistedPlugin): boolean {
  return canonical(a) === canonical(b);
}
export function issueQuerySchema(resolved: Resolved, owner = 'issues'): Schema {
  const allowed =
    owner === 'issues'
      ? new Set(resolved.byId.keys())
      : new Set([owner, ...Object.keys(resolved.byId.get(owner)?.dependencies ?? {})]);
  return {
    ...issueSchema,
    properties: {
      ...(issueSchema.properties as object),
      fields: {
        type: 'object',
        properties: Object.fromEntries(
          resolved.plugins
            .filter((p) => p.fields && allowed.has(p.id))
            .map((p) => [p.id, p.fields]),
        ),
      },
    },
  };
}
function pathSchema(def: Schema, path: string): Schema | undefined {
  let current = def;
  for (const part of path.split('.')) {
    const properties = current.properties as Record<string, Schema> | undefined;
    if (properties && Object.hasOwn(properties, part)) current = properties[part]!;
    else if (current.additionalProperties && typeof current.additionalProperties === 'object')
      current = current.additionalProperties as Schema;
    else return;
  }
  return current;
}
export function validateQuery(query: Query | undefined, definition: Schema): void {
  if (query === undefined) return;
  validateQueryShape(query);
  const scalar = (s: Schema | undefined) =>
    s &&
    [s.type]
      .flat()
      .every((type) => ['string', 'number', 'integer', 'boolean', 'null'].includes(type as string));
  for (const predicate of query.where ?? []) {
    const target = pathSchema(definition, predicate.field);
    if (
      predicate.op === 'contains'
        ? target?.type !== 'array' || !scalar(target.items as Schema)
        : !scalar(target)
    )
      fail('ValidationError', 'Query field is not a registered scalar field', {
        path: predicate.field,
      });
  }
  for (const order of query.orderBy ?? [])
    if (!scalar(pathSchema(definition, order.field)))
      fail('ValidationError', 'Sort field is not a registered scalar field', { path: order.field });
}
