# Command reference

Input properties are the names used as CLI flags (`--title`, `--expectedRevision`, ...) or as keys in a JSON input (`--input`, `--input-file`, `--stdin`). Property names are case-sensitive. Required properties are marked **req**. The listing below comes from `issues commands` on a project with the default statuses and the labels, attachments and conversations plugins. Run `issues commands` in your project to confirm.

Input sources: pass properties as flags, or use exactly one of `--input JSON`, `--input-file FILE`, or `--stdin`. Do not mix a JSON source with property flags.

## Core issue commands

| Command | Mode | Inputs | Notes |
| --- | --- | --- | --- |
| `issues.create` (alias `create`) | write | **req** `title`, **req** `author`; optional `id`, `body`, `status`, `related`, `blockers`, `subtasks`, `fields` | Status defaults to the workflow's initial state. Relations are arrays of issue IDs. |
| `issues.update` (alias `update`) | write | **req** `id`, **req** `changes`; optional `expectedRevision` | `changes` may contain `title`, `body`, `fields`. Plugin fields merge into their namespace. |
| `issues.transition` (alias `transition`) | write | **req** `id`, **req** `status`; optional `expectedRevision` | The move must follow a workflow edge. |
| `issues.link` (alias `link`) | write | **req** `id`, **req** `target`, **req** `relation`; optional `expectedRevision` | `relation` is `related`, `blockers`, or `subtasks`. |
| `issues.unlink` (alias `unlink`) | write | **req** `id`, **req** `target`, **req** `relation`; optional `expectedRevision` | Same as link, removing the relation. |

Relation semantics:

- `related` is symmetric and updates both issues in one transaction.
- `blockers` and `subtasks` are directed from the source (`id`) to the target. Each graph must stay acyclic (`RelationCycle`).
- Both issues must exist and must be different.

`issues get ID` (the CLI verb, not a command name) returns `{ issue, revision }`. Add `--computed FIELD[,FIELD]` to request computed fields such as `attachments.summary`. The verb accepts `--` before an ID that starts with a dash: `issues get -- --example`.

## Labels plugin (`labels`)

Available when `labels` is in the config. The allowed values are set in the config (`labels({ values: [...] })`).

| Command | Mode | Inputs |
| --- | --- | --- |
| `labels.add` | write | **req** `issueId`, **req** `label` |
| `labels.remove` | write | **req** `issueId`, **req** `label` |

Adding an already-assigned label or removing an unassigned one is a no-op. A label that is not in the allowed list fails with `ValidationError` (exit 1).

## Attachments plugin (`attachments`)

Stores metadata only. The bytes of a local file or URL are managed by the caller.

| Command | Mode | Inputs |
| --- | --- | --- |
| `attachments.add` | write | **req** `issueId`, **req** `author`, **req** `alt`; `url` or `path` |
| `attachments.remove` | write | **req** `id` (attachment ID) |
| `attachments.list` | read | **req** `issueId`; optional `limit`, `cursor` |

`path` is a local file path and `url` is an HTTP(S) URL. Give one of them. `attachments.add` returns the new attachment ID in `data.id`. `attachments.list` returns `data.items`, each with `id`, `issueId`, `author`, `alt`, and `url` or `path`. The issue-level summary is `issues get ID --computed attachments.summary`, which returns `{ "count": N }`.

## Conversations plugin (`conversations`)

Threads belong to an issue. Messages belong to a thread.

| Command | Mode | Inputs |
| --- | --- | --- |
| `conversations.createThread` | write | **req** `issueId` |
| `conversations.listThreads` | read | **req** `issueId`; optional `limit`, `cursor` |
| `conversations.addMessage` | write | **req** `threadId`, **req** `author`, **req** `body` |
| `conversations.editMessage` | write | **req** `id` (message ID), **req** `body` |
| `conversations.removeMessage` | write | **req** `id` (message ID) |
| `conversations.listMessages` | read | **req** `threadId`; optional `limit`, `cursor` |

`createThread` and `addMessage` return the new ID in `data.id`. `listMessages` returns `data.items`, each with `id`, `threadId`, `author`, `body`, and `createdAt`.

## Query objects (`issues list --input`, `tracker_list_issues`)

```json
{
  "where": [{ "field": "status", "op": "in", "value": ["todo", "in-progress"] }],
  "orderBy": [{ "field": "title", "direction": "asc" }],
  "limit": 20,
  "cursor": "..."
}
```

- `where`: list of predicates. Operators: `eq` and `in` for scalar fields; `contains` for scalar array membership, for example `{"field":"fields.labels.values","op":"contains","value":"bug"}`. Dotted paths reach plugin fields.
- `orderBy`: list of `{ field, direction }`. `direction` is `asc` (default) or `desc`. Results always end with `id` ascending for a stable order.
- `limit`: page size.
- `cursor`: returned by the previous page. Use it with the same `where` and `orderBy`. A changed query with an old cursor is rejected.

`issues list` with no input returns all issues. Use `issues describe` to see the query fields the project supports.

## Administrative commands

| Command | Effect |
| --- | --- |
| `issues init [--storage-dir DIR]` | Writes `issues.config.json` with JSON storage and default statuses. Never overwrites. |
| `issues migrate` | Runs stored-data migrations required by plugin changes. Changes data. Confirm first. |
| `issues workflow --input '{"statusMap":{"old":"new"}}'` | Applies a workflow change from config and maps removed statuses. Changes data. Confirm first. `--input '{}'` is enough when only states were added. |
| `issues describe`, `plugins`, `schema`, `commands [NAME]`, `help [NAME]`, `--version`, `--help` | Read configuration only. They do not open the store. |

## Error codes

Each failure prints `{ "code", "message", "details" }` on stderr.

| Code | Exit | Meaning and fix |
| --- | --- | --- |
| `Conflict` | 1 | `expectedRevision` is stale. Re-read with `get`, then reapply the change if still needed. |
| `TransitionNotAllowed` | 1 | No workflow edge from the current status to the target. Show the user the allowed moves from `describe`. |
| `ValidationError` | 1 or 2 | Domain validation (unknown status, label not allowed, relation rule) is exit 1. Input failing its schema, such as a missing required flag, is exit 2. Read `details.errors` for the path. |
| `IssueNotFound` | 1 | No issue with that ID. Check the ID with `list`. |
| `RecordNotFound` | 1 | No plugin record (attachment, message) with that ID. |
| `RelationCycle` | 1 | `blockers` or `subtasks` would form a cycle. |
| `StorageBusy` | 1 | Another process holds the store lock. Retry once after a short wait. |
| `StorageError` | 1 | The store could not be read or written, or its snapshot is corrupt. Report it; do not repair files by hand. |
| `WorkflowChangeRequired` | 1 | The config workflow changed. Run `issues workflow` after the user confirms the status map. |
| `MigrationRequired` / `SchemaChanged` | 1 | Stored data needs `issues migrate`, or the running process uses an old schema. Confirm the migration, then retry. |
| `ConfigNotFound` / `InvalidConfig` / `ReadOnly` | 1 | Config missing or invalid, or the store is read-only. See `issues-setup`. |
| `UnknownCommand` | 2 | The command name does not exist. Run `issues commands`. |
| `UnknownComputedField` | 2 | The `--computed` name is not registered. Run `issues describe`. |
| `Aborted` | 130 | The command was interrupted. A command that already committed keeps its receipt. |

Partial-write note: a command that fails midway may leave earlier writes in place. The core commands are atomic per command, but a plugin action can make several child calls. Inspect `changedIssues` and the issue before retrying.

## Quick checks

```sh
npx --no-install issues describe                 # workflow, plugins, fields
npx --no-install issues commands                 # all commands
npx --no-install issues help issues.transition   # exact input schema
npx --no-install issues get ID                   # revision and state
```
