import { randomUUID } from 'node:crypto';
import type {
  AnyPlugin,
  BaseContext,
  CallContext,
  CreateIssueInput,
  Issue,
  IssueSnapshot,
  JsonObject,
  LinkInput,
  MutationChange,
  Query,
  ReadContext,
  ReadTransaction,
  StoredRecord,
  StoreRegistry,
  TrackerConfig,
  TransitionInput,
  UpdateIssueInput,
  WriteContext,
  WriteTransaction,
} from '../types.js';
import { assertJson, canonical, clone, defaults, freeze, validate } from '../schema.js';
import { checkAbort, fail, TrackerError } from '../errors.js';
import { collectRecords } from '../storage/state.js';
import { issueQuerySchema, issueSchema, validateQuery, type Resolved } from './registry.js';
import { commandInputs } from './commands.js';

export const asIssue = (row: StoredRecord): IssueSnapshot => ({
  issue: clone(row.value) as unknown as Issue,
  revision: row.revision,
});
export function visible(
  snapshot: IssueSnapshot,
  resolved: Resolved,
  owner = 'issues',
): IssueSnapshot {
  const result = clone(snapshot);
  const allowed =
    owner === 'issues'
      ? new Set(resolved.byId.keys())
      : new Set([owner, ...Object.keys(resolved.byId.get(owner)?.dependencies ?? {})]);
  result.issue.fields = Object.fromEntries(
    Object.entries(result.issue.fields).filter(([id]) => allowed.has(id)),
  );
  return result;
}
export function baseContext(
  config: TrackerConfig,
  owner: string,
  call: CallContext,
  resolved: Resolved,
): BaseContext {
  return {
    options: freeze(clone(resolved.byId.get(owner)?.options ?? {})),
    call: Object.freeze({
      ...call,
      ...(call.metadata ? { metadata: freeze(clone(call.metadata)) } : {}),
    }),
    now: () => (config.clock?.() ?? new Date()).toISOString(),
    newId: () => config.generateId?.() ?? randomUUID(),
  };
}
export type Reader = <T>(fn: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
export function readContext(
  reader: Reader,
  owner: string,
  call: CallContext,
  config: TrackerConfig,
  resolved: Resolved,
): ReadContext {
  const qualify = (name: string) => {
    const qualified = name.includes('/') ? name : `${owner}/${name}`,
      target = qualified.split('/')[0]!;
    if (target !== owner && !Object.hasOwn(resolved.byId.get(owner)?.dependencies ?? {}, target))
      fail('OwnershipError', 'Declare a dependency before accessing another plugin', {
        pluginId: owner,
      });
    if (
      !resolved.byId.has(target) ||
      !Object.hasOwn(resolved.schemas[target]!.collections, qualified)
    )
      fail('ValidationError', 'Unknown plugin collection', { collection: qualified });
    return qualified;
  };
  const context: ReadContext = {
    ...baseContext(config, owner, call, resolved),
    issues: {
      async get(id) {
        return reader(async (tx) => {
          const row = await tx.get('issues', id);
          if (!row) fail('IssueNotFound', 'Issue not found', { id });
          return visible(asIssue(row), resolved, owner);
        });
      },
      async list(query) {
        validateQuery(query, issueQuerySchema(resolved, owner));
        return reader(async (tx) => {
          const page = await tx.query('issues', query);
          return {
            ...page,
            items: page.items.map((row) => visible(asIssue(row), resolved, owner)),
          };
        });
      },
    },
    records: {
      async get(name, id) {
        return reader((tx) => tx.get(qualify(name), id));
      },
      async query(name, query) {
        const collection = qualify(name);
        const schema = resolved.schemas[collection.split('/')[0]!]!.collections[collection]!.schema;
        validateQuery(query, schema);
        return reader((tx) => tx.query(collection, query));
      },
    },
    async read(fn) {
      return reader(async (tx) =>
        fn(readContext(async (callback) => callback(tx), owner, call, config, resolved)),
      );
    },
  };
  return Object.freeze(context);
}
function matches(on: string[] | undefined, change: MutationChange): boolean {
  return (
    !on ||
    on.includes('*') ||
    on.includes(change.collection) ||
    on.includes(change.cause) ||
    (change.causes?.some((cause) => on.includes(cause)) ?? false)
  );
}
export function scopedChanges(
  changes: readonly MutationChange[],
  owner: string,
  resolved: Resolved,
): MutationChange[] {
  const allowed = new Set([owner, ...Object.keys(resolved.byId.get(owner)?.dependencies ?? {})]);
  return changes
    .filter(
      (change) => change.collection === 'issues' || allowed.has(change.collection.split('/')[0]!),
    )
    .map((change) => {
      const result = clone(change);
      if (result.collection === 'issues')
        for (const key of ['before', 'after'] as const) {
          const row = result[key];
          if (row)
            row.value = visible(asIssue(row), resolved, owner)
              .issue as unknown as StoredRecord['value'];
        }
      return result;
    });
}

export class UnitOfWork {
  private original = new Map<
    string,
    { collection: string; id: string; before?: StoredRecord; cause: string; causes: string[] }
  >();
  private pending = new Set<Promise<unknown>>();
  private mutationTail: Promise<void> = Promise.resolve();
  private errors: unknown[] = [];
  private accepting = true;
  constructor(
    readonly tx: WriteTransaction,
    readonly registry: StoreRegistry,
    readonly resolved: Resolved,
    readonly config: TrackerConfig,
    readonly call: CallContext,
  ) {}
  private track<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.accepting)
      return Promise.reject(new TrackerError('CommandContextClosed', 'Command context is closed'));
    const promise = this.mutationTail.then(fn);
    this.mutationTail = promise.then(
      () => {},
      () => {},
    );
    this.pending.add(promise);
    promise.then(
      () => this.pending.delete(promise),
      (error) => {
        this.errors.push(error);
        this.pending.delete(promise);
      },
    );
    return promise;
  }
  async finish(): Promise<void> {
    this.accepting = false;
    await Promise.allSettled([...this.pending]);
    if (this.errors.length) throw this.errors[0];
  }
  private checkFields(owner: string, fields: Record<string, JsonObject> | undefined): void {
    for (const id of Object.keys(fields ?? {}))
      if (!this.resolved.byId.get(id)?.fields || (owner !== 'issues' && id !== owner))
        fail('OwnershipError', 'Cannot write plugin namespace', { pluginId: id });
  }
  private async issue(id: string, expected?: number): Promise<StoredRecord> {
    const row = await this.tx.get('issues', id);
    if (!row) fail('IssueNotFound', 'Issue not found', { id });
    if (expected !== undefined && row.revision !== expected)
      fail('Conflict', 'Stale issue revision', { id });
    return row;
  }
  private qualify(owner: string, name: string): string {
    const qualified = name.includes('/') ? name : `${owner}/${name}`;
    if (
      !qualified.startsWith(`${owner}/`) ||
      !Object.hasOwn(this.resolved.schemas[owner]?.collections ?? {}, qualified)
    )
      fail('OwnershipError', 'Cannot write collection', { collection: qualified });
    return qualified;
  }
  private mergeFields(
    current: Record<string, JsonObject>,
    patch: Record<string, JsonObject>,
  ): Record<string, JsonObject> {
    const result = clone(current);
    for (const [id, fields] of Object.entries(patch))
      Object.defineProperty(result, id, {
        value: { ...(Object.hasOwn(result, id) ? result[id] : {}), ...clone(fields) },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return result;
  }
  private async stage(
    collection: string,
    value: StoredRecord['value'] | undefined,
    id: string,
    cause: string,
  ): Promise<StoredRecord | undefined> {
    checkAbort(this.call.signal);
    const before = await this.tx.get(collection, id),
      key = JSON.stringify([collection, id]);
    if (!this.original.has(key))
      this.original.set(key, {
        collection,
        id,
        ...(before ? { before } : {}),
        cause,
        causes: [cause],
      });
    else if (!this.original.get(key)!.causes.includes(cause))
      this.original.get(key)!.causes.push(cause);
    if (!value) {
      if (before) await this.tx.remove(collection, id);
      for (const plugin of this.resolved.plugins)
        for (const hook of plugin.hooks?.prepare ?? []) {
          const change = scopedChanges(
            [{ collection, id, cause, ...(before ? { before } : {}) }],
            plugin.id,
            this.resolved,
          )[0];
          if (!change || !matches(hook.on, change)) continue;
          const patch = await hook.handler(freeze(change), this.readonly(plugin.id));
          if (patch !== undefined) {
            assertJson(patch);
            if (Object.keys(patch).length)
              fail('ValidationError', 'Cannot patch a deleted record', { pluginId: plugin.id });
          }
        }
      return;
    }
    assertJson(value);
    let after = before
      ? await this.tx.replace(collection, value)
      : await this.tx.insert(collection, value);
    for (const plugin of this.resolved.plugins)
      for (const hook of plugin.hooks?.prepare ?? []) {
        const change: MutationChange = {
          collection,
          id,
          cause,
          ...(before ? { before } : {}),
          after,
        };
        const scoped = scopedChanges([change], plugin.id, this.resolved)[0];
        if (!scoped || !matches(hook.on, scoped)) continue;
        const patch = await hook.handler(freeze(scoped), this.readonly(plugin.id));
        if (patch === undefined) continue;
        assertJson(patch);
        if (collection === 'issues') {
          for (const field of Object.keys(patch))
            if (!['title', 'body', 'status', 'fields'].includes(field))
              fail('ValidationError', 'Prepare hook cannot patch this issue field', {
                pluginId: plugin.id,
                path: field,
              });
          const fields = patch.fields as Record<string, JsonObject> | undefined;
          this.checkFields(plugin.id, fields);
          const next = {
            ...after.value,
            ...patch,
            ...(fields
              ? {
                  fields: this.mergeFields(
                    after.value.fields as Record<string, JsonObject>,
                    fields,
                  ),
                }
              : {}),
          };
          after = await this.tx.replace(collection, next);
        } else {
          if (!collection.startsWith(`${plugin.id}/`) || Object.hasOwn(patch, 'id'))
            fail('OwnershipError', 'Prepare hook cannot patch another collection or ID', {
              pluginId: plugin.id,
            });
          after = await this.tx.replace(collection, { ...after.value, ...patch });
        }
      }
    return after;
  }
  readonly(owner: string): ReadContext {
    return readContext(async (fn) => fn(this.tx), owner, this.call, this.config, this.resolved);
  }
  context(owner: string): WriteContext {
    const reader = this.readonly(owner);
    const context: WriteContext = {
      ...baseContext(this.config, owner, this.call, this.resolved),
      issues: {
        ...reader.issues,
        create: (input) =>
          this.track(() => {
            validate(commandInputs.create, input);
            return this.create(input, owner).then((snapshot) =>
              visible(snapshot, this.resolved, owner),
            );
          }),
        update: (input) =>
          this.track(() => {
            validate(commandInputs.update, input);
            return this.update(input, owner).then((snapshot) =>
              visible(snapshot, this.resolved, owner),
            );
          }),
        transition: (input) =>
          this.track(() => {
            validate(commandInputs.transition, input);
            return this.transition(input).then((snapshot) =>
              visible(snapshot, this.resolved, owner),
            );
          }),
        link: (input) =>
          this.track(() => {
            validate(commandInputs.link, input);
            return this.link(input, true).then((snapshot) =>
              visible(snapshot, this.resolved, owner),
            );
          }),
        unlink: (input) =>
          this.track(() => {
            validate(commandInputs.link, input);
            return this.link(input, false).then((snapshot) =>
              visible(snapshot, this.resolved, owner),
            );
          }),
      },
      records: {
        ...reader.records,
        insert: (name, value) =>
          this.track(async () => {
            const collection = this.qualify(owner, name);
            if (await this.tx.get(collection, value.id)) fail('Conflict', 'Record already exists');
            return (await this.stage(collection, value, value.id, 'record.insert'))!;
          }),
        replace: (name, value, expected) =>
          this.track(async () => {
            const collection = this.qualify(owner, name),
              row = await this.tx.get(collection, value.id);
            if (!row) fail('RecordNotFound', 'Record not found');
            if (expected !== undefined && row.revision !== expected)
              fail('Conflict', 'Stale record revision');
            return (await this.stage(collection, value, value.id, 'record.update'))!;
          }),
        remove: (name, id, expected) =>
          this.track(async () => {
            const collection = this.qualify(owner, name),
              row = await this.tx.get(collection, id);
            if (!row) fail('RecordNotFound', 'Record not found');
            if (expected !== undefined && row.revision !== expected)
              fail('Conflict', 'Stale record revision');
            await this.stage(collection, undefined, id, 'record.remove');
          }),
      },
    };
    return Object.freeze(context);
  }
  private async create(input: CreateIssueInput, owner: string): Promise<IssueSnapshot> {
    assertJson(input);
    this.checkFields(owner, input.fields);
    const id = input.id ?? baseContext(this.config, owner, this.call, this.resolved).newId();
    if (await this.tx.get('issues', id)) fail('Conflict', 'Issue already exists', { id });
    const fields: Record<string, JsonObject> = {};
    for (const [pluginId, plugin] of Object.entries(this.registry.plugins))
      if (plugin.fields) {
        const provided = Object.hasOwn(input.fields ?? {}, pluginId);
        const initial = provided
          ? input.fields![pluginId]
          : Object.hasOwn(plugin.fields, 'default')
            ? undefined
            : {};
        const value = defaults(plugin.fields, initial);
        if (
          provided ||
          plugin.fieldsRequired ||
          Object.keys(value).length ||
          Object.hasOwn(plugin.fields, 'default')
        )
          Object.defineProperty(fields, pluginId, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
      }
    const issue = {
      id,
      title: input.title,
      body: input.body ?? '',
      author: input.author,
      status: input.status ?? this.resolved.workflow.initial,
      related: [],
      blockers: [...new Set(input.blockers ?? [])],
      subtasks: [...new Set(input.subtasks ?? [])],
      fields,
    };
    await this.stage('issues', issue, id, 'issue.create');
    for (const target of input.related ?? [])
      await this.link({ id, relation: 'related', target }, true);
    return asIssue((await this.tx.get('issues', id))!);
  }
  private async update(input: UpdateIssueInput, owner: string): Promise<IssueSnapshot> {
    assertJson(input);
    this.checkFields(owner, input.changes.fields);
    for (const key of Object.keys(input.changes))
      if (!['title', 'body', 'fields'].includes(key))
        fail('ValidationError', 'Use dedicated issue mutation for this field', { path: key });
    const row = await this.issue(input.id, input.expectedRevision);
    const value = {
      ...row.value,
      ...input.changes,
      ...(input.changes.fields
        ? {
            fields: this.mergeFields(
              row.value.fields as Record<string, JsonObject>,
              input.changes.fields,
            ),
          }
        : {}),
    };
    return asIssue((await this.stage('issues', value, input.id, 'issue.update'))!);
  }
  private async transition(input: TransitionInput): Promise<IssueSnapshot> {
    assertJson(input);
    const row = await this.issue(input.id, input.expectedRevision);
    if (row.value.status === input.status) return asIssue(row);
    return asIssue(
      (await this.stage(
        'issues',
        { ...row.value, status: input.status },
        input.id,
        'issue.transition',
      ))!,
    );
  }
  private async link(input: LinkInput, add: boolean): Promise<IssueSnapshot> {
    assertJson(input);
    if (!['related', 'blockers', 'subtasks'].includes(input.relation) || input.id === input.target)
      fail('ValidationError', 'Invalid issue relation');
    const row = await this.issue(input.id, input.expectedRevision);
    await this.issue(input.target);
    const edit = (values: string[], target: string) =>
      add ? [...new Set([...values, target])] : values.filter((v) => v !== target);
    await this.stage(
      'issues',
      { ...row.value, [input.relation]: edit(row.value[input.relation] as string[], input.target) },
      input.id,
      add ? 'issue.link' : 'issue.unlink',
    );
    if (input.relation === 'related') {
      const other = await this.issue(input.target);
      await this.stage(
        'issues',
        { ...other.value, related: edit(other.value.related as string[], input.id) },
        input.target,
        'related-mirror',
      );
    }
    return asIssue((await this.tx.get('issues', input.id))!);
  }
  async changes(): Promise<MutationChange[]> {
    const changes: MutationChange[] = [];
    for (const item of this.original.values()) {
      const after = await this.tx.get(item.collection, item.id);
      if (canonical(item.before?.value) !== canonical(after?.value))
        changes.push({ ...item, ...(after ? { after } : {}) });
    }
    return changes;
  }
  async validate(changes: MutationChange[]): Promise<void> {
    const all = await collectRecords(this.tx, 'issues');
    const issues = new Map(all.map((row) => [row.value.id, row.value as unknown as Issue]));
    for (const change of changes) {
      if (change.collection === 'issues' && change.after) {
        const issue = change.after.value as unknown as Issue;
        validate(issueSchema, issue);
        if (!this.resolved.workflow.states.includes(issue.status))
          fail('ValidationError', 'Unknown status', { id: issue.id });
        const before = change.before?.value as unknown as Issue | undefined;
        if (before && (before.id !== issue.id || before.author !== issue.author))
          fail('ValidationError', 'Issue identity and author are immutable');
        if (
          before &&
          before.status !== issue.status &&
          !this.resolved.workflow.transitions.some(
            ([from, to]) => from === before.status && to === issue.status,
          )
        )
          fail('TransitionNotAllowed', 'Status transition is not allowed', {
            id: issue.id,
            from: before.status,
            to: issue.status,
          });
        for (const [id, p] of Object.entries(this.registry.plugins))
          if (p.fields && (p.fieldsRequired || Object.hasOwn(issue.fields, id)))
            validate(p.fields, Object.hasOwn(issue.fields, id) ? issue.fields[id] : {}, id);
        for (const id of Object.keys(issue.fields))
          if (!Object.hasOwn(this.registry.plugins, id) || !this.registry.plugins[id]?.fields)
            fail('ValidationError', 'Unregistered issue namespace', { pluginId: id });
      } else if (change.after) {
        const owner = change.collection.split('/')[0]!;
        const def = this.registry.plugins[owner]?.collections[change.collection];
        if (!def) fail('ValidationError', 'Unregistered collection');
        validate(def.schema, change.after.value, owner);
      }
    }
    for (const issue of issues.values())
      for (const kind of ['related', 'blockers', 'subtasks'] as const)
        for (const target of issue[kind]) {
          if (target === issue.id) fail('ValidationError', 'Issue cannot refer to itself');
          const other = issues.get(target);
          if (!other) fail('IssueNotFound', 'Related issue not found', { id: target });
          if (kind === 'related' && !other.related.includes(issue.id))
            fail('ValidationError', 'Related relation must be symmetric');
        }
    for (const kind of ['blockers', 'subtasks'] as const) {
      const done = new Set<string>(),
        visiting = new Set<string>();
      const visit = (id: string) => {
        if (visiting.has(id))
          fail('RelationCycle', 'Issue relation creates a cycle', { relation: kind, id });
        if (done.has(id)) return;
        visiting.add(id);
        for (const next of issues.get(id)?.[kind] ?? []) visit(next);
        visiting.delete(id);
        done.add(id);
      };
      for (const id of issues.keys()) visit(id);
    }
    for (const plugin of this.resolved.plugins)
      for (const hook of plugin.hooks?.validate ?? []) {
        const scoped = scopedChanges(changes, plugin.id, this.resolved);
        if (scoped.some((change) => matches(hook.on, change)))
          await hook.handler(freeze(scoped), this.readonly(plugin.id));
      }
  }
}
