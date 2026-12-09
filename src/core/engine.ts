import { resolve as resolvePath } from 'node:path';
import type {
  ActionContext,
  AnyPlugin,
  CallContext,
  CommandResult,
  IssueSnapshot,
  JsonObject,
  MutationChange,
  StoreRegistry,
  Tracker,
  TrackerConfig,
  TrackerDescription,
} from '../types.js';
import { canonical, clone, freeze, validate } from '../schema.js';
import { checkAbort, fail, TrackerError } from '../errors.js';
import { collectRecords } from '../storage/state.js';
import {
  issueQuerySchema,
  issueSchema,
  requireEpoch,
  resolve,
  sameSchema,
  validateQuery,
} from './registry.js';
import {
  asIssue,
  baseContext,
  readContext,
  scopedChanges,
  UnitOfWork,
  visible,
} from './mutations.js';
import { coreCommands } from './commands.js';
import { descriptionFromResolved } from '../discovery.js';

export async function register(
  config: TrackerConfig,
  tx: import('../types.js').WriteTransaction,
  resolved = resolve(config),
): Promise<StoreRegistry> {
  const stored = await tx.getRegistry();
  let changed = false;
  const issues = await collectRecords(tx, 'issues');
  if (!stored.workflow) {
    stored.workflow = clone(resolved.workflow);
    changed = true;
  } else if (canonical(stored.workflow) !== canonical(resolved.workflow))
    fail('WorkflowChangeRequired', 'Workflow changed; use reconfigureWorkflow');
  for (const plugin of resolved.plugins) {
    const wanted = resolved.schemas[plugin.id]!,
      previous = Object.hasOwn(stored.plugins, plugin.id) ? stored.plugins[plugin.id] : undefined;
    if (previous) {
      if (previous.dataVersion > wanted.dataVersion)
        fail('InvalidConfig', 'Plugin data downgrade is not supported', { pluginId: plugin.id });
      if (previous.dataVersion < wanted.dataVersion)
        fail('MigrationRequired', 'Plugin data requires migration', {
          pluginId: plugin.id,
          from: previous.dataVersion,
          to: wanted.dataVersion,
        });
      if (!sameSchema(previous, wanted))
        fail('PluginConflict', 'Schema changed without a data version change', {
          pluginId: plugin.id,
        });
    } else {
      if (issues.length && wanted.fieldsRequired)
        fail('MigrationRequired', 'Required issue fields need an install migration', {
          pluginId: plugin.id,
          from: 0,
          to: wanted.dataVersion,
        });
      Object.defineProperty(stored.plugins, plugin.id, {
        value: clone(wanted),
        writable: true,
        configurable: true,
        enumerable: true,
      });
      changed = true;
    }
  }
  for (const row of issues) {
    validate(issueSchema, row.value);
    if (!resolved.workflow.states.includes(row.value.status as string))
      fail('WorkflowChangeRequired', 'Stored issue has a status absent from workflow');
    const fields = row.value.fields as Record<string, JsonObject>;
    for (const [id, p] of Object.entries(stored.plugins))
      if (p.fields && (p.fieldsRequired || Object.hasOwn(fields, id)))
        validate(p.fields, Object.hasOwn(fields, id) ? fields[id] : {}, id);
  }
  if (changed) {
    stored.schemaEpoch++;
    await tx.setRegistry(stored);
  }
  return stored;
}

export async function createTracker<const P extends readonly AnyPlugin[] = readonly []>(
  config: TrackerConfig<P>,
): Promise<Tracker<P>> {
  const resolved = resolve(config),
    connection = await config.storage.open({
      baseDirectory: resolvePath(config.baseDirectory ?? process.cwd()),
    });
  let registry: StoreRegistry;
  try {
    registry = await connection.write((tx) => register(config, tx, resolved));
  } catch (error) {
    await connection.close();
    throw error;
  }
  const epoch = registry.schemaEpoch;
  const commands = new Map([...coreCommands(), ...resolved.commands]);
  let closing = false,
    closed = false,
    active = 0,
    resolveIdle: (() => void) | undefined;
  let closePromise: Promise<void> | undefined;
  const run = async <T>(fn: () => Promise<T>, internal = false): Promise<T> => {
    if (closed || (closing && !internal)) fail('TrackerClosed', 'Tracker is closed');
    active++;
    try {
      return await fn();
    } finally {
      active--;
      if (!active) resolveIdle?.();
    }
  };
  const reader: import('./mutations.js').Reader = (fn) =>
    connection.read(async (tx) => {
      requireEpoch(await tx.getRegistry(), epoch);
      return fn(tx);
    });
  const get = async (
    id: string,
    options: { computed?: readonly string[]; context?: CallContext } = {},
  ): Promise<IssueSnapshot & { computed?: Record<string, unknown> }> => {
    const call = options.context ?? {};
    checkAbort(call.signal);
    const selected = [...new Set(options.computed ?? [])];
    for (const field of selected)
      if (!resolved.computed.has(field))
        fail('UnknownComputedField', 'Unknown computed field', { field });
    const snapshot = await readContext(reader, 'issues', call, config, resolved).issues.get(id);
    if (!selected.length) return snapshot;
    const computed: Record<string, unknown> = {};
    for (const field of selected) {
      checkAbort(call.signal);
      const { owner, definition } = resolved.computed.get(field)!;
      try {
        const result = await definition.resolve(
          freeze(visible(snapshot, resolved, owner)),
          readContext(reader, owner, call, config, resolved),
        );
        checkAbort(call.signal);
        validate(definition.schema, result, field);
        computed[field] = clone(result);
      } catch (error) {
        if (call.signal?.aborted || (error instanceof TrackerError && error.code === 'Aborted'))
          throw new TrackerError('Aborted', 'Computed field was cancelled', { field, id });
        throw new TrackerError('ComputedFieldError', 'Computed field failed', { field, id });
      }
    }
    return { ...snapshot, computed };
  };
  const execute = async (
    name: string,
    input: unknown,
    call: CallContext = {},
    internal = false,
    sourceOwner?: string,
  ): Promise<CommandResult> =>
    run(async () => {
      checkAbort(call.signal);
      const found = commands.get(name);
      if (!found) fail('UnknownCommand', 'Unknown command', { command: name });
      const { owner, definition } = found;
      const effectiveOwner = owner === 'issues' && sourceOwner ? sourceOwner : owner;
      validate(definition.input, input, name);
      if (definition.mode === 'read') {
        const data = await reader(async (tx) =>
          definition.handler(
            clone(input),
            readContext(async (fn) => fn(tx), owner, call, config, resolved),
          ),
        );
        checkAbort(call.signal);
        validate(definition.output, data, name);
        return { data: clone(data), changedIssues: [], warnings: [] };
      }
      if (definition.mode === 'action') {
        await reader(async () => undefined);
        checkAbort(call.signal);
        const receipts: CommandResult[] = [],
          pending = new Set<Promise<unknown>>();
        let accepting = true;
        const startChild = <T>(
          fn: () => Promise<T>,
          completed?: (result: T) => void,
        ): Promise<T> => {
          if (!accepting)
            return Promise.reject(
              new TrackerError('ActionContextClosed', 'Action context is closed'),
            );
          if (pending.size)
            return Promise.reject(
              new TrackerError(
                'ConcurrentActionCall',
                'Only one SDK child call may be outstanding',
              ),
            );
          const promise = Promise.resolve().then(fn);
          pending.add(promise);
          promise.then(
            (result) => {
              completed?.(result);
              pending.delete(promise);
            },
            () => pending.delete(promise),
          );
          return promise;
        };
        const issueReader = readContext(reader, owner, call, config, resolved).issues;
        const ctx: ActionContext = {
          ...baseContext(config, owner, call, resolved),
          issues: {
            get: (id) => startChild(() => issueReader.get(id)),
            list: (query) => startChild(() => issueReader.list(query)),
          },
          execute(child, payload) {
            const entry = commands.get(child);
            return startChild(
              async () => {
                if (!entry || entry.definition.mode === 'action')
                  fail('UnknownCommand', 'Expected a read/write child command');
                if (
                  entry.owner !== 'issues' &&
                  entry.owner !== owner &&
                  !Object.hasOwn(resolved.byId.get(owner)?.dependencies ?? {}, entry.owner)
                )
                  fail('OwnershipError', 'Declare a dependency before calling another plugin');
                return execute(child, payload, call, true, owner);
              },
              (result) => {
                if (entry?.definition.mode === 'write') receipts.push(result);
              },
            );
          },
        };
        let data: unknown,
          problem: unknown,
          failed = false;
        try {
          const outcome = definition.handler(clone(input), Object.freeze(ctx));
          data = outcome && typeof outcome.then === 'function' ? await outcome : outcome;
        } catch (error) {
          failed = true;
          problem = error;
        }
        accepting = false;
        const settled = await Promise.allSettled([...pending]);
        const rejected = settled.find((item) => item.status === 'rejected');
        if (!failed && rejected?.status === 'rejected') {
          failed = true;
          problem = rejected.reason;
        }
        try {
          if (failed) throw problem;
          checkAbort(call.signal);
          validate(definition.output, data, name);
        } catch (error) {
          throw new TrackerError('ActionFailed', 'Action failed; previous commits remain', {
            receipts: receipts.map((r) => ({
              changedIssues: r.changedIssues as unknown as import('../types.js').JsonValue,
            })),
            causeCode: error instanceof TrackerError ? error.code : 'ActionError',
          });
        }
        const changes = new Map(receipts.flatMap((r) => r.changedIssues).map((r) => [r.id, r]));
        return {
          data: clone(data),
          changedIssues: [...changes.values()],
          warnings: receipts.flatMap((r) => r.warnings),
        };
      }
      let changes: MutationChange[] = [];
      const result = await connection.write(async (tx) => {
        const current = await tx.getRegistry();
        requireEpoch(current, epoch);
        const unit = new UnitOfWork(tx, current, resolved, config, call);
        let data: unknown,
          problem: unknown,
          failed = false;
        try {
          const outcome = definition.handler(clone(input), unit.context(effectiveOwner));
          data = outcome && typeof outcome.then === 'function' ? await outcome : outcome;
        } catch (error) {
          failed = true;
          problem = error;
        }
        try {
          await unit.finish();
        } catch (error) {
          if (!failed) problem = error;
          failed = true;
        }
        if (failed) throw problem;
        changes = await unit.changes();
        await unit.validate(changes);
        validate(definition.output, data, name);
        checkAbort(call.signal);
        return {
          data: clone(data),
          changedIssues: changes
            .filter((c) => c.collection === 'issues' && c.after)
            .map((c) => ({ id: c.id, revision: c.after!.revision })),
          warnings: [] as import('../types.js').HookWarning[],
        };
      });
      if (changes.length) {
        for (const plugin of resolved.plugins)
          for (const hook of plugin.hooks?.afterCommit ?? []) {
            const notification = freeze(
              clone({
                changes: scopedChanges(changes, plugin.id, resolved),
                changedIssues: result.changedIssues,
              }),
            );
            try {
              await hook.handler(notification, baseContext(config, plugin.id, call, resolved));
            } catch (error) {
              result.warnings.push({
                pluginId: plugin.id,
                code: error instanceof TrackerError ? error.code : 'HookError',
                message: 'After-commit hook failed',
              });
            }
          }
      }
      return result;
    }, internal);
  const tracker = {
    execute,
    getIssue: (id: string, options?: { computed?: readonly string[]; context?: CallContext }) =>
      run(() => get(id, options)),
    listIssues: (query?: import('../types.js').Query, call: CallContext = {}) =>
      run(async () => {
        checkAbort(call.signal);
        validateQuery(query, issueQuerySchema(resolved));
        return readContext(reader, 'issues', call, config, resolved).issues.list(query);
      }),
    describe(): TrackerDescription {
      if (closing || closed) fail('TrackerClosed', 'Tracker is closed');
      return descriptionFromResolved(resolved, config.storage.id);
    },
    close(): Promise<void> {
      if (!closePromise)
        closePromise = (async () => {
          closing = true;
          if (active) await new Promise<void>((r) => (resolveIdle = r));
          closed = true;
          await connection.close();
        })();
      return closePromise;
    },
  };
  return tracker as unknown as Tracker<P>;
}
