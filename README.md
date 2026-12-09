# Issue Tracker

`@karerckor-dev/issue-tracker` is an extensible issue-tracking library for Node.js 22+ and ESM. It provides issue commands, workflow and relationship validation, a TypeScript plugin SDK, and a local JSON storage adapter.

See [Releases](https://github.com/karerckor/issue-tracker/blob/main/docs/releases.md) for CI, version tags, changelog generation and npm publishing.

CLI and MCP stdio executables are included. Git synchronization, production database adapters, and a web UI remain outside the current scope.

## Get started

Install the package from npm:

```sh
npm install @karerckor-dev/issue-tracker
```

From a source checkout, install the development dependencies, build the package, and run the example. It uses public package exports and cleans up its temporary store.

```sh
npm ci
npm run build
node examples/quickstart.mjs
```

In an application, pass a storage plugin and a workflow to `createTracker`. Set `workflow` explicitly or use a plugin such as `defaultStatuses()` to supply it.

```js
import { createTracker } from '@karerckor-dev/issue-tracker';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';
import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses';

const tracker = await createTracker({
  storage: jsonStorage({ directory: './.issues' }),
  plugins: [defaultStatuses()],
});

try {
  const {
    data: { id },
  } = await tracker.execute('issues.create', {
    title: 'Document the release',
    author: 'alex',
  });
  const { revision } = await tracker.getIssue(id);
  await tracker.execute('issues.transition', {
    id,
    status: 'in-progress',
    expectedRevision: revision,
  });
} finally {
  await tracker.close();
}
```

## CLI

The package provides two executables, `issues` and `issues-mcp`. For temporary use, specify the package and the executable explicitly:

```sh
npx --yes --package=@karerckor-dev/issue-tracker issues --cwd /path/to/project init
pnpx --package=@karerckor-dev/issue-tracker issues --cwd /path/to/project list
```

`pnpx` is an alias for [`pnpm dlx`](https://pnpm.io/10.x/cli/dlx), whose `--package` option selects the package to install before running the named executable.

A local installation adds both executables to npm's `.bin`. From a built source checkout the same executables live in `./.bin/`:

```sh
npm run build
./.bin/issues --cwd /path/to/project init
./.bin/issues --cwd /path/to/project create --id demo --title 'First task' --author igor
./.bin/issues --cwd /path/to/project get demo
```

After installing the package locally or globally, use `issues` through your package scripts, `npm exec`, or the executable on your PATH. A global or temporary install works without adding the package to the target project. Project-local package versions take precedence over the built-in fallback. Third-party plugins still need to be resolvable from their project.

The fallback covers this package's public exports in config entries, directly loaded local descriptor factories, and transformed TypeScript modules. Native JavaScript dependencies imported by those files use ordinary Node resolution and need their dependencies installed locally. Modules that resolve normally retain native evaluation and active Node export conditions.

`--cwd DIR` selects an existing project directory. `--config FILE` overrides config discovery and is resolved relative to that directory. Otherwise discovery uses the closest `issues.config.json`, `.js`, or `.ts` in that directory or its parents. `init` creates a JSON configuration with JSON storage and default statuses and never overwrites an existing configuration.

```sh
issues --help
issues --version
issues plugins
issues commands
issues help issues.create
issues schema
issues describe

issues create --title 'Ship search' --body 'Search by title' --author igor
issues update --id demo --changes '{"title":"Updated title"}'
issues transition --id demo --status in-progress
issues list --input '{"where":[{"field":"status","op":"eq","value":"in-progress"}]}'

# With the attachments plugin configured:
issues attachments.add --issueId demo --author igor --alt 'Specification' --url https://example.test/spec
issues get demo --computed attachments.summary
```

Any configured command is callable as `issues exec NAME` or `issues NAME`. Core aliases `create`, `update`, `transition`, `link`, and `unlink` map to `issues.*`. Use schema property names exactly for flags. Unambiguous string flags preserve text; other values use their JSON types. Complex schemas and arbitrary JSON inputs use one explicit input source:

```sh
issues exec issues.create --input '{"title":"From JSON","author":"igor"}'
issues exec issues.create --input-file task.json
printf '%s' '{"title":"From stdin","author":"igor"}' | issues exec issues.create --stdin
```

Do not mix JSON input sources and property flags. Relative input files use the selected working directory. `issues get -- --example` reads an ID beginning with `--`; computed options may appear before the delimiter. `--actor NAME` sets call context and does not supply an issue's author.

Data and metadata commands emit one JSON result on stdout; diagnostics and JSON errors go to stderr. Help and version are text. Exit codes are 0 for success, 1 for domain/configuration errors, 2 for usage/input errors, and 130 for cancellation. A command that already returned success keeps its receipt and exit 0 if interrupted during after-commit work or cleanup. Failed actions may retain earlier writes; inspect their partial receipts.

Metadata commands validate configuration without opening storage. Unknown commands, flags, computed names, query fields and malformed cursors are rejected before data initialization. Administration is explicit:

```sh
issues migrate
issues workflow --input '{"statusMap":{"old":"todo"}}'
```

## MCP server

`issues-mcp` is a separate stdio executable for one configured project:

```sh
./.bin/issues-mcp --cwd /path/to/project
# Or after npm installation:
issues-mcp --cwd /path/to/project --config issues.config.ts
```

For clients using a `mcpServers` configuration, see [examples/mcp.config.json](examples/mcp.config.json). Replace the executable and project paths with absolute paths. Build the checkout before launching its `.bin` script. The MCP client owns stdin/stdout; use stderr for diagnostics. Both executables redirect the global console and named `node:console` methods to stderr.

The server exposes:

- `tracker_describe`: plugins, commands, schemas, collections, workflow and the original-command-to-MCP-name mapping.
- `tracker_get_issue`: `{ "id": "demo" }` for a light snapshot, optionally `"computed": ["attachments.summary"]`.
- `tracker_list_issues`: the portable query object as its arguments.
- `tracker_execute`: `{ "name": "plugin.command", "input": ... }` for any configured command.
- An individual MCP tool for every core/plugin command, with its input schema, description and read-only annotation.

Safe, explicitly closed object schemas accept direct tool arguments. Other schemas use `{ "input": ... }`, preserving non-object values, references and prototype-like JSON keys. Inspect the advertised schema or use the generic execute tool. Long or unsupported names receive deterministic hash names; discovery includes their mapping. Results retain the core `{ data, changedIssues, warnings }` envelope in text and structured content.

Five JSON resources describe the running configuration:

```text
issues://tracker/metadata
issues://tracker/schema
issues://tracker/plugins
issues://tracker/commands
issues://tracker/workflow
```

The schema view includes core issue/snapshot schemas, separate plugin field schemas, required namespaces and computed-field definitions. Plugin options, workflow private settings and collection implementation options are excluded; schema documents themselves are public. Discovery does not initialize storage and remains available before migrations. Data operations open the configured tracker lazily. Computed fields run only when explicitly selected for one issue.

Configuration and plugin definitions are a startup snapshot. Restart the server after changing them. Cancellation is forwarded to core, and shutdown drains active requests and closes the tracker. The server does not automatically migrate data or retry writes. HTTP transport is outside this implementation.

Programmatic adapters are available from `@karerckor-dev/issue-tracker/cli`, `/mcp`, and `/discovery`; importing the core entry does not start either executable or an MCP transport.

## Agent skills

The `skills/` directory contains two [vercel-labs/skills](https://github.com/vercel-labs/skills) skills for coding agents:

- `issues-setup`: installs the package into a project, interviews you about statuses, plugins, storage and MCP, writes the config, and registers `issues-mcp`.
- `issues-tracker`: day-to-day work with a configured tracker (create, list, transition, link, labels, threads, attachments), including revision-safe updates.

Install from GitHub:

```sh
npx skills add karerckor/issue-tracker --skill issues-setup --skill issues-tracker -a claude-code
```

For a local checkout, replace `karerckor/issue-tracker` with its absolute path.

## Issues and queries

| Command                         | Input                                                                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `issues.create`                 | `title`, `author`, and optional `id`, `body`, `status`, relations, and plugin `fields`. Status defaults to the workflow's initial state. |
| `issues.update`                 | `id` and `changes` containing any of `title`, `body`, and `fields`. Updates merge plugin field properties into their namespaces.         |
| `issues.transition`             | `id` and `status`. Changes must follow the configured workflow edges.                                                                    |
| `issues.link` / `issues.unlink` | `id`, `relation`, and `target` issue ID.                                                                                                 |

`related` is symmetric and updates both issues atomically. `blockers` and `subtasks` are directed from the source to the target, and each graph must remain acyclic. Both endpoints must exist and differ.

`getIssue(id)` returns `{ issue, revision }`. Updates, transitions, links, and unlinks accept `expectedRevision` for optimistic concurrency. A stale revision raises `TrackerError` with code `Conflict`. A successful command returns `{ data, changedIssues, warnings }`. The core commands return `{ id }` as `data`, and `changedIssues` contains IDs and revisions of issues that changed. Issue revisions track changes to the issue document itself. Plugin collections use independent record revisions.

`listIssues({ where, orderBy, limit, cursor })` returns `{ items, cursor? }`. Use `eq` and `in` for scalar fields and `contains` for scalar array membership. Fields can use dotted paths such as `fields.labels.values`. Pass the returned cursor with the same filters and sort to read the next page. Use `describe()` to inspect the available commands, their schemas, the workflow, and the active plugin fields.

## Configuration files

`loadConfig()` from `@karerckor-dev/issue-tracker/config` searches upward from `cwd` for `issues.config.json`, `issues.config.js`, or `issues.config.ts`. If the nearest directory has multiple matching files, specify one with `loadConfig({ path, cwd })`. Relative module paths and the storage base directory are anchored to the config file. For a programmatic config, the base directory defaults to `process.cwd()` and can be set with `baseDirectory`.

JavaScript and TypeScript configs default-export a config object with instantiated storage and plugins. The optional `defineConfig` helper preserves TypeScript inference when you import the configuration directly. See [examples/issues.config.ts](examples/issues.config.ts).

JSON represents storage and plugins with `{ "use": "module-specifier", "options": {} }` descriptors. Each module must default-export a factory receiving the JSON options object, which defaults to `{}`. `use` can name an installed module or a local path. Load configurations and modules you trust because the loader executes their code.

```json
{
  "storage": {
    "use": "@karerckor-dev/issue-tracker/storage-json",
    "options": { "directory": ".issues" }
  },
  "plugins": [
    { "use": "@karerckor-dev/issue-tracker/plugins/default-statuses" },
    {
      "use": "@karerckor-dev/issue-tracker/plugins/labels",
      "options": { "values": ["bug", "docs"] }
    }
  ]
}
```

```js
import { createTracker } from '@karerckor-dev/issue-tracker';
import { loadConfig } from '@karerckor-dev/issue-tracker/config';

const tracker = await createTracker(await loadConfig());
await tracker.close();
```

## Plugins

Schemas use JSON Schema Draft-07. Format annotations are not assertions; use a pattern or a validation hook for domain-specific formats. `schema<T>()` carries the declared TypeScript type alongside the runtime schema.

The bundled plugins can be imported individually from `@karerckor-dev/issue-tracker/plugins/<name>`.

| Plugin             | Provides                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-statuses` | A workflow with `todo`, `in-progress`, and `done` states.                                                                                                                 |
| `labels`           | An allowed label list, the `fields.labels.values` issue field, and `labels.add` / `labels.remove`.                                                                        |
| `attachments`      | Local path or HTTP(S) URL metadata, `attachments.add` / `attachments.remove` / `attachments.list`, and `attachments.summary`. Attachment bytes are managed by the caller. |
| `conversations`    | Thread and message collections, commands to create and list threads and to add, edit, remove, and list messages, and `conversations.summary`.                             |

A custom plugin can add an issue namespace, own collections, and register commands. Declare any cross-plugin read or command access with `dependencies` and a semver range. A plugin writes its own collections and issue namespace. Pass the plugin definitions directly to `createTracker` to infer command names, inputs and outputs, issue field types, and selected computed values at compile time. `schema<T>()` pairs those types with JSON Schemas for runtime validation.

```ts
import { defineCommand, definePlugin, schema } from '@karerckor-dev/issue-tracker/plugin';

type Estimate = { points: number };
type SetEstimate = Estimate & { issueId: string };
const points = { type: 'integer', minimum: 0 };
const issueId = { type: 'string', minLength: 1 };
const input = schema<SetEstimate>({
  type: 'object',
  properties: { issueId, points },
  required: ['issueId', 'points'],
  additionalProperties: false,
});

export const estimates = definePlugin({
  id: 'estimates',
  version: '1.0.0',
  dataVersion: 1,
  fields: schema<Estimate>({
    type: 'object',
    properties: { points },
    required: ['points'],
    additionalProperties: false,
  }),
  collections: {
    history: {
      schema: schema<SetEstimate & { id: string }>({
        type: 'object',
        properties: { id: { type: 'string' }, issueId, points },
        required: ['id', 'issueId', 'points'],
        additionalProperties: false,
      }),
      indexes: [{ fields: ['issueId'] }],
    },
  },
  commands: {
    set: defineCommand({
      mode: 'write',
      input,
      output: input,
      async handler(input, { issues, records, newId }) {
        await issues.update({
          id: input.issueId,
          changes: { fields: { estimates: { points: input.points } } },
        });
        await records.insert('history', { id: newId(), ...input });
        return input;
      },
    }),
  },
});
```

With `estimates` installed, `tracker.execute('estimates.set', { issueId, points: 3 })` updates the issue and adds a history record in the same transaction. The collection's qualified name is `estimates/history`.

### Commands, hooks, and computed fields

- **Read commands** read issues and records through a snapshot transaction. Their results have empty `changedIssues` and `warnings` arrays.
- **Write commands** stage all changes in one transaction. Schema, workflow, relation, hook, or result validation failures roll back the transaction. Keep external effects out of the transaction.
- **Action commands** run outside a write transaction and can perform external work and invoke read or write commands via `context.execute()`. Await one outstanding child call at a time. Each child write commits independently. If the action fails afterward, `ActionFailed` includes partial receipts in `error.details.receipts`, and earlier commits remain.

Prepare hooks see staged mutations and can return a permitted patch. An issue patch can change title, body, status, and the hook owner's fields. A deletion can be rejected but has no record to patch. Final validation still applies. Validate hooks get the final changes and a read-only context and can reject the transaction. If a record changes more than once, its final `causes` list retains every mutation for hook subscription matching. After-commit hooks run after a changed transaction commits and report failures as warnings on the successful command result. After-commit notifications are best effort.

Register a computed field with `defineComputed` and request it explicitly, for example `tracker.getIssue(id, { computed: ['conversations.summary'] })`. Its value appears under that qualified key in the `computed` object. Lightweight `getIssue(id)`, `listIssues()`, and SDK issue reads skip computed work. Use stored fields for portable filtering and sorting.

## Schema and workflow changes

Plugin `version` governs code compatibility. Integer `dataVersion` governs the persisted schema. `fieldsRequired` defaults to `false`, so a schema's inner `required` properties apply only when its plugin namespace is present. With `fieldsRequired: true`, the tracker also validates a missing namespace as an empty object.

Use the exported `migrate(config)` before opening a tracker with newer plugin data versions. Installing a plugin with `fieldsRequired: true` into a store that already contains issues requires an explicit migration starting at `from: 0` to backfill those issues. Define each step with `from`, `to`, and `migrate(context)`. Use `context.issues.setFields(id, fields)` to populate the plugin's namespace, or `setFields(id, null)` to remove it explicitly when dropping the contribution. Each intermediate step also needs a `schema` describing the target version's fields and collections. Steps commit independently, so retrying after a failed step resumes from the most recent committed version.

Use `reconfigureWorkflow(config, { statusMap })` to apply a workflow change. For each status that the new workflow removes and that an issue still uses, provide a mapping to a valid new status. The operation applies the status changes and replaces the workflow atomically. Reopen tracker instances after a schema or workflow change. Existing instances reject operations against a changed schema with `SchemaChanged`.

Disabling a plugin hides its fields, commands, and computed values while preserving its registered schema and data. Re-enabling it checks the saved data version. Creating an issue with the plugin disabled can still use stored JSON defaults, and fails validation if required fields cannot be populated.

## Storage adapters

Use the public contracts in `@karerckor-dev/issue-tracker/storage` to implement a `StoragePlugin`. Its `open({ baseDirectory })` returns a connection with callback-scoped `read`, `write`, and exclusive `maintenance` operations and a `close` method. An adapter provides consistent read snapshots and atomic write transactions over the registry and collections. It enforces revision checks, unique indexes, and the portable query contract. Nonunique indexes are performance hints. The public storage module includes transaction and query helpers for snapshot-style adapters.

The JSON adapter is intended for small stores on a local filesystem. It takes an interprocess lock for writes and maintenance, then writes a new snapshot and publishes it with an atomic rename. Readers see complete snapshots, and maintenance can return `StorageBusy`. Snapshot corruption surfaces as a storage error. This design guards against a partially published commit when a process exits. Power-loss durability and network-filesystem behavior are outside its guarantees.

Lock acquisition waits up to `lockTimeoutMs` (5 seconds by default). A crash or failed lock cleanup can leave subsequent operations reporting `StorageBusy` even after a snapshot was published successfully. Call `recoverJsonStorageLock({ directory })` with the resolved store directory to recover a lock whose owning process is confirmed dead on the same host.

## License

[MIT](LICENSE)
