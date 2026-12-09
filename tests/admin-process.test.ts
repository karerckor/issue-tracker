import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createTracker,
  defineCommand,
  definePlugin,
  migrate,
  reconfigureWorkflow,
  schema,
} from '../src/index.js';
import type { MigrationStep, Workflow } from '../src/index.js';
import { jsonStorage } from '../src/storage-json.js';

const workflow: Workflow = {
  initial: 'todo',
  states: ['todo', 'done'],
  transitions: [['todo', 'done']],
};
const storage = jsonStorage({ directory: 'store' });
const input = { id: 'existing', title: 'original', author: 'human' };
const scoreFields = schema<{ score: number }>({
  type: 'object',
  properties: { score: { type: 'number' } },
  required: ['score'],
  additionalProperties: false,
});

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function makeDirectory(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'issue-tracker-admin-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const sdk = new URL('../src/index.ts', import.meta.url).href;
const json = new URL('../src/storage-json.ts', import.meta.url).href;

function startProcess(
  context: TestContext,
  directory: string,
  program: string,
  args: string[] = [],
) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { on } from 'node:events';
    import { createTracker, definePlugin } from ${JSON.stringify(sdk)};
    import { jsonStorage } from ${JSON.stringify(json)};
    const [baseDirectory, ...args] = process.argv.slice(1);
    const messages = on(process, 'message');
    const config = { baseDirectory, workflow: ${JSON.stringify(workflow)} };
    ${program}
  `,
      directory,
      ...args,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const messages = on(child, 'message');
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return {
    send(message: string) {
      child.send(message);
    },
    async receive(expected: string) {
      const { value } = await Promise.race([
        messages.next(),
        exited.then((code) =>
          assert.fail(`Child exited before "${expected}" (code ${code})\n${stderr}`),
        ),
      ]);
      assert.equal(value?.[0], expected);
    },
    async expectSuccess() {
      assert.equal(await exited, 0, stderr);
    },
  };
}

function openOldProcess(context: TestContext, directory: string) {
  const child = startProcess(
    context,
    directory,
    `
    config.storage = jsonStorage({ directory: 'store', lockTimeoutMs: 200 });
    const tracker = await createTracker(config);
    try {
      await tracker.execute('issues.create', ${JSON.stringify(input)});
      process.send('ready');
      for await (const [phase] of messages) {
        const code = phase === 'during' ? 'StorageBusy' : 'SchemaChanged';
        await assert.rejects(tracker.getIssue('existing'), { code });
        await assert.rejects(tracker.listIssues(), { code });
        await assert.rejects(tracker.execute('issues.update', {
          id: 'existing', changes: { title: 'stale write' },
        }), { code });
        if (phase === 'during') {
          await assert.rejects(createTracker(config), { code: 'StorageBusy' });
          process.send('blocked by maintenance');
        } else {
          assert.equal(phase, 'after');
          process.send('rejected stale schema');
          break;
        }
      }
    } finally {
      await tracker.close();
      process.disconnect();
    }
  `,
  );
  return {
    ready: child.receive('ready'),
    async check(phase: 'during' | 'after') {
      child.send(phase);
      await child.receive(phase === 'during' ? 'blocked by maintenance' : 'rejected stale schema');
    },
    expectSuccess: child.expectSuccess,
  };
}

test(
  'migration blocks operations in another process and invalidates its open tracker on commit',
  {
    timeout: 10000,
  },
  async (t) => {
    const baseDirectory = await makeDirectory(t);
    const old = openOldProcess(t, baseDirectory);
    await old.ready;

    const staged = signal();
    const commit = signal();
    const scores = definePlugin({
      id: 'scores',
      version: '1.0.0',
      dataVersion: 1,
      fields: scoreFields,
      fieldsRequired: true,
      migrations: [
        {
          from: 0,
          to: 1,
          async migrate(ctx) {
            await ctx.issues.setFields('existing', { score: 9 });
            staged.release();
            await commit.ready;
          },
        },
      ],
    });
    const config = { storage, baseDirectory, workflow, plugins: [scores] };
    await assert.rejects(createTracker(config), { code: 'MigrationRequired' });

    const migration = migrate(config);
    try {
      await Promise.race([
        staged.ready,
        migration.then(() => assert.fail('migration finished before staged writes')),
      ]);
      await old.check('during');
    } finally {
      commit.release();
    }
    assert.equal((await migration).steps, 1);
    await old.check('after');
    await old.expectSuccess();

    const tracker = await createTracker(config);
    t.after(() => tracker.close());
    const current = await tracker.getIssue('existing');
    assert.equal(current.issue.fields.scores?.score, 9);
    assert.equal(current.issue.title, 'original');
    assert.equal(current.revision, 2);
  },
);

test(
  'workflow reconfiguration maps stored statuses and stops stale writes in another process',
  {
    timeout: 10000,
  },
  async (t) => {
    const baseDirectory = await makeDirectory(t);
    const old = openOldProcess(t, baseDirectory);
    await old.ready;

    const target: Workflow = {
      initial: 'queued',
      states: ['queued', 'done'],
      transitions: [['queued', 'done']],
    };
    const config = { storage, baseDirectory, workflow: target };
    await assert.rejects(createTracker(config), { code: 'WorkflowChangeRequired' });
    await reconfigureWorkflow(config, { statusMap: { todo: 'queued' } });
    await old.check('after');
    await old.expectSuccess();

    const tracker = await createTracker(config);
    t.after(() => tracker.close());
    const mapped = await tracker.getIssue('existing');
    assert.equal(mapped.issue.status, 'queued');
    assert.equal(mapped.issue.title, 'original');
    assert.equal(mapped.revision, 2);
    await tracker.execute('issues.transition', { id: 'existing', status: 'done' });
    assert.equal((await tracker.getIssue('existing')).issue.status, 'done');
  },
);

test(
  'opposing blocker links from overlapping processes cannot both commit',
  {
    timeout: 10000,
  },
  async (t) => {
    const baseDirectory = await makeDirectory(t);
    const config = { storage, baseDirectory, workflow };
    const setup = await createTracker(config);
    t.after(() => setup.close());
    for (const id of ['a', 'b']) await setup.execute('issues.create', { ...input, id });

    const program = `
    const [id, target, role] = args;
    config.storage = jsonStorage({ directory: 'store' });
    config.plugins = [definePlugin({
      id: 'barrier', version: '1.0.0', dataVersion: 1,
      hooks: { prepare: [{
        on: ['issue.link'],
        async handler() {
          if (role !== 'first') return;
          process.send('staged');
          assert.equal((await messages.next()).value?.[0], 'commit');
        },
      }] },
    })];
    const tracker = await createTracker(config);
    try {
      process.send('ready');
      assert.equal((await messages.next()).value?.[0], 'link');
      const write = tracker.execute('issues.link', { id, target, relation: 'blockers' });
      process.send('attempting');
      try {
        await write;
        process.send('committed');
      } catch (error) {
        assert.equal(error.code, 'RelationCycle');
        process.send('RelationCycle');
      }
    } finally {
      await tracker.close();
      process.disconnect();
    }
  `;
    const first = startProcess(t, baseDirectory, program, ['a', 'b', 'first']);
    const second = startProcess(t, baseDirectory, program, ['b', 'a', 'second']);
    await Promise.all([first.receive('ready'), second.receive('ready')]);
    first.send('link');
    await first.receive('attempting');
    await first.receive('staged');
    second.send('link');
    await second.receive('attempting');
    first.send('commit');
    await Promise.all([first.receive('committed'), second.receive('RelationCycle')]);
    await Promise.all([first.expectSuccess(), second.expectSuccess()]);

    const tracker = await createTracker(config);
    t.after(() => tracker.close());
    const a = await tracker.getIssue('a');
    const b = await tracker.getIssue('b');
    assert.deepEqual(a.issue.blockers, ['b']);
    assert.deepEqual(b.issue.blockers, []);
    assert.equal(a.revision, 2);
    assert.equal(b.revision, 1);
  },
);

const historyEntry = schema<{ id: string }>({
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
  additionalProperties: false,
});
const historyCollections = { events: { schema: historyEntry } };
const scoreAt = (stage: number) =>
  schema<{ stage: number }>({
    type: 'object',
    properties: { stage: { const: stage } },
    required: ['stage'],
    additionalProperties: false,
  });

function history(version: number, migrations: MigrationStep[] = []) {
  return definePlugin({
    id: 'history',
    version: '1.0.0',
    dataVersion: version,
    fields: scoreAt(version),
    fieldsRequired: true,
    collections: historyCollections,
    migrations,
    commands: {
      events: defineCommand({
        mode: 'read',
        input: schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
        output: schema<string[]>({ type: 'array', items: { type: 'string' } }),
        async handler(_, ctx) {
          return (await ctx.records.query('events')).items.map((record) => record.value.id);
        },
      }),
    },
  });
}

test('retrying a failed migration resumes at the last committed version with no partial records', async (t) => {
  const baseDirectory = await makeDirectory(t);
  const config = { storage, baseDirectory, workflow };
  const original = await createTracker({ ...config, plugins: [history(1)] });
  t.after(() => original.close());
  await original.execute('issues.create', { ...input, fields: { history: { stage: 1 } } });

  let stepOneCalls = 0;
  let stepTwoCalls = 0;
  let sabotage = true;
  const target = {
    ...config,
    plugins: [
      history(3, [
        {
          from: 1,
          to: 2,
          schema: { fields: scoreAt(2), fieldsRequired: true, collections: historyCollections },
          async migrate(ctx) {
            stepOneCalls++;
            await ctx.issues.setFields('existing', { stage: 2 });
            await ctx.records.insert('events', { id: '1-to-2' });
          },
        },
        {
          from: 2,
          to: 3,
          async migrate(ctx) {
            stepTwoCalls++;
            assert.equal((await ctx.issues.get('existing')).issue.fields.history?.stage, 2);
            await ctx.records.insert('events', { id: '2-to-3' });
            await ctx.issues.setFields('existing', { stage: sabotage ? 99 : 3 });
          },
        },
      ]),
    ],
  };

  await assert.rejects(migrate(target), { code: 'ValidationError' });
  await assert.rejects(original.getIssue('existing'), { code: 'SchemaChanged' });
  await assert.rejects(createTracker(target), { code: 'MigrationRequired' });
  const intermediate = await createTracker({ ...config, plugins: [history(2)] });
  t.after(() => intermediate.close());
  assert.equal((await intermediate.getIssue('existing')).issue.fields.history?.stage, 2);
  assert.equal((await intermediate.getIssue('existing')).revision, 2);
  assert.deepEqual((await intermediate.execute('history.events', {})).data, ['1-to-2']);

  sabotage = false;
  assert.equal((await migrate(target)).steps, 1);
  assert.equal(stepOneCalls, 1);
  assert.equal(stepTwoCalls, 2);
  await assert.rejects(intermediate.execute('history.events', {}), { code: 'SchemaChanged' });

  const finished = await createTracker(target);
  t.after(() => finished.close());
  const snapshot = await finished.getIssue('existing');
  assert.equal(snapshot.issue.fields.history?.stage, 3);
  assert.equal(snapshot.revision, 3);
  assert.deepEqual((await finished.execute('history.events', {})).data, ['1-to-2', '2-to-3']);
});
