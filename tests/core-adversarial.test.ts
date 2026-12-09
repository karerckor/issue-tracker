import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  createTracker,
  defineCommand,
  defineComputed,
  definePlugin,
  migrate,
  reconfigureWorkflow,
  schema,
  TrackerError,
} from '../src/index.js';
import type { ActionContext, JsonObject, StoragePlugin, Workflow } from '../src/index.js';
import { memoryStorage } from './helpers/memory.js';

const workflow: Workflow = {
  initial: 'todo',
  states: ['todo', 'doing', 'done'],
  transitions: [
    ['todo', 'doing'],
    ['doing', 'done'],
  ],
};
const issue = (id: string) => ({ id, title: id, author: 'human' });
const empty = schema<Record<string, never>>({ type: 'object', additionalProperties: false });
const text = schema<string>({ type: 'string' });
const values = schema<{ value: string }>({
  type: 'object',
  properties: { value: { type: 'string' } },
  required: ['value'],
  additionalProperties: false,
});
const row = schema<{ id: string; value: string }>({
  type: 'object',
  properties: { id: { type: 'string' }, value: { type: 'string' } },
  required: ['id', 'value'],
  additionalProperties: false,
});

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

test('prepare patches cannot skip a workflow transition or mutate relations', async (t) => {
  const rules = definePlugin({
    id: 'rules',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      skip: defineCommand({
        mode: 'write',
        input: text,
        output: text,
        async handler(id, ctx) {
          await ctx.issues.transition({ id, status: 'done' });
          return id;
        },
      }),
    },
    hooks: {
      prepare: [
        {
          on: ['issue.update'],
          handler(change): JsonObject | void {
            if (change.after?.value.title === 'skip') return { status: 'done' };
            if (change.after?.value.title === 'link') return { related: ['b'] };
          },
        },
      ],
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [rules] });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue('a'));
  await tracker.execute('issues.create', issue('b'));
  const before = await tracker.listIssues();

  await assert.rejects(tracker.execute('issues.update', { id: 'a', changes: { title: 'skip' } }), {
    code: 'TransitionNotAllowed',
  });
  await assert.rejects(tracker.execute('rules.skip', 'a'), { code: 'TransitionNotAllowed' });
  await assert.rejects(tracker.execute('issues.update', { id: 'a', changes: { title: 'link' } }), {
    code: 'ValidationError',
  });
  assert.deepEqual(await tracker.listIssues(), before);
});

test('one final validator sees prepared mirror changes and collection writes before rolling them back', async (t) => {
  let notifications = 0;
  let validations = 0;
  const audit = definePlugin({
    id: 'audit',
    version: '1.0.0',
    dataVersion: 1,
    collections: { entries: { schema: row } },
    commands: {
      seed: defineCommand({
        mode: 'write',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.records.insert('entries', { id: 'existing', value: 'original' });
          return 'ok';
        },
      }),
      reject: defineCommand({
        mode: 'write',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.issues.link({ id: 'a', relation: 'related', target: 'b' });
          await ctx.records.replace('entries', { id: 'existing', value: 'changed' });
          await ctx.records.insert('entries', { id: 'new', value: 'new' });
          return 'ok';
        },
      }),
      entries: defineCommand({
        mode: 'read',
        input: empty,
        output: schema({ type: 'array' }),
        async handler(_, ctx) {
          return (await ctx.records.query('entries')).items;
        },
      }),
    },
    hooks: {
      prepare: [
        {
          on: ['related-mirror'],
          handler() {
            return { title: 'prepared mirror' };
          },
        },
      ],
      validate: [
        {
          on: ['issue.link', 'related-mirror', 'record.update'],
          async handler(changes, ctx) {
            validations++;
            assert.deepEqual(changes.map((change) => [change.collection, change.id]).sort(), [
              ['audit/entries', 'existing'],
              ['audit/entries', 'new'],
              ['issues', 'a'],
              ['issues', 'b'],
            ]);
            assert.equal(Object.isFrozen(changes), true);
            const mirror = changes.find((change) => change.cause === 'related-mirror');
            assert.equal(mirror?.before?.value.title, 'b');
            assert.equal(mirror?.after?.value.title, 'prepared mirror');
            assert.deepEqual((await ctx.issues.get('a')).issue.related, ['b']);
            assert.deepEqual((await ctx.issues.get('b')).issue.related, ['a']);
            assert.equal((await ctx.issues.get('b')).issue.title, 'prepared mirror');
            assert.equal((await ctx.records.get('entries', 'existing'))?.value.value, 'changed');
            assert.equal((await ctx.records.get('entries', 'new'))?.value.value, 'new');
            throw new TrackerError('AuditRejected', 'Reject the complete changeset');
          },
        },
      ],
      afterCommit: [
        {
          handler() {
            notifications++;
          },
        },
      ],
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [audit] });
  t.after(() => tracker.close());
  for (const id of ['a', 'b']) await tracker.execute('issues.create', issue(id));
  await tracker.execute('audit.seed', {});
  const beforeIssues = await tracker.listIssues();
  const beforeEntries = (await tracker.execute('audit.entries', {})).data;
  const beforeNotifications = notifications;

  await assert.rejects(tracker.execute('audit.reject', {}), { code: 'AuditRejected' });
  assert.equal(validations, 1);
  assert.equal(notifications, beforeNotifications);
  assert.deepEqual(await tracker.listIssues(), beforeIssues);
  assert.deepEqual((await tracker.execute('audit.entries', {})).data, beforeEntries);
});

test('plugin dependencies grant collection reads without granting foreign collection or namespace writes', async (t) => {
  const owner = definePlugin({
    id: 'owner',
    version: '1.1.0',
    dataVersion: 1,
    fields: values,
    collections: { rows: { schema: row } },
    commands: {
      seed: defineCommand({
        mode: 'write',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.records.insert('rows', { id: 'r', value: 'owned' });
          return 'ok';
        },
      }),
    },
  });
  const sharedProbe = defineCommand({
    mode: 'read',
    input: empty,
    output: text,
    async handler(_, ctx) {
      const field = (await ctx.issues.get('a')).issue.fields.owner;
      const record = await ctx.records.get('owner/rows', 'r');
      return String(field?.value) + ':' + String(record?.value.value);
    },
  });
  const privateFields = defineCommand({
    mode: 'read',
    input: empty,
    output: schema({ type: 'object' }),
    async handler(_, ctx) {
      return (await ctx.issues.get('a')).issue.fields;
    },
  });
  const stranger = definePlugin({
    id: 'stranger',
    version: '1.0.0',
    dataVersion: 1,
    commands: { probe: sharedProbe, fields: privateFields },
  });
  const consumer = definePlugin({
    id: 'consumer',
    version: '1.0.0',
    dataVersion: 1,
    dependencies: { owner: '^1.0.0' },
    commands: {
      probe: sharedProbe,
      replace: defineCommand({
        mode: 'write',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.records.replace('owner/rows', { id: 'r', value: 'foreign' });
          return 'ok';
        },
      }),
      update: defineCommand({
        mode: 'write',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.issues.update({
            id: 'a',
            changes: { fields: { owner: { value: 'foreign' } } },
          });
          return 'ok';
        },
      }),
    },
  });
  const tracker = await createTracker({
    storage: memoryStorage(),
    workflow,
    plugins: [consumer, stranger, owner],
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', {
    ...issue('a'),
    fields: { owner: { value: 'private' } },
  });
  await tracker.execute('owner.seed', {});

  assert.equal((await tracker.execute('consumer.probe', {})).data, 'private:owned');
  assert.deepEqual((await tracker.execute('stranger.fields', {})).data, {});
  await assert.rejects(tracker.execute('stranger.probe', {}), { code: 'OwnershipError' });
  await assert.rejects(tracker.execute('consumer.replace', {}), { code: 'OwnershipError' });
  await assert.rejects(tracker.execute('consumer.update', {}), { code: 'OwnershipError' });
  assert.equal((await tracker.execute('consumer.probe', {})).data, 'private:owned');
  assert.equal((await tracker.getIssue('a')).revision, 1);
});

test('computed snapshots are deeply immutable and scoped to the resolver owner and dependencies', async (t) => {
  const shared = definePlugin({ id: 'shared', version: '1.0.0', dataVersion: 1, fields: values });
  const hidden = definePlugin({ id: 'hidden', version: '1.0.0', dataVersion: 1, fields: values });
  const view = definePlugin({
    id: 'view',
    version: '1.0.0',
    dataVersion: 1,
    fields: values,
    dependencies: { shared: '^1.0.0' },
    computed: {
      inspect: defineComputed({
        schema: text,
        async resolve(snapshot, ctx) {
          assert.deepEqual(snapshot.issue.fields, {
            shared: { value: 'dependency' },
            view: { value: 'own' },
          });
          assert.deepEqual(
            snapshot.issue.fields,
            (await ctx.issues.get(snapshot.issue.id)).issue.fields,
          );
          assert.throws(() => {
            snapshot.issue.fields.view!.value = 'bad';
          }, TypeError);
          assert.throws(() => {
            snapshot.issue.related.push('bad');
          }, TypeError);
          assert.equal('update' in ctx.issues, false);
          assert.equal('insert' in ctx.records, false);
          assert.equal('execute' in ctx, false);
          return snapshot.issue.fields.view!.value as string;
        },
      }),
    },
  });
  const tracker = await createTracker({
    storage: memoryStorage(),
    workflow,
    plugins: [shared, hidden, view],
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', {
    ...issue('a'),
    fields: {
      shared: { value: 'dependency' },
      hidden: { value: 'unrelated' },
      view: { value: 'own' },
    },
  });

  const result = await tracker.getIssue('a', { computed: ['view.inspect'] });
  assert.deepEqual(result.computed, { 'view.inspect': 'own' });
  assert.equal(result.issue.fields.hidden?.value, 'unrelated');
  assert.equal(result.revision, 1);
});

test('unknown computed names fail before any resolver and malformed output fails the entire read', async (t) => {
  let resolved = 0;
  const view = definePlugin({
    id: 'view',
    version: '1.0.0',
    dataVersion: 1,
    computed: {
      first: defineComputed({
        schema: text,
        resolve() {
          resolved++;
          return 'valid';
        },
      }),
      invalid: defineComputed({
        schema: text,
        resolve() {
          return 7 as unknown as string;
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [view] });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue('a'));

  const unknown = 'view.unknown' as 'view.first';
  await assert.rejects(tracker.getIssue('a', { computed: ['view.first', unknown] }), {
    code: 'UnknownComputedField',
  });
  assert.equal(resolved, 0);
  await assert.rejects(tracker.getIssue('a', { computed: ['view.first', 'view.invalid'] }), {
    code: 'ComputedFieldError',
    details: { id: 'a', field: 'view.invalid' },
  });
  assert.equal(resolved, 1);
  const snapshot = await tracker.getIssue('a');
  assert.equal(snapshot.revision, 1);
  assert.equal('computed' in snapshot, false);
});

test(
  'cancelling an active computed resolver reports its field and issue without invoking later resolvers',
  {
    timeout: 5000,
  },
  async (t) => {
    const entered = signal();
    const finish = signal();
    const controller = new AbortController();
    let laterCalls = 0;
    const view = definePlugin({
      id: 'view',
      version: '1.0.0',
      dataVersion: 1,
      computed: {
        waiting: defineComputed({
          schema: text,
          async resolve(_, ctx) {
            assert.equal(ctx.call.signal, controller.signal);
            entered.release();
            await finish.ready;
            return 'waited';
          },
        }),
        later: defineComputed({
          schema: text,
          resolve() {
            laterCalls++;
            return 'later';
          },
        }),
      },
    });
    const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [view] });
    t.after(() => tracker.close());
    await tracker.execute('issues.create', issue('a'));

    const outcome = assert.rejects(
      tracker.getIssue('a', {
        computed: ['view.waiting', 'view.later'],
        context: { signal: controller.signal },
      }),
      { code: 'Aborted', details: { id: 'a', field: 'view.waiting' } },
    );
    try {
      await Promise.race([
        entered.ready,
        outcome.then(() => assert.fail('resolver never started')),
      ]);
      controller.abort();
    } finally {
      finish.release();
    }
    await outcome;
    assert.equal(laterCalls, 0);
    assert.equal((await tracker.getIssue('a')).revision, 1);
  },
);

test(
  'action external steps release the write lock and failures report surviving child receipts',
  {
    timeout: 5000,
  },
  async (t) => {
    const outside = signal();
    const failAction = signal();
    const sync = definePlugin({
      id: 'sync',
      version: '1.0.0',
      dataVersion: 1,
      commands: {
        run: defineCommand({
          mode: 'action',
          input: empty,
          output: text,
          async handler(_, ctx) {
            await ctx.execute('issues.create', issue('first'));
            outside.release();
            await failAction.ready;
            throw new Error('Fake provider failure');
          },
        }),
      },
    });
    const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [sync] });
    t.after(() => tracker.close());
    const outcome = assert.rejects(tracker.execute('sync.run', {}), {
      code: 'ActionFailed',
      details: {
        causeCode: 'ActionError',
        receipts: [{ changedIssues: [{ id: 'first', revision: 1 }] }],
      },
    });

    try {
      await Promise.race([
        outside.ready,
        outcome.then(() => assert.fail('action never reached its external step')),
      ]);
      await tracker.execute('issues.create', issue('independent'));
    } finally {
      failAction.release();
    }
    await outcome;
    assert.equal((await tracker.getIssue('first')).revision, 1);
    assert.equal((await tracker.getIssue('independent')).revision, 1);
  },
);

test(
  'failed actions drain a started child through afterCommit and reject concurrent or late children',
  {
    timeout: 5000,
  },
  async (t) => {
    const hookEntered = signal();
    const finishHook = signal();
    let hookFinished = false;
    let actionSettled = false;
    let saved: ActionContext | undefined;
    let concurrent: Promise<unknown> | undefined;
    const sync = definePlugin({
      id: 'sync',
      version: '1.0.0',
      dataVersion: 1,
      commands: {
        run: defineCommand({
          mode: 'action',
          input: empty,
          output: text,
          handler(_, ctx) {
            saved = ctx;
            void ctx.execute('issues.create', issue('first'));
            concurrent = ctx.execute('issues.create', issue('concurrent'));
            void concurrent.catch(() => {});
            throw new TrackerError('ProviderFailed', 'Fake provider failure');
          },
        }),
      },
      hooks: {
        afterCommit: [
          {
            async handler(notification) {
              if (!notification.changedIssues.some((change) => change.id === 'first')) return;
              hookEntered.release();
              await finishHook.ready;
              hookFinished = true;
            },
          },
        ],
      },
    });
    const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [sync] });
    t.after(() => tracker.close());

    const action = tracker.execute('sync.run', {});
    const outcome = assert.rejects(
      action.finally(() => {
        actionSettled = true;
      }),
      {
        code: 'ActionFailed',
        details: {
          causeCode: 'ProviderFailed',
          receipts: [{ changedIssues: [{ id: 'first', revision: 1 }] }],
        },
      },
    );

    try {
      await Promise.race([
        hookEntered.ready,
        outcome.then(() => assert.fail('action finished before afterCommit')),
      ]);
      await setImmediate();
      await assert.rejects(concurrent!, { code: 'ConcurrentActionCall' });
      assert.equal(actionSettled, false);
      await assert.rejects(saved!.execute('issues.create', issue('late')), {
        code: 'ActionContextClosed',
      });
    } finally {
      finishHook.release();
    }
    await outcome;
    assert.equal(hookFinished, true);
    assert.deepEqual(
      (await tracker.listIssues()).items.map((item) => item.issue.id),
      ['first'],
    );
  },
);

test('an action revokes its context before microtasks scheduled by a synchronous handler run', async (t) => {
  let late: Promise<unknown> | undefined;
  const attempted = signal();
  const sync = definePlugin({
    id: 'sync',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      run: defineCommand({
        mode: 'action',
        input: empty,
        output: text,
        handler(_, ctx) {
          queueMicrotask(() => {
            late = ctx.execute('issues.create', issue('late'));
            void late.catch(() => {});
            attempted.release();
          });
          return 'done';
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [sync] });
  t.after(() => tracker.close());

  const result = await tracker.execute('sync.run', {});
  await attempted.ready;
  await assert.rejects(late!, { code: 'ActionContextClosed' });
  assert.deepEqual(result.changedIssues, []);
  assert.deepEqual((await tracker.listIssues()).items, []);
});

test('an action cannot use a core command to write a dependency namespace', async (t) => {
  const owner = definePlugin({ id: 'owner', version: '1.0.0', dataVersion: 1, fields: values });
  const sync = definePlugin({
    id: 'sync',
    version: '1.0.0',
    dataVersion: 1,
    fields: values,
    dependencies: { owner: '^1.0.0' },
    commands: {
      run: defineCommand({
        mode: 'action',
        input: text,
        output: text,
        async handler(namespace, ctx) {
          await ctx.execute('issues.update', {
            id: 'a',
            changes: { fields: { [namespace]: { value: 'updated' } } },
          });
          return namespace;
        },
      }),
    },
  });
  const tracker = await createTracker({
    storage: memoryStorage(),
    workflow,
    plugins: [owner, sync],
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', { ...issue('a'), fields: { owner: { value: 'owned' } } });

  await assert.rejects(tracker.execute('sync.run', 'owner'), {
    code: 'ActionFailed',
    details: { causeCode: 'OwnershipError', receipts: [] },
  });
  await tracker.execute('sync.run', 'sync');
  assert.deepEqual((await tracker.getIssue('a')).issue.fields, {
    owner: { value: 'owned' },
    sync: { value: 'updated' },
  });
});

test(
  'close drains an accepted action and its child commands while rejecting new public calls',
  {
    timeout: 5000,
  },
  async (t) => {
    const entered = signal();
    const allowChild = signal();
    let closed = false;
    const sync = definePlugin({
      id: 'sync',
      version: '1.0.0',
      dataVersion: 1,
      commands: {
        run: defineCommand({
          mode: 'action',
          input: empty,
          output: text,
          async handler(_, ctx) {
            entered.release();
            await allowChild.ready;
            await ctx.execute('issues.create', issue('accepted'));
            return 'done';
          },
        }),
      },
    });
    const storage = memoryStorage();
    const tracker = await createTracker({ storage, workflow, plugins: [sync] });
    t.after(() => tracker.close());
    const action = tracker.execute('sync.run', {});
    await entered.ready;
    const close = tracker.close();
    const closedMarker = close.then(() => {
      closed = true;
    });

    try {
      assert.equal(tracker.close(), close);
      await assert.rejects(tracker.execute('issues.create', issue('rejected')), {
        code: 'TrackerClosed',
      });
      await assert.rejects(tracker.getIssue('accepted'), { code: 'TrackerClosed' });
      await assert.rejects(tracker.listIssues(), { code: 'TrackerClosed' });
      assert.equal(closed, false);
    } finally {
      allowChild.release();
    }
    assert.deepEqual(await action, {
      data: 'done',
      changedIssues: [{ id: 'accepted', revision: 1 }],
      warnings: [],
    });
    await closedMarker;
    assert.throws(() => tracker.describe(), { code: 'TrackerClosed' });

    const reopened = await createTracker({ storage, workflow, plugins: [sync] });
    t.after(() => reopened.close());
    assert.deepEqual(
      (await reopened.listIssues()).items.map((item) => item.issue.id),
      ['accepted'],
    );
  },
);

test('overlapping mutation calls preserve disjoint updates to the same issue', async (t) => {
  const edit = definePlugin({
    id: 'edit',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      both: defineCommand({
        mode: 'write',
        input: text,
        output: text,
        async handler(id, ctx) {
          await Promise.all([
            ctx.issues.update({ id, changes: { title: 'Edited title' } }),
            ctx.issues.update({ id, changes: { body: 'Edited body' } }),
          ]);
          return id;
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [edit] });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue('a'));

  await tracker.execute('edit.both', 'a');
  const snapshot = await tracker.getIssue('a');
  assert.equal(snapshot.issue.title, 'Edited title');
  assert.equal(snapshot.issue.body, 'Edited body');
});

test('a transition validator runs when another mutation touched the same issue first', async (t) => {
  const rules = definePlugin({
    id: 'rules',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      advance: defineCommand({
        mode: 'write',
        input: text,
        output: text,
        async handler(id, ctx) {
          await ctx.issues.update({ id, changes: { title: 'Changed before transition' } });
          await ctx.issues.transition({ id, status: 'doing' });
          return id;
        },
      }),
    },
    hooks: {
      validate: [
        {
          on: ['issue.transition'],
          handler(changes) {
            assert.equal(changes.length, 1);
            assert.equal(changes[0]?.before?.value.status, 'todo');
            assert.equal(changes[0]?.after?.value.status, 'doing');
            assert.equal(changes[0]?.after?.value.title, 'Changed before transition');
            throw new TrackerError(
              'TransitionRejected',
              'Reject transition in the final changeset',
            );
          },
        },
      ],
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [rules] });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue('a'));
  const before = await tracker.getIssue('a');

  await assert.rejects(tracker.execute('rules.advance', 'a'), { code: 'TransitionRejected' });
  assert.deepEqual(await tracker.getIssue('a'), before);
});

test('a plugin without an issue schema cannot have fields written on create or update', async (t) => {
  const commands = definePlugin({
    id: 'commands',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      ping: defineCommand({ mode: 'read', input: empty, output: text, handler: () => 'pong' }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [commands] });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue('existing'));
  const fields = { commands: { unexpected: 'invalid' } };

  await Promise.all([
    assert.rejects(tracker.execute('issues.create', { ...issue('rejected'), fields }), {
      code: 'OwnershipError',
    }),
    assert.rejects(
      tracker.execute('issues.update', {
        id: 'existing',
        changes: { fields },
      }),
      { code: 'OwnershipError' },
    ),
  ]);
  assert.deepEqual((await tracker.getIssue('existing')).issue.fields, {});
  await assert.rejects(tracker.getIssue('rejected'), { code: 'IssueNotFound' });
});

test('malformed afterCommit hook lists are rejected at tracker creation', async () => {
  const invalid = definePlugin({
    id: 'invalid',
    version: '1.0.0',
    dataVersion: 1,
    hooks: { afterCommit: {} as [] },
  });
  await assert.rejects(
    async () => {
      const tracker = await createTracker({
        storage: memoryStorage(),
        workflow,
        plugins: [invalid],
      });
      await tracker.close();
    },
    { code: 'InvalidConfig' },
  );
});

test('a stale action rejects before its handler starts after workflow reconfiguration', async (t) => {
  let externalCalls = 0;
  const sync = definePlugin({
    id: 'sync',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      run: defineCommand({
        mode: 'action',
        input: empty,
        output: text,
        handler() {
          externalCalls++;
          return 'called external provider';
        },
      }),
    },
  });
  const config = { storage: memoryStorage(), workflow, plugins: [sync] };
  const stale = await createTracker(config);
  t.after(() => stale.close());
  const changed: Workflow = {
    ...workflow,
    transitions: [...workflow.transitions, ['done', 'todo']],
  };
  await reconfigureWorkflow({ ...config, workflow: changed });

  await assert.rejects(stale.execute('sync.run', {}), { code: 'SchemaChanged' });
  assert.equal(externalCalls, 0);
});

test('inherited properties cannot satisfy command input requirements', async (t) => {
  let handlerCalls = 0;
  const inputs = definePlugin({
    id: 'inputs',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      inspect: defineCommand({
        mode: 'read',
        input: schema({ type: 'object', required: ['constructor'] }),
        output: text,
        handler() {
          handlerCalls++;
          return 'valid';
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [inputs] });
  t.after(() => tracker.close());

  await assert.rejects(tracker.execute('inputs.inspect', {}), { code: 'ValidationError' });
  assert.equal(handlerCalls, 0);
  assert.equal(
    (await tracker.execute('inputs.inspect', { constructor: 'declared' })).data,
    'valid',
  );
});

test('migration can upgrade a schema while preserving its logical identifier', async (t) => {
  const shape = (minLength: number) =>
    schema<{ value: string }>({
      $id: 'https://example.test/issue-tracker/schema-regression-fields',
      type: 'object',
      properties: { value: { type: 'string', minLength } },
      required: ['value'],
      additionalProperties: false,
    });
  const first = definePlugin({
    id: 'versioned',
    version: '1.0.0',
    dataVersion: 1,
    fields: shape(1),
  });
  const config = { storage: memoryStorage(), workflow };
  const old = await createTracker({ ...config, plugins: [first] });
  t.after(() => old.close());
  await old.execute('issues.create', { ...issue('a'), fields: { versioned: { value: 'a' } } });

  let migrationCalls = 0;
  const second = definePlugin({
    ...first,
    version: '2.0.0',
    dataVersion: 2,
    fields: shape(3),
    migrations: [
      {
        from: 1,
        to: 2,
        async migrate(ctx) {
          migrationCalls++;
          await ctx.issues.setFields('a', { value: 'upgraded' });
        },
      },
    ],
  });
  const upgraded = { ...config, plugins: [second] };
  assert.equal((await migrate(upgraded)).steps, 1);
  assert.equal(migrationCalls, 1);
  const reopened = await createTracker(upgraded);
  t.after(() => reopened.close());
  assert.equal((await reopened.getIssue('a')).issue.fields.versioned?.value, 'upgraded');
  await assert.rejects(
    reopened.execute('issues.update', {
      id: 'a',
      changes: { fields: { versioned: { value: 'x' } } },
    }),
    { code: 'ValidationError' },
  );
});

test('failed action receipts include successful writes and omit read-only children', async (t) => {
  const sync = definePlugin({
    id: 'sync',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      inspect: defineCommand({ mode: 'read', input: empty, output: text, handler: () => 'read' }),
      run: defineCommand({
        mode: 'action',
        input: empty,
        output: text,
        async handler(_, ctx) {
          await ctx.execute('issues.create', issue('committed'));
          await ctx.execute('sync.inspect', {});
          throw new TrackerError('ProviderFailed', 'Fake provider failure');
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [sync] });
  t.after(() => tracker.close());

  await assert.rejects(tracker.execute('sync.run', {}), {
    code: 'ActionFailed',
    details: {
      causeCode: 'ProviderFailed',
      receipts: [{ changedIssues: [{ id: 'committed', revision: 1 }] }],
    },
  });
  assert.equal((await tracker.getIssue('committed')).revision, 1);
});

test(
  'an action drains outstanding issue reads and revokes its retained issue context',
  {
    timeout: 5000,
  },
  async (t) => {
    const entered = signal();
    const finish = signal();
    const backend = memoryStorage();
    let blockNextRead = false;
    const storage: StoragePlugin = {
      id: backend.id,
      async open(options) {
        const connection = await backend.open(options);
        return {
          ...connection,
          async read(fn) {
            if (blockNextRead) {
              blockNextRead = false;
              entered.release();
              await finish.ready;
            }
            return connection.read(fn);
          },
        };
      },
    };
    let saved: ActionContext | undefined;
    let outstanding: ReturnType<ActionContext['issues']['get']> | undefined;
    let actionSettled = false;
    const sync = definePlugin({
      id: 'sync',
      version: '1.0.0',
      dataVersion: 1,
      commands: {
        run: defineCommand({
          mode: 'action',
          input: empty,
          output: text,
          handler(_, ctx) {
            saved = ctx;
            blockNextRead = true;
            outstanding = ctx.issues.get('a');
            void outstanding.catch(() => {});
            return 'done';
          },
        }),
      },
    });
    const tracker = await createTracker({ storage, workflow, plugins: [sync] });
    t.after(() => tracker.close());
    await tracker.execute('issues.create', issue('a'));

    const action = tracker.execute('sync.run', {}).finally(() => {
      actionSettled = true;
    });
    try {
      await Promise.race([
        entered.ready,
        action.then(() => assert.fail('action finished before its issue read started')),
      ]);
      await setImmediate();
      assert.equal(actionSettled, false);
    } finally {
      finish.release();
    }
    assert.equal((await action).data, 'done');
    assert.equal((await outstanding)?.issue.id, 'a');
    await Promise.all([
      assert.rejects(saved!.issues.get('a'), { code: 'ActionContextClosed' }),
      assert.rejects(saved!.issues.list(), { code: 'ActionContextClosed' }),
    ]);
  },
);

test('array inputs reject enumerable properties that JSON would discard', async (t) => {
  let handlerCalls = 0;
  const inputs = definePlugin({
    id: 'inputs',
    version: '1.0.0',
    dataVersion: 1,
    commands: {
      inspect: defineCommand({
        mode: 'read',
        input: schema<string[]>({ type: 'array', items: { type: 'string' } }),
        output: text,
        handler() {
          handlerCalls++;
          return 'valid';
        },
      }),
    },
  });
  const tracker = await createTracker({ storage: memoryStorage(), workflow, plugins: [inputs] });
  t.after(() => tracker.close());

  for (const extra of [
    { name: 'discarded' },
    { date: new Date('2026-01-01T00:00:00.000Z') },
    { [Symbol('flag')]: true },
  ]) {
    const input = Object.assign(['value'], extra);
    await assert.rejects(tracker.execute('inputs.inspect', input), { code: 'ValidationError' });
  }
  assert.equal(handlerCalls, 0);
  assert.equal((await tracker.execute('inputs.inspect', ['value'])).data, 'valid');
});
