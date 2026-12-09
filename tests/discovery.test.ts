import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeConfig, schemaView, validateIssueQuery } from '../src/discovery.js';
import { openProject } from '../src/project.js';
import {
  createTracker,
  definePlugin,
  defineCommand,
  defineComputed,
  schema,
} from '../src/index.js';
import { memoryStorage } from './helpers/memory.js';
const workflow = {
  initial: 'todo',
  states: ['todo', 'done'],
  transitions: [['todo', 'done']] as [string, string][],
};

test('pure discovery includes schemas and every contribution without opening storage or revealing options', async () => {
  let opened = 0;
  const storage = {
    id: 'secret-storage',
    async open() {
      opened++;
      throw new Error('must not open');
    },
  };
  const fields = schema<{ score: number }>({
    $id: 'https://example.test/score',
    type: 'object',
    properties: { score: { type: 'number' } },
    required: ['score'],
  });
  const plugin = definePlugin({
    id: 'score',
    description: 'Estimates',
    version: '1.0.0',
    dataVersion: 1,
    options: { token: 'hidden-token' },
    fields,
    fieldsRequired: true,
    collections: { history: { schema: schema({ type: 'object' }) } },
    commands: {
      read: defineCommand({
        mode: 'read',
        description: 'Read an estimate',
        input: schema<{}>({ type: 'object' }),
        output: schema<number>({ type: 'number' }),
        handler() {
          return 1;
        },
      }),
    },
    computed: {
      double: defineComputed({
        description: 'Double estimate',
        schema: schema<number>({ type: 'number' }),
        resolve() {
          return 2;
        },
      }),
    },
  });
  const description = describeConfig({ storage, workflow, plugins: [plugin] });
  assert.equal(opened, 0);
  assert.equal(description.storage.id, 'secret-storage');
  assert.equal(description.plugins[0]?.description, 'Estimates');
  assert.equal(description.commands['score.read']?.description, 'Read an estimate');
  assert.equal(description.computed['score.double']?.description, 'Double estimate');
  assert.equal(description.fields.score?.$id, 'https://example.test/score');
  assert.deepEqual(description.requiredFields, ['score']);
  assert.ok(description.collections['score/history']);
  assert.ok(description.commands['issues.create']);
  assert.deepEqual(description.issueSchema.required, [
    'id',
    'title',
    'body',
    'status',
    'author',
    'related',
    'blockers',
    'subtasks',
    'fields',
  ]);
  const view = schemaView(description);
  assert.ok(view.issue);
  assert.ok(view.snapshot);
  assert.ok(view.fields);
  assert.ok(view.computed);
  assert.equal(JSON.stringify(description).includes('hidden-token'), false);
  assert.equal(JSON.stringify(description).includes('options'), false);
});

test('tracker and pure config discovery produce identical metadata', async () => {
  const config = { storage: memoryStorage(), workflow };
  const tracker = await createTracker(config);
  assert.deepEqual(tracker.describe(), describeConfig(config));
  await tracker.close();
});

test('project metadata does not initialize storage and a failed lazy open can be retried', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'issues-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new URL('../src/storage-json.ts', import.meta.url).href;
  await writeFile(
    join(dir, 'issues.config.js'),
    `import {jsonStorage} from ${JSON.stringify(storage)};export default {storage:jsonStorage({directory:'data'}),workflow:${JSON.stringify(workflow)}};`,
  );
  const session = await openProject({ cwd: dir, actor: 'human' });
  assert.ok(session.description.issueSchema);
  assert.deepEqual(session.context, { actor: 'human' });
  await assert.rejects(access(join(dir, 'data')));
  let attempts = 0;
  const actualOpen = session.config.storage.open.bind(session.config.storage);
  session.config.storage.open = async (options) => {
    if (attempts++ === 0)
      throw Object.assign(new Error('temporarily unavailable'), { code: 'StorageBusy' });
    return actualOpen(options);
  };
  await assert.rejects(session.getTracker(), { code: 'StorageBusy' });
  const [a, b] = await Promise.all([session.getTracker(), session.getTracker()]);
  assert.equal(a, b);
  await a.execute('issues.create', { id: 'a', title: 'A', author: 'human' });
  await session.close();
  await assert.rejects(session.getTracker(), { code: 'TrackerClosed' });
});

test('pure query validation rejects unknown/virtual fields before data initialization', () => {
  const description = describeConfig({ storage: memoryStorage(), workflow });
  validateIssueQuery(description, { where: [{ field: 'status', op: 'eq', value: 'todo' }] });
  assert.throws(
    () =>
      validateIssueQuery(description, { where: [{ field: 'computed.score', op: 'eq', value: 1 }] }),
    { code: 'ValidationError' },
  );
  assert.throws(() => validateIssueQuery(description, { limit: 0 }), { code: 'ValidationError' });
  assert.throws(() => validateIssueQuery(description, { cursor: 'bad' }), {
    code: 'ValidationError',
  });
});

test('public metadata projects workflow and collection descriptors without private options', () => {
  const privateOptions = { token: 'internal-token' };
  const plugin = definePlugin({
    id: 'private',
    version: '1.0.0',
    dataVersion: 1,
    options: privateOptions,
    collections: {
      history: {
        schema: schema({ type: 'object' }),
        options: privateOptions,
        indexes: [{ fields: ['id'], unique: true, options: privateOptions }],
      } as any,
    },
  });
  const description = describeConfig({
    storage: memoryStorage(),
    workflow: { ...workflow, options: privateOptions } as any,
    plugins: [plugin],
  });
  assert.equal(JSON.stringify(description).includes('internal-token'), false);
  assert.deepEqual(description.workflow, workflow);
  assert.deepEqual(Object.keys(description.collections['private/history']!).sort(), [
    'indexes',
    'schema',
  ]);
  assert.deepEqual(description.collections['private/history']!.indexes, [
    { fields: ['id'], unique: true },
  ]);
});

test('nonstring metadata descriptions are rejected before serialization', () => {
  const plugin = definePlugin({
    id: 'invalid',
    version: '1.0.0',
    dataVersion: 1,
    description: { options: { token: 'hidden' } } as any,
  });
  assert.throws(() => describeConfig({ storage: memoryStorage(), workflow, plugins: [plugin] }), {
    code: 'InvalidConfig',
  });
});

test('closing a project while its first tracker opens waits and releases the connection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'issues-project-close-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new URL('../src/storage-json.ts', import.meta.url).href;
  await writeFile(
    join(dir, 'issues.config.js'),
    `import {jsonStorage} from ${JSON.stringify(storage)};export default {storage:jsonStorage({directory:'data'}),workflow:${JSON.stringify(workflow)}};`,
  );
  const session = await openProject({ cwd: dir });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let closes = 0;
  const actualOpen = session.config.storage.open.bind(session.config.storage);
  session.config.storage.open = async (context) => {
    await gate;
    const connection = await actualOpen(context);
    const actualClose = connection.close.bind(connection);
    connection.close = async () => {
      closes++;
      await actualClose();
    };
    return connection;
  };
  const opening = session.getTracker();
  const closing = session.close();
  assert.equal(closes, 0);
  release();
  await closing;
  assert.equal(closes, 1);
  await assert.rejects((await opening).getIssue('none'), { code: 'TrackerClosed' });
  assert.equal(session.close(), closing);
});
