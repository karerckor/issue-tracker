# Config templates

Every template below has been run against the built package: `npm install -D` of a tarball, then `issues describe`, `issues create`, `issues transition`, and invalid-transition checks.

Rules that apply to all templates:

- One config file per directory: `issues.config.json`, `.ts`, or `.js`. Two files make every command fail with `InvalidConfig: Multiple config files found`.
- The config is a startup snapshot for the MCP server. Restart the server after any change.
- Config paths are resolved relative to the config file. The storage directory is relative to the config file's directory.

## JSON: default workflow plus plugins

Use when the default statuses (`todo`, `in-progress`, `done`) are fine. Plugins are declared by module path with optional `options`.

```json
{
  "storage": {
    "use": "@karerckor-dev/issue-tracker/storage-json",
    "options": { "directory": ".issues" }
  },
  "plugins": [
    { "use": "@karerckor-dev/issue-tracker/plugins/default-statuses" },
    { "use": "@karerckor-dev/issue-tracker/plugins/labels", "options": { "values": ["bug", "docs", "feature"] } },
    { "use": "@karerckor-dev/issue-tracker/plugins/conversations" },
    { "use": "@karerckor-dev/issue-tracker/plugins/attachments" }
  ]
}
```

Drop any plugin the user declined. `default-statuses` is the workflow. Without it, or any other workflow plugin, there is no workflow.

`npx --no-install issues init` writes the first two entries (storage and `default-statuses`) for you. Add the others by hand.

## TypeScript: custom workflow

Use when the interview produced custom statuses or transitions. A custom workflow is a plugin with a `workflow` field, so it needs code. Plugin imports come from `@karerckor-dev/issue-tracker/plugin` (singular). Config helpers come from `@karerckor-dev/issue-tracker/config`. This split matters: importing `definePlugin` from `/config` fails with `Could not load the config file`.

```ts
import { defineConfig } from '@karerckor-dev/issue-tracker/config';
import { definePlugin } from '@karerckor-dev/issue-tracker/plugin';
import { attachments } from '@karerckor-dev/issue-tracker/plugins/attachments';
import { conversations } from '@karerckor-dev/issue-tracker/plugins/conversations';
import { labels } from '@karerckor-dev/issue-tracker/plugins/labels';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';

const workflow = definePlugin({
  id: 'project-workflow',
  version: '1.0.0',
  dataVersion: 1,
  workflow: {
    initial: 'backlog',
    states: ['backlog', 'todo', 'in-progress', 'review', 'done'],
    transitions: [
      ['backlog', 'todo'],
      ['todo', 'in-progress'],
      ['in-progress', 'review'],
      ['review', 'in-progress'],
      ['review', 'done'],
      ['done', 'todo'],
    ],
  },
});

export default defineConfig({
  storage: jsonStorage({ directory: '.issues' }),
  plugins: [workflow, labels({ values: ['bug', 'docs', 'feature'] }), conversations(), attachments()],
});
```

Notes:

- Exactly one workflow plugin is allowed. Combining `defaultStatuses()` with a custom workflow fails with `InvalidConfig: Exactly one workflow is required`. Remove `default-statuses` when using a custom workflow.
- Each transition is a `[from, to]` pair. Only listed edges are allowed, so `todo → done` fails with `TransitionNotAllowed`.
- The store directory is created on the first data operation, not by `describe`.
- A TypeScript config is loaded with jiti, so the imports above work without a build step.

## Storage directory

Default: `.issues`. The store is a single `snapshot.json` inside it. Set a custom directory with `storage.options.directory` in JSON or `jsonStorage({ directory })` in TypeScript. Keep it relative. Add the directory to `.gitignore` when the store is local only.

## Renaming statuses of an existing store

Changing the workflow in the config is not enough. Every data operation then fails with `WorkflowChangeRequired` until the workflow is applied. Apply it in this order:

1. Confirm the status map with the user. Every status removed from the workflow that an issue still uses must map to a status that exists in the new workflow.
2. Update the config (rename or remove the states, update the transitions).
3. Apply the change:

   ```sh
   npx --no-install issues workflow --input '{"statusMap":{"in-progress":"doing"}}'
   ```

   The result is `{"schemaEpoch": N}`. Issues move to their new status.
4. Verify with `npx --no-install issues list`.

Adding states without removing any needs no map. Use `--input '{}'`. Verified: after adding `review`, `issues workflow --input '{}'` cleared the `WorkflowChangeRequired` error.

`issues workflow` changes data. Run it only with the user's confirmation.

## Plugin options reference

| Plugin | Import | Options |
| --- | --- | --- |
| Default statuses | `@karerckor-dev/issue-tracker/plugins/default-statuses` | none (fixed `todo`, `in-progress`, `done`) |
| Labels | `@karerckor-dev/issue-tracker/plugins/labels` | `values`: array of allowed label strings |
| Conversations | `@karerckor-dev/issue-tracker/plugins/conversations` | none |
| Attachments | `@karerckor-dev/issue-tracker/plugins/attachments` | none |

If a command fails with `MigrationRequired`, the stored data is behind the plugin's data version. Run `npx --no-install issues migrate` only after the user agrees, because it changes stored data.
