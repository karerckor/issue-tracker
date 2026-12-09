import { resolve as resolvePath } from 'node:path';
import type {
  AnyPlugin,
  JsonObject,
  MigrationContext,
  PersistedPlugin,
  StoreRegistry,
  TrackerConfig,
  WriteTransaction,
} from '../types.js';
import { assertJson, canonical, clone, validate } from '../schema.js';
import { fail } from '../errors.js';
import { collectRecords } from '../storage/state.js';
import { issueSchema, resolve, sameSchema, type Resolved } from './registry.js';
import { baseContext, readContext } from './mutations.js';

async function validatePluginData(
  tx: WriteTransaction,
  id: string,
  shape: PersistedPlugin,
): Promise<void> {
  for (const row of await collectRecords(tx, 'issues')) {
    const fields = row.value.fields as Record<string, JsonObject>;
    if (!shape.fields && Object.hasOwn(fields, id))
      fail('ValidationError', 'Migration must remove an undeclared issue namespace', {
        pluginId: id,
      });
    if (shape.fields && (shape.fieldsRequired || Object.hasOwn(fields, id)))
      validate(shape.fields, Object.hasOwn(fields, id) ? fields[id] : {}, id);
  }
  for (const [name, definition] of Object.entries(shape.collections))
    for (const row of await collectRecords(tx, name)) validate(definition.schema, row.value, id);
}
async function runMigration(
  tx: WriteTransaction,
  plugin: AnyPlugin,
  resolved: Resolved,
  config: TrackerConfig,
  step: import('../types.js').MigrationStep,
  previous: PersistedPlugin | undefined,
  target: PersistedPlugin,
): Promise<void> {
  const reader = readContext(async (fn) => fn(tx), plugin.id, {}, config, resolved);
  const known = { ...(previous?.collections ?? {}), ...target.collections };
  const own = (name: string) => {
    const qualified = name.includes('/') ? name : `${plugin.id}/${name}`;
    if (!qualified.startsWith(`${plugin.id}/`) || !Object.hasOwn(known, qualified))
      fail('OwnershipError', 'Migration cannot access this collection', { pluginId: plugin.id });
    return qualified;
  };
  const pending = new Set<Promise<unknown>>(),
    errors: unknown[] = [];
  let accepting = true;
  const track = <T>(fn: () => Promise<T>): Promise<T> => {
    if (!accepting) return Promise.reject(new Error('Migration context closed'));
    const promise = Promise.resolve().then(fn);
    pending.add(promise);
    promise.then(
      () => pending.delete(promise),
      (error) => {
        pending.delete(promise);
        errors.push(error);
      },
    );
    return promise;
  };
  const context: MigrationContext = {
    ...baseContext(config, plugin.id, {}, resolved),
    issues: {
      ...reader.issues,
      setFields: (id, fields) =>
        track(async () => {
          assertJson(fields);
          const row = await tx.get('issues', id);
          if (!row) fail('IssueNotFound', 'Issue not found', { id });
          const next = { ...(row.value.fields as JsonObject) };
          if (fields === null) delete next[plugin.id];
          else
            Object.defineProperty(next, plugin.id, {
              value: clone(fields),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          await tx.replace('issues', { ...row.value, fields: next });
        }),
    },
    records: {
      get: async (name, id) =>
        name.includes('/') && !name.startsWith(`${plugin.id}/`)
          ? reader.records.get(name, id)
          : tx.get(own(name), id),
      query: async (name, query) =>
        name.includes('/') && !name.startsWith(`${plugin.id}/`)
          ? reader.records.query(name, query)
          : tx.query(own(name), query),
      insert: (name, value) => track(() => tx.insert(own(name), value)),
      replace: (name, value, expected) => track(() => tx.replace(own(name), value, expected)),
      remove: (name, id, expected) => track(() => tx.remove(own(name), id, expected)),
    },
  };
  let problem: unknown,
    failed = false;
  try {
    await step.migrate(Object.freeze(context));
  } catch (error) {
    failed = true;
    problem = error;
  }
  accepting = false;
  await Promise.allSettled([...pending]);
  if (failed) throw problem;
  if (errors.length) throw errors[0];
}

export async function migrate(
  config: TrackerConfig,
): Promise<{ schemaEpoch: number; steps: number }> {
  const resolved = resolve(config),
    connection = await config.storage.open({
      baseDirectory: resolvePath(config.baseDirectory ?? process.cwd()),
    });
  let steps = 0;
  try {
    return await connection.maintenance(async (session) => {
      for (const plugin of resolved.plugins) {
        const desired = resolved.schemas[plugin.id]!;
        let registry = await session.read((tx) => tx.getRegistry());
        let previous = Object.hasOwn(registry.plugins, plugin.id)
          ? registry.plugins[plugin.id]
          : undefined;
        if (previous?.dataVersion === desired.dataVersion) {
          if (!sameSchema(previous, desired))
            fail('PluginConflict', 'Schema changed without a data version change', {
              pluginId: plugin.id,
            });
          continue;
        }
        if (previous && previous.dataVersion > desired.dataVersion)
          fail('InvalidConfig', 'Plugin data downgrade is not supported', { pluginId: plugin.id });
        const issues = await session.read((tx) => collectRecords(tx, 'issues'));
        if (!previous && (!desired.fieldsRequired || !issues.length)) {
          await session.write(async (tx) => {
            const current = await tx.getRegistry();
            current.plugins[plugin.id] = clone(desired);
            current.workflow ??= clone(resolved.workflow);
            current.schemaEpoch++;
            await tx.setRegistry(current);
            await validatePluginData(tx, plugin.id, desired);
          });
          continue;
        }
        while ((previous?.dataVersion ?? 0) < desired.dataVersion) {
          const from = previous?.dataVersion ?? 0;
          const candidates = (plugin.migrations ?? []).filter((step) => step.from === from);
          if (candidates.length !== 1)
            fail('MigrationRequired', 'Missing or ambiguous migration step', {
              pluginId: plugin.id,
              from,
            });
          const step = candidates[0]!;
          if (
            typeof step.migrate !== 'function' ||
            !Number.isSafeInteger(step.to) ||
            step.to > desired.dataVersion ||
            step.to <= from ||
            (from > 0 && step.to !== from + 1)
          )
            fail('InvalidConfig', 'Invalid migration sequence', { pluginId: plugin.id });
          let target: PersistedPlugin;
          if (step.to === desired.dataVersion) target = clone(desired);
          else {
            if (!step.schema)
              fail('InvalidConfig', 'Intermediate migration needs its target schema', {
                pluginId: plugin.id,
                to: step.to,
              });
            target = {
              dataVersion: step.to,
              ...(step.schema.fields ? { fields: clone(step.schema.fields) } : {}),
              ...(step.schema.fieldsRequired ? { fieldsRequired: true } : {}),
              collections: Object.fromEntries(
                Object.entries(step.schema.collections ?? {}).map(([name, def]) => [
                  `${plugin.id}/${name}`,
                  clone(def),
                ]),
              ),
            };
          }
          await session.write(async (tx) => {
            const current = await tx.getRegistry();
            current.plugins[plugin.id] = clone(target);
            current.workflow ??= clone(resolved.workflow);
            await tx.setRegistry(current);
            await runMigration(tx, plugin, resolved, config, step, previous, target);
            await validatePluginData(tx, plugin.id, target);
            for (const row of await collectRecords(tx, 'issues')) validate(issueSchema, row.value);
            current.schemaEpoch++;
            await tx.setRegistry(current);
          });
          previous = target;
          steps++;
        }
      }
      return { schemaEpoch: (await session.read((tx) => tx.getRegistry())).schemaEpoch, steps };
    });
  } finally {
    await connection.close();
  }
}

export async function reconfigureWorkflow(
  config: TrackerConfig,
  options: { statusMap?: Record<string, string> } = {},
): Promise<{ schemaEpoch: number }> {
  const resolved = resolve(config);
  assertJson(options);
  const connection = await config.storage.open({
    baseDirectory: resolvePath(config.baseDirectory ?? process.cwd()),
  });
  try {
    return await connection.maintenance((session) =>
      session.write(async (tx) => {
        const registry = await tx.getRegistry();
        if (registry.workflow && canonical(registry.workflow) === canonical(resolved.workflow))
          return { schemaEpoch: registry.schemaEpoch };
        for (const row of await collectRecords(tx, 'issues')) {
          const status = row.value.status as string;
          if (resolved.workflow.states.includes(status)) continue;
          const target = Object.hasOwn(options.statusMap ?? {}, status)
            ? options.statusMap![status]
            : undefined;
          if (!target || !resolved.workflow.states.includes(target))
            fail('ValidationError', 'Missing valid mapping for a stored status', { status });
          await tx.replace('issues', { ...row.value, status: target });
        }
        registry.workflow = clone(resolved.workflow);
        registry.schemaEpoch++;
        await tx.setRegistry(registry);
        return { schemaEpoch: registry.schemaEpoch };
      }),
    );
  } finally {
    await connection.close();
  }
}
