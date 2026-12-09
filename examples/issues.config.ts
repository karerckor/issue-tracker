import { defineConfig } from '@karerckor-dev/issue-tracker/config';
import { attachments } from '@karerckor-dev/issue-tracker/plugins/attachments';
import { conversations } from '@karerckor-dev/issue-tracker/plugins/conversations';
import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses';
import { labels } from '@karerckor-dev/issue-tracker/plugins/labels';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';

export default defineConfig({
  storage: jsonStorage({ directory: '.issues' }),
  plugins: [defaultStatuses(), labels({ values: ['bug', 'docs'] }), attachments(), conversations()],
});
