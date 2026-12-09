import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracker, migrate, reconfigureWorkflow, definePlugin, schema } from '../src/index.js';
import { memoryStorage } from './helpers/memory.js';
import type { MigrationStep } from '../src/types.js';

test('schema migration can explicitly remove its entire issue namespace', async () => {
  const storage = memoryStorage();
  const first = await createTracker({ storage, workflow, plugins: [scores(1, [], true)] });
  await first.execute('issues.create', input);
  await first.close();
  const next = definePlugin({
    id: 'scores',
    version: '1.0.0',
    dataVersion: 2,
    migrations: [
      {
        from: 1,
        to: 2,
        async migrate(ctx) {
          await ctx.issues.setFields('a', null);
        },
      },
    ],
  });
  await migrate({ storage, workflow, plugins: [next] });
  const t = await createTracker({ storage, workflow, plugins: [next] });
  assert.deepEqual((await t.getIssue('a')).issue.fields, {});
  await t.execute('issues.update', { id: 'a', changes: { title: 'still editable' } });
  await t.close();
});
const workflow = {
  initial: 'todo',
  states: ['todo', 'doing', 'done'],
  transitions: [
    ['todo', 'doing'],
    ['doing', 'done'],
  ] as [string, string][],
};
const input = { id: 'a', title: 'A', author: 'human' };
const fields = schema<{ score: number }>({
  type: 'object',
  properties: { score: { type: 'number' } },
  required: ['score'],
  additionalProperties: false,
});
function scores(version: number, migrations: MigrationStep[] = [], withDefault = false) {
  return definePlugin({
    id: 'scores',
    version: '1.0.0',
    dataVersion: version,
    fields: withDefault ? schema<{ score: number }>({ ...fields, default: { score: 0 } }) : fields,
    fieldsRequired: true,
    migrations,
  });
}

test('install migration backfills required fields and invalidates prior instances', async () => {
  const storage = memoryStorage();
  const old = await createTracker({ storage, workflow });
  await old.execute('issues.create', input);
  const plugin = scores(1, [
    {
      from: 0,
      to: 1,
      async migrate(ctx) {
        for (const row of (await ctx.issues.list()).items)
          await ctx.issues.setFields(row.issue.id, { score: 3 });
      },
    },
  ]);
  const config = { storage, workflow, plugins: [plugin] };
  await assert.rejects(createTracker(config), { code: 'MigrationRequired' });
  await migrate(config);
  await assert.rejects(old.getIssue('a'), { code: 'SchemaChanged' });
  const t = await createTracker(config);
  assert.equal((await t.getIssue('a')).issue.fields.scores?.score, 3);
  await t.close();
  await old.close();
});

test('migration errors roll back a step; versions cannot downgrade or silently drift', async () => {
  const storage = memoryStorage();
  const first = await createTracker({ storage, workflow, plugins: [scores(1, [], true)] });
  await first.execute('issues.create', input);
  await first.close();
  const broken = scores(
    2,
    [
      {
        from: 1,
        to: 2,
        async migrate(ctx) {
          await ctx.issues.setFields('a', { score: 9 });
          throw new Error('stop');
        },
      },
    ],
    true,
  );
  await assert.rejects(migrate({ storage, workflow, plugins: [broken] }), /stop/);
  const prior = await createTracker({ storage, workflow, plugins: [scores(1, [], true)] });
  assert.equal((await prior.getIssue('a')).issue.fields.scores?.score, 0);
  await prior.close();
  const upgraded = scores(
    2,
    [
      {
        from: 1,
        to: 2,
        async migrate(ctx) {
          await ctx.issues.setFields('a', { score: 9 });
        },
      },
    ],
    true,
  );
  await migrate({ storage, workflow, plugins: [upgraded] });
  await assert.rejects(createTracker({ storage, workflow, plugins: [scores(1, [], true)] }), {
    code: 'InvalidConfig',
  });
  const drift = definePlugin({
    ...upgraded,
    fields: schema({ ...fields, properties: { score: { type: 'integer' } } }),
  });
  await assert.rejects(createTracker({ storage, workflow, plugins: [drift] }), {
    code: 'PluginConflict',
  });
});

test('workflow reconfiguration is explicit and status mapping atomic', async () => {
  const storage = memoryStorage(),
    old = await createTracker({ storage, workflow });
  await old.execute('issues.create', input);
  const target = {
    initial: 'backlog',
    states: ['backlog', 'done'],
    transitions: [['backlog', 'done']] as [string, string][],
  };
  const config = { storage, workflow: target };
  await assert.rejects(createTracker(config), { code: 'WorkflowChangeRequired' });
  await assert.rejects(reconfigureWorkflow(config, {}), { code: 'ValidationError' });
  assert.equal((await old.getIssue('a')).issue.status, 'todo');
  await reconfigureWorkflow(config, { statusMap: { todo: 'backlog' } });
  await assert.rejects(old.execute('issues.update', { id: 'a', changes: { title: 'stale' } }), {
    code: 'SchemaChanged',
  });
  const t = await createTracker(config);
  assert.equal((await t.getIssue('a')).issue.status, 'backlog');
  assert.equal((await t.getIssue('a')).revision, 2);
  await t.close();
  await old.close();
});

test('disabled plugin fields are preserved and required creation uses literal defaults', async () => {
  const storage = memoryStorage(),
    plugin = scores(1, [], true);
  const first = await createTracker({ storage, workflow, plugins: [plugin] });
  await first.execute('issues.create', input);
  await first.close();
  const disabled = await createTracker({ storage, workflow });
  assert.deepEqual((await disabled.getIssue('a')).issue.fields, {});
  await disabled.execute('issues.update', { id: 'a', changes: { title: 'preserved' } });
  await disabled.execute('issues.create', { ...input, id: 'b' });
  await disabled.close();
  const active = await createTracker({ storage, workflow, plugins: [plugin] });
  assert.equal((await active.getIssue('a')).issue.fields.scores?.score, 0);
  assert.equal((await active.getIssue('b')).issue.fields.scores?.score, 0);
  await active.close();
});
test('a migration throwing undefined still rolls back its data and registry', async () => {
  const storage = memoryStorage();
  const first = await createTracker({ storage, workflow, plugins: [scores(1, [], true)] });
  await first.execute('issues.create', input);
  await first.close();
  const next = scores(
    2,
    [
      {
        from: 1,
        to: 2,
        async migrate(ctx) {
          await ctx.issues.setFields('a', { score: 9 });
          throw undefined;
        },
      },
    ],
    true,
  );
  let rejected = false;
  await migrate({ storage, workflow, plugins: [next] }).then(
    () => {},
    () => {
      rejected = true;
    },
  );
  assert.equal(rejected, true);
  const original = await createTracker({ storage, workflow, plugins: [scores(1, [], true)] });
  assert.equal((await original.getIssue('a')).issue.fields.scores?.score, 0);
  await original.close();
});
