import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTracker } from '../src/index.js';
import { defaultStatuses } from '../src/plugins/default-statuses.js';
import { labels } from '../src/plugins/labels.js';
import { attachments } from '../src/plugins/attachments.js';
import { conversations } from '../src/plugins/conversations.js';
import { memoryStorage } from './helpers/memory.js';

const issue = { id: 'one', title: 'First issue', author: 'ana' };

test('default status workflow permits returns to todo and rejects skipping in-progress', async (t) => {
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses()] as const,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  assert.equal((await tracker.getIssue('one')).issue.status, 'todo');
  await assert.rejects(tracker.execute('issues.transition', { id: 'one', status: 'done' }), {
    code: 'TransitionNotAllowed',
  });

  for (const status of ['in-progress', 'todo', 'in-progress', 'done', 'todo']) {
    await tracker.execute('issues.transition', { id: 'one', status });
    assert.equal((await tracker.getIssue('one')).issue.status, status);
  }
});

test('labels default to an empty list and deduplicate stored assignments', async (t) => {
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), labels({ values: ['bug', 'docs'] })] as const,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  assert.deepEqual((await tracker.getIssue('one')).issue.fields.labels?.values, []);

  await tracker.execute('issues.update', {
    id: 'one',
    changes: { fields: { labels: { values: ['bug', 'bug'] } } },
  });
  await tracker.execute('labels.add', { issueId: 'one', label: 'docs' });
  const matched = await tracker.listIssues({
    where: [{ field: 'fields.labels.values', op: 'contains', value: 'docs' }],
  });
  assert.deepEqual(
    matched.items.map(({ issue }) => issue.fields.labels?.values),
    [['bug', 'docs']],
  );
});

test('labels reject an unknown assignment in a direct issue patch and roll back the patch', async (t) => {
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), labels({ values: ['bug'] })] as const,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', { ...issue, fields: { labels: { values: ['bug'] } } });
  const before = await tracker.getIssue('one');
  await assert.rejects(
    tracker.execute('issues.update', {
      id: 'one',
      changes: { title: 'Patched title', fields: { labels: { values: ['bug', 'unknown'] } } },
    }),
    {
      code: 'ValidationError',
      details: { source: 'labels', path: '/fields/labels/values', id: 'one', label: 'unknown' },
    },
  );
  assert.deepEqual(await tracker.getIssue('one'), before);
});

test('labels can be enabled for an issue that predates the namespace', async (t) => {
  const storage = memoryStorage();
  const initial = await createTracker({ storage, plugins: [defaultStatuses()] as const });
  await initial.execute('issues.create', issue);
  await initial.close();

  const tracker = await createTracker({
    storage,
    plugins: [defaultStatuses(), labels({ values: ['bug'] })] as const,
  });
  t.after(() => tracker.close());
  assert.equal((await tracker.getIssue('one')).issue.fields.labels, undefined);
  await tracker.execute('issues.update', { id: 'one', changes: { body: 'Still editable' } });
  await tracker.execute('labels.add', { issueId: 'one', label: 'bug' });
  assert.deepEqual((await tracker.getIssue('one')).issue.fields.labels, { values: ['bug'] });
});

test('removing a label from configuration preserves it until explicitly removed', async (t) => {
  const storage = memoryStorage();
  const initial = await createTracker({
    storage,
    plugins: [defaultStatuses(), labels({ values: ['bug', 'docs'] })] as const,
  });
  await initial.execute('issues.create', issue);
  await initial.execute('labels.add', { issueId: 'one', label: 'bug' });
  await initial.close();

  const tracker = await createTracker({
    storage,
    plugins: [defaultStatuses(), labels({ values: ['docs'] })] as const,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.update', { id: 'one', changes: { body: 'Still editable' } });
  await tracker.execute('labels.add', { issueId: 'one', label: 'docs' });
  assert.deepEqual((await tracker.getIssue('one')).issue.fields.labels?.values, ['bug', 'docs']);

  await tracker.execute('labels.remove', { issueId: 'one', label: 'bug' });
  await assert.rejects(tracker.execute('labels.add', { issueId: 'one', label: 'bug' }), {
    code: 'ValidationError',
  });
  assert.deepEqual((await tracker.getIssue('one')).issue.fields.labels?.values, ['docs']);
});

test('attachment writes validate their source and parent issue', async (t) => {
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), attachments()] as const,
    generateId: () => 'attachment',
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  const input = { issueId: 'one', author: 'ana', alt: 'Screenshot' };
  await assert.rejects(tracker.execute('attachments.add', { ...input, url: 'https://' }), {
    code: 'ValidationError',
  });
  await assert.rejects(tracker.execute('attachments.add', { ...input, url: 'file:///image.png' }), {
    code: 'ValidationError',
  });
  await assert.rejects(
    tracker.execute('attachments.add', { ...input, issueId: 'missing', path: 'image.png' }),
    { code: 'IssueNotFound' },
  );
  await assert.rejects(
    // @ts-expect-error The attachment has both source properties.
    tracker.execute('attachments.add', {
      ...input,
      path: 'image.png',
      url: 'https://example.test/image.png',
    }),
    { code: 'ValidationError' },
  );
  await assert.rejects(
    tracker.execute(
      'attachments.add',
      // @ts-expect-error Actor does not supply the required author.
      { issueId: 'one', alt: 'Screenshot', path: 'image.png' },
      { actor: 'ana' },
    ),
    { code: 'ValidationError' },
  );
  await assert.rejects(
    // @ts-expect-error Alternative text is required.
    tracker.execute('attachments.add', { issueId: 'one', author: 'ana', path: 'image.png' }),
    { code: 'ValidationError' },
  );
  const added = await tracker.execute('attachments.add', {
    ...input,
    path: 'nonexistent/image.png',
  });
  assert.equal(added.data.id, 'attachment');
  const { data } = await tracker.execute('attachments.list', { issueId: 'one' });
  assert.deepEqual(data.items, [{ id: 'attachment', ...input, path: 'nonexistent/image.png' }]);
});

test('attachment lists are scoped and paginated, with counts reflecting removal', async (t) => {
  let nextId = 0;
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), attachments({ baseDirectory: 'assets' })] as const,
    generateId: () => `attachment-${++nextId}`,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  await tracker.execute('issues.create', { ...issue, id: 'two' });
  const meta = { author: 'ana', alt: 'Screenshot' };
  await tracker.execute('attachments.add', { ...meta, issueId: 'one', path: 'a.png' });
  await tracker.execute('attachments.add', { ...meta, issueId: 'two', path: 'b.png' });
  const { data: linked } = await tracker.execute('attachments.add', {
    ...meta,
    issueId: 'one',
    url: 'https://example.test/c.png',
  });
  const first = await tracker.execute('attachments.list', { issueId: 'one', limit: 1 });
  assert.deepEqual(
    first.data.items.map(({ id }) => id),
    ['attachment-1'],
  );
  assert.ok(first.data.cursor);
  assert.deepEqual(first.changedIssues, []);
  const second = await tracker.execute('attachments.list', {
    issueId: 'one',
    limit: 1,
    cursor: first.data.cursor,
  });
  assert.deepEqual(second.data, {
    items: [{ id: 'attachment-3', ...meta, issueId: 'one', url: 'https://example.test/c.png' }],
  });
  const selected = { computed: ['attachments.summary'] } as const;
  assert.equal(
    (await tracker.getIssue('one', selected)).computed?.['attachments.summary'].count,
    2,
  );
  await tracker.execute('attachments.remove', { id: linked.id });
  assert.equal(
    (await tracker.getIssue('one', selected)).computed?.['attachments.summary'].count,
    1,
  );
});

test('conversation writes roll back invalid parents and preserve message authorship on edit', async (t) => {
  // Reusing IDs verifies that the foreign-key failures leave no record behind.
  const ids = ['thread', 'thread', 'message', 'message'];
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), conversations()] as const,
    clock: () => new Date('2026-01-02T03:04:05.000Z'),
    generateId: () => ids.shift()!,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  await assert.rejects(tracker.execute('conversations.createThread', { issueId: 'missing' }), {
    code: 'IssueNotFound',
  });
  const { data: thread } = await tracker.execute('conversations.createThread', { issueId: 'one' });
  assert.equal(thread.id, 'thread');
  await assert.rejects(
    tracker.execute('conversations.addMessage', {
      threadId: 'missing',
      author: 'ana',
      body: 'Orphan',
    }),
    { code: 'RecordNotFound' },
  );
  await assert.rejects(
    tracker.execute('conversations.addMessage', {
      threadId: thread.id,
      author: 'ana',
      body: ' \n ',
    }),
    { code: 'ValidationError' },
  );
  await assert.rejects(
    tracker.execute(
      'conversations.addMessage',
      // @ts-expect-error Actor does not supply the required author.
      { threadId: thread.id, body: 'Missing author' },
      { actor: 'ana' },
    ),
    { code: 'ValidationError' },
  );
  const { data: message } = await tracker.execute('conversations.addMessage', {
    threadId: thread.id,
    author: 'ana',
    body: 'Original',
  });
  await assert.rejects(
    tracker.execute('conversations.editMessage', { id: message.id, body: ' ' }),
    { code: 'ValidationError' },
  );
  await tracker.execute(
    'conversations.editMessage',
    { id: message.id, body: 'Edited' },
    { actor: 'other' },
  );
  const { data } = await tracker.execute('conversations.listMessages', { threadId: thread.id });
  assert.deepEqual(data.items, [
    {
      id: 'message',
      threadId: 'thread',
      author: 'ana',
      body: 'Edited',
      createdAt: '2026-01-02T03:04:05.000Z',
    },
  ]);

  await tracker.execute('conversations.removeMessage', { id: message.id });
  assert.deepEqual(
    (await tracker.execute('conversations.listMessages', { threadId: thread.id })).data,
    { items: [] },
  );
});

test('conversation validators see a parent issue staged in the same transaction', async (t) => {
  const plugin = conversations();
  const createThread = plugin.commands!.createThread;
  const createThreadWithIssue: typeof createThread = {
    ...createThread,
    async handler(input, context) {
      await context.issues.create({ ...issue, id: input.issueId });
      return createThread.handler(input, context);
    },
  };
  const composed = {
    ...plugin,
    commands: { ...plugin.commands!, createThread: createThreadWithIssue },
  };
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), composed] as const,
    generateId: () => 'thread',
  });
  t.after(() => tracker.close());
  const created = await tracker.execute('conversations.createThread', { issueId: 'one' });
  assert.deepEqual(created.changedIssues, [{ id: 'one', revision: 1 }]);
  assert.deepEqual((await tracker.execute('conversations.listThreads', { issueId: 'one' })).data, {
    items: [{ id: 'thread', issueId: 'one' }],
  });
});

test('conversation queries page by parent and compute counts only when selected', async (t) => {
  let nextId = 0;
  let summaryCalls = 0;
  const plugin = conversations();
  const summary = plugin.computed!.summary;
  const observedSummary: typeof summary = {
    ...summary,
    resolve(snapshot, context) {
      summaryCalls++;
      return summary.resolve(snapshot, context);
    },
  };
  const observed = { ...plugin, computed: { summary: observedSummary } };
  const tracker = await createTracker({
    storage: memoryStorage(),
    plugins: [defaultStatuses(), observed] as const,
    generateId: () => `record-${++nextId}`,
  });
  t.after(() => tracker.close());
  await tracker.execute('issues.create', issue);
  await tracker.execute('issues.create', { ...issue, id: 'two' });
  const { data: thread1 } = await tracker.execute('conversations.createThread', { issueId: 'one' });
  const { data: thread2 } = await tracker.execute('conversations.createThread', { issueId: 'one' });
  const { data: otherThread } = await tracker.execute('conversations.createThread', {
    issueId: 'two',
  });
  for (const [threadId, body] of [
    [thread1.id, 'First'],
    [thread1.id, 'Second'],
    [thread2.id, 'Third'],
    [otherThread.id, 'Other'],
  ] as const) {
    await tracker.execute('conversations.addMessage', { threadId, author: 'ana', body });
  }

  const { data: threads } = await tracker.execute('conversations.listThreads', {
    issueId: 'one',
    limit: 1,
  });
  assert.deepEqual(threads.items, [{ id: 'record-1', issueId: 'one' }]);
  assert.ok(threads.cursor);
  assert.deepEqual(
    (
      await tracker.execute('conversations.listThreads', {
        issueId: 'one',
        limit: 1,
        cursor: threads.cursor,
      })
    ).data,
    {
      items: [{ id: 'record-2', issueId: 'one' }],
    },
  );
  const { data: messages } = await tracker.execute('conversations.listMessages', {
    threadId: thread1.id,
    limit: 1,
  });
  assert.equal(messages.items[0]?.body, 'First');
  assert.ok(messages.cursor);
  const { data: next } = await tracker.execute('conversations.listMessages', {
    threadId: thread1.id,
    limit: 1,
    cursor: messages.cursor,
  });
  assert.deepEqual(
    next.items.map(({ body }) => body),
    ['Second'],
  );
  assert.equal(next.cursor, undefined);
  assert.equal((await tracker.getIssue('one')).computed, undefined);
  assert.equal((await tracker.listIssues()).items[0]?.revision, 1);
  assert.equal(summaryCalls, 0);

  const resolved = await tracker.getIssue('one', { computed: ['conversations.summary'] });
  assert.deepEqual(resolved.computed, { 'conversations.summary': { threads: 2, messages: 3 } });
  assert.equal(summaryCalls, 1);
});
