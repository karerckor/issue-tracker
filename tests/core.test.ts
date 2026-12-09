import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracker } from '../src/index.js';
import { definePlugin, defineCommand, defineComputed, schema } from '../src/plugin.js';
import { memoryStorage } from './helpers/memory.js';

test('opening a tracker rejects stored issues that violate the core schema', async () => {
  const storage = memoryStorage();
  const raw = await storage.open({ baseDirectory: process.cwd() });
  await raw.write((tx) =>
    tx.insert('issues', {
      id: 'broken',
      title: 42,
      body: '',
      status: 'todo',
      author: 'human',
      related: [],
      blockers: [],
      subtasks: [],
      fields: {},
    }),
  );
  await raw.close();
  await assert.rejects(createTracker({ storage, workflow }), { code: 'ValidationError' });
});

test('prepare hook can veto a collection deletion atomically', async () => {
  const plugin = definePlugin({
    id: 'notes',
    version: '1.0.0',
    dataVersion: 1,
    collections: {
      items: {
        schema: schema({
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        }),
      },
    },
    commands: {
      add: defineCommand({
        mode: 'write',
        input: schema<{}>({ type: 'object' }),
        output: schema<null>({ type: 'null' }),
        async handler(_, ctx) {
          await ctx.records.insert('items', { id: 'one' });
          return null;
        },
      }),
      remove: defineCommand({
        mode: 'write',
        input: schema<{}>({ type: 'object' }),
        output: schema<null>({ type: 'null' }),
        async handler(_, ctx) {
          await ctx.records.remove('items', 'one');
          return null;
        },
      }),
      exists: defineCommand({
        mode: 'read',
        input: schema<{}>({ type: 'object' }),
        output: schema<boolean>({ type: 'boolean' }),
        async handler(_, ctx) {
          return !!(await ctx.records.get('items', 'one'));
        },
      }),
    },
    hooks: {
      prepare: [
        {
          on: ['record.remove'],
          handler() {
            throw new Error('retained');
          },
        },
      ],
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [plugin] });
  await t.execute('notes.add', {});
  await assert.rejects(t.execute('notes.remove', {}), /retained/);
  assert.equal((await t.execute('notes.exists', {})).data, true);
  await t.close();
});
const workflow = {
  initial: 'todo',
  states: ['todo', 'doing', 'done'],
  transitions: [
    ['todo', 'doing'],
    ['doing', 'done'],
    ['done', 'todo'],
  ] as [string, string][],
};
const make = () => createTracker({ storage: memoryStorage(), workflow });
const input = (title = 'test') => ({ title, body: '', author: 'human' });

test('create/update and revisions through public commands including prototype-like IDs', async () => {
  const t = await make();
  for (const id of ['one', '__proto__', 'constructor'])
    await t.execute('issues.create', { ...input(), id });
  const first = await t.getIssue('one');
  assert.equal(first.revision, 1);
  await t.execute('issues.update', { id: 'one', expectedRevision: 1, changes: { title: 'new' } });
  await assert.rejects(
    t.execute('issues.update', { id: 'one', expectedRevision: 1, changes: { body: 'stale' } }),
    { code: 'Conflict' },
  );
  assert.equal((await t.getIssue('one')).issue.body, '');
  await t.execute('issues.update', { id: 'one', changes: { title: 'new' } });
  assert.equal((await t.getIssue('one')).revision, 2);
  assert.equal((await t.listIssues()).items.length, 3);
  await t.close();
  await assert.rejects(t.getIssue('one'), { code: 'TrackerClosed' });
});

test('related symmetry, blocker/subtask cycles and status graph are authoritative', async () => {
  const t = await make();
  for (const id of ['a', 'b', 'c']) await t.execute('issues.create', { ...input(), id });
  await t.execute('issues.link', { id: 'a', relation: 'related', target: 'b' });
  assert.deepEqual((await t.getIssue('b')).issue.related, ['a']);
  await t.execute('issues.link', { id: 'a', relation: 'blockers', target: 'b' });
  await assert.rejects(t.execute('issues.link', { id: 'b', relation: 'blockers', target: 'a' }), {
    code: 'RelationCycle',
  });
  await assert.rejects(t.execute('issues.link', { id: 'a', relation: 'subtasks', target: 'a' }), {
    code: 'ValidationError',
  });
  await assert.rejects(t.execute('issues.transition', { id: 'a', status: 'done' }), {
    code: 'TransitionNotAllowed',
  });
  await t.execute('issues.transition', { id: 'a', status: 'doing' });
  await t.execute('issues.transition', { id: 'a', status: 'done' });
  await t.execute('issues.transition', { id: 'a', status: 'todo' });
  await t.close();
});

test('plugin collection and issue writes rollback together, output checked before commit', async () => {
  const p = definePlugin({
    id: 'extra',
    version: '1.0.0',
    dataVersion: 1,
    collections: {
      notes: {
        schema: schema({
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        }),
      },
    },
    commands: {
      bad: defineCommand({
        mode: 'write',
        input: schema<{}>({ type: 'object' }),
        output: schema<string>({ type: 'string' }),
        async handler(_, ctx) {
          await ctx.issues.create({ ...input(), id: 'rollback' });
          await ctx.records.insert('notes', { id: 'n' });
          return 123 as unknown as string;
        },
      }),
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [p] });
  await assert.rejects(t.execute('extra.bad', {}), { code: 'ValidationError' });
  await assert.rejects(t.getIssue('rollback'), { code: 'IssueNotFound' });
  await t.close();
});

test('prepare/final validation and mirror hooks cannot bypass graph rules', async () => {
  let finalChanges = 0;
  const p = definePlugin({
    id: 'rules',
    version: '1.0.0',
    dataVersion: 1,
    hooks: {
      prepare: [
        {
          on: ['issues'],
          handler(c) {
            if (c.cause === 'related-mirror') throw new Error('reject mirror');
          },
        },
      ],
      validate: [
        {
          handler(changes) {
            finalChanges = changes.length;
          },
        },
      ],
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [p] });
  for (const id of ['a', 'b']) await t.execute('issues.create', { ...input(), id });
  await assert.rejects(
    t.execute('issues.link', { id: 'a', relation: 'related', target: 'b' }),
    /reject mirror/,
  );
  assert.deepEqual((await t.getIssue('a')).issue.related, []);
  assert.equal(finalChanges, 1);
  await t.close();
});

test('light reads do not compute and selected fields are readonly and validated', async () => {
  let first = 0,
    second = 0;
  const p = definePlugin({
    id: 'view',
    version: '1.0.0',
    dataVersion: 1,
    computed: {
      first: defineComputed({
        schema: schema<number>({ type: 'number' }),
        resolve() {
          first++;
          return 1;
        },
      }),
      second: defineComputed({
        schema: schema<number>({ type: 'number' }),
        resolve() {
          second++;
          return 2;
        },
      }),
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [p] });
  await t.execute('issues.create', { ...input(), id: 'a' });
  await t.getIssue('a');
  await t.listIssues();
  assert.equal(first + second, 0);
  const got = await t.getIssue('a', { computed: ['view.first', 'view.first'] });
  assert.deepEqual(got.computed, { 'view.first': 1 });
  assert.equal(first, 1);
  assert.equal(second, 0);
  await assert.rejects(
    t.listIssues({ where: [{ field: 'computed.view.first', op: 'eq', value: 1 }] }),
    { code: 'ValidationError' },
  );
  await t.close();
});

test('afterCommit failure is a warning on a committed write', async () => {
  const p = definePlugin({
    id: 'notify',
    version: '1.0.0',
    dataVersion: 1,
    hooks: {
      afterCommit: [
        {
          handler() {
            throw new Error('offline');
          },
        },
      ],
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [p] });
  const result = await t.execute('issues.create', { ...input(), id: 'a' });
  assert.equal(result.warnings[0]?.pluginId, 'notify');
  assert.equal((await t.getIssue('a')).revision, 1);
  await t.close();
});

test('action cannot use a core child command to write another plugin namespace', async () => {
  const secret = definePlugin({
    id: 'secret',
    version: '1.0.0',
    dataVersion: 1,
    fields: schema<{ value: string }>({
      type: 'object',
      properties: { value: { type: 'string' } },
      default: { value: 'original' },
    }),
  });
  const action = definePlugin({
    id: 'runner',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      overwrite: defineCommand({
        mode: 'action',
        input: schema<{}>({ type: 'object' }),
        output: schema<null>({ type: 'null' }),
        async handler(_, ctx) {
          await ctx.execute('issues.update', {
            id: 'a',
            changes: { fields: { secret: { value: 'overwritten' } } },
          });
          return null;
        },
      }),
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [secret, action] });
  await t.execute('issues.create', { ...input(), id: 'a' });
  await assert.rejects(t.execute('runner.overwrite', {}), { code: 'ActionFailed' });
  assert.equal((await t.getIssue('a')).issue.fields.secret?.value, 'original');
  await t.close();
});

test('computed snapshot exposes only own and dependency namespaces', async () => {
  const secret = definePlugin({
    id: 'secret',
    version: '1.0.0',
    dataVersion: 1,
    fields: schema<{ value: string }>({
      type: 'object',
      properties: { value: { type: 'string' } },
      default: { value: 'original' },
    }),
  });
  const viewer = definePlugin({
    id: 'viewer',
    version: '1.0.0',
    dataVersion: 1,
    computed: {
      keys: defineComputed({
        schema: schema<string[]>({ type: 'array', items: { type: 'string' } }),
        resolve(snapshot) {
          return Object.keys(snapshot.issue.fields);
        },
      }),
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [secret, viewer] });
  await t.execute('issues.create', { ...input(), id: 'a' });
  assert.deepEqual(
    (await t.getIssue('a', { computed: ['viewer.keys'] })).computed?.['viewer.keys'],
    [],
  );
  await t.close();
});
test('hooks receive scoped issue fields in every phase', async () => {
  const seen: string[][] = [];
  const secret = definePlugin({
    id: 'secret',
    version: '1.0.0',
    dataVersion: 1,
    fields: schema({ type: 'object', default: { value: 'private' } }),
  });
  const observer = definePlugin({
    id: 'observer',
    version: '1.0.0',
    dataVersion: 1,
    hooks: {
      prepare: [
        {
          handler(change) {
            seen.push(Object.keys((change.after?.value.fields as object) ?? {}));
          },
        },
      ],
      validate: [
        {
          handler(changes) {
            seen.push(Object.keys((changes[0]?.after?.value.fields as object) ?? {}));
          },
        },
      ],
      afterCommit: [
        {
          handler(notification) {
            seen.push(Object.keys((notification.changes[0]?.after?.value.fields as object) ?? {}));
          },
        },
      ],
    },
  });
  const t = await createTracker({
    storage: memoryStorage(),
    workflow,
    plugins: [secret, observer],
  });
  await t.execute('issues.create', { ...input(), id: 'a' });
  assert.deepEqual(seen, [[], [], []]);
  await t.close();
});
test('issue mutation results do not expose undeclared plugin fields', async () => {
  const secret = definePlugin({
    id: 'secret',
    version: '1.0.0',
    dataVersion: 1,
    fields: schema({ type: 'object', default: { value: 'private' } }),
  });
  const updater = definePlugin({
    id: 'updater',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      keys: defineCommand({
        mode: 'write',
        input: schema<{}>({ type: 'object' }),
        output: schema<string[]>({ type: 'array', items: { type: 'string' } }),
        async handler(_, ctx) {
          const result = await ctx.issues.update({ id: 'a', changes: { title: 'new' } });
          return Object.keys(result.issue.fields);
        },
      }),
    },
  });
  const t = await createTracker({ storage: memoryStorage(), workflow, plugins: [secret, updater] });
  await t.execute('issues.create', { ...input(), id: 'a' });
  assert.deepEqual((await t.execute('updater.keys', {})).data, []);
  await t.close();
});
