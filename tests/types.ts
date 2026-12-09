import { createTracker, defineConfig } from '../src/index.js';
import type { ChangedIssue, Page, StoragePlugin, Workflow } from '../src/index.js';
import { attachments, type Attachment } from '../src/plugins/attachments.js';
import { conversations, type Message } from '../src/plugins/conversations.js';
import { defaultStatuses } from '../src/plugins/default-statuses.js';
import { labels } from '../src/plugins/labels.js';

type Equal<Left, Right> =
  (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false;

function expectExact<Actual, Expected>(_: Equal<Actual, Expected>): void {}

export async function configuredTrackerTypes(storage: StoragePlugin) {
  const config = defineConfig({
    storage,
    plugins: [defaultStatuses(), labels({ values: ['bug'] }), attachments(), conversations()],
  });
  const tracker = await createTracker(config);
  const created = await tracker.execute('issues.create', { title: 'Search', author: 'human' });
  expectExact<typeof created.data, { id: string }>(true);
  expectExact<typeof created.changedIssues, ChangedIssue[]>(true);

  const id = created.data.id;
  const assigned = await tracker.execute('labels.add', { issueId: id, label: 'bug' });
  expectExact<typeof assigned.data, { id: string }>(true);
  await tracker.execute('attachments.add', {
    issueId: id,
    author: 'human',
    alt: 'Screenshot',
    path: './search.png',
  });
  await tracker.execute('attachments.add', {
    issueId: id,
    author: 'human',
    alt: 'Screenshot',
    url: 'https://example.test/search.png',
  });
  const files = await tracker.execute('attachments.list', { issueId: id, limit: 1 });
  expectExact<typeof files.data, Page<Attachment>>(true);
  const messages = await tracker.execute('conversations.listMessages', {
    threadId: 'thread',
    cursor: 'next',
  });
  expectExact<typeof messages.data, Page<Message>>(true);

  const light = await tracker.getIssue(id);
  expectExact<typeof light.issue.fields.labels, { values: string[] } | undefined>(true);
  expectExact<keyof NonNullable<typeof light.computed>, never>(true);
  const listed = await tracker.listIssues();
  const first = listed.items[0];
  if (first) expectExact<typeof first.issue.fields.labels, { values: string[] } | undefined>(true);

  const expanded = await tracker.getIssue(id, {
    computed: ['attachments.summary', 'conversations.summary'],
  });
  expectExact<
    typeof expanded.computed,
    | {
        'attachments.summary': { count: number };
        'conversations.summary': { threads: number; messages: number };
      }
    | undefined
  >(true);
  const selected = await tracker.getIssue(id, { computed: ['attachments.summary'] });
  expectExact<keyof NonNullable<typeof selected.computed>, 'attachments.summary'>(true);
  expectExact<NonNullable<typeof selected.computed>['attachments.summary'], { count: number }>(
    true,
  );

  // @ts-expect-error Command names only come from the core and the configured plugins.
  await tracker.execute('conversations.missing', {});
  // @ts-expect-error Labels accept strings.
  await tracker.execute('labels.add', { issueId: id, label: 5 });
  // @ts-expect-error An attachment accepts exactly one source.
  await tracker.execute('attachments.add', {
    issueId: id,
    author: 'human',
    alt: 'Screenshot',
    path: './search.png',
    url: 'https://example.test/search.png',
  });
  // @ts-expect-error Message listing takes a thread ID.
  await tracker.execute('conversations.listMessages', { issueId: id });
  // @ts-expect-error Only registered computed fields may be selected.
  await tracker.getIssue(id, { computed: ['labels.summary'] });
  // @ts-expect-error Unselected computed fields are absent from the result.
  selected.computed?.['conversations.summary'];
  // @ts-expect-error Unconfigured namespaces are absent from typed snapshots.
  light.issue.fields.external;
  // @ts-expect-error Label values in typed snapshots are strings.
  light.issue.fields.labels?.values.push(1);
}

export async function coreTrackerTypes(storage: StoragePlugin, workflow: Workflow) {
  const tracker = await createTracker({ storage, workflow });
  const configured = await createTracker(defineConfig({ storage, workflow }));
  const explicit = await createTracker({ storage, workflow, plugins: [] });

  const created = await tracker.execute('issues.create', { title: 'Search', author: 'human' });
  expectExact<typeof created.data, { id: string }>(true);
  await configured.execute('issues.transition', { id: created.data.id, status: 'done' });
  await explicit.execute('issues.update', { id: created.data.id, changes: { body: 'Details' } });

  // @ts-expect-error Core commands still enforce their input contracts.
  await tracker.execute('issues.create', { title: 'Missing an author' });
  // @ts-expect-error Omitting plugins leaves only core command names.
  await tracker.execute('attachments.list', { issueId: created.data.id });
  // @ts-expect-error Omitting plugins leaves no computed fields.
  await tracker.getIssue(created.data.id, { computed: ['attachments.summary'] });
  // @ts-expect-error The same default applies through defineConfig.
  await configured.execute('labels.add', { issueId: created.data.id, label: 'bug' });
  // @ts-expect-error An explicit empty plugin list has no plugin commands.
  await explicit.execute('labels.add', { issueId: created.data.id, label: 'bug' });
}
