import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTracker } from '@karerckor-dev/issue-tracker';
import { conversations } from '@karerckor-dev/issue-tracker/plugins/conversations';
import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses';
import { labels } from '@karerckor-dev/issue-tracker/plugins/labels';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';

const directory = await mkdtemp(join(tmpdir(), 'issue-tracker-'));

try {
  const tracker = await createTracker({
    storage: jsonStorage({ directory }),
    plugins: [defaultStatuses(), labels({ values: ['docs'] }), conversations()],
  });

  try {
    const {
      data: { id },
    } = await tracker.execute('issues.create', {
      title: 'Document the release',
      author: 'alex',
    });
    await tracker.execute('labels.add', { issueId: id, label: 'docs' });

    const { revision } = await tracker.getIssue(id);
    await tracker.execute('issues.transition', {
      id,
      status: 'in-progress',
      expectedRevision: revision,
    });

    const {
      data: { id: threadId },
    } = await tracker.execute('conversations.createThread', { issueId: id });
    await tracker.execute('conversations.addMessage', {
      threadId,
      author: 'alex',
      body: 'The first draft is ready.',
    });

    const snapshot = await tracker.getIssue(id, { computed: ['conversations.summary'] });
    console.log(JSON.stringify(snapshot, null, 2));
  } finally {
    await tracker.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
