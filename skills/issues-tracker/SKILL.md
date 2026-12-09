---
name: issues-tracker
description: Day-to-day work with an issue tracker that is already set up in a project (the `issues` CLI and `issues-mcp` MCP server from @karerckor-dev/issue-tracker, configured by issues.config.json or .ts, data in .issues/). Use whenever the user asks to create, find, list, view, update, move, transition, close, reopen, link, block, or label issues or tasks, add a comment or thread, attach a file or URL to an issue, check what is in the backlog, todo, or in-progress, or mentions `issues` commands, `tracker_*` MCP tools, or the project's issue store. Also use before any write to the tracker so statuses, labels, the author rule, and optimistic-concurrency revisions are respected. If no tracker is set up yet, use the issues-setup skill instead.
---

# Working with the project's issue tracker

The tracker is local and file-based. Each command reads the project's config, opens the store, performs one operation, and prints JSON. Writes are atomic per command. Every issue carries a `revision` that increments on change, and writes can require the revision they expect.

Run the CLI as `npx --no-install issues ...` from the project root. If the user has a global install, `issues ...` also works. If MCP tools named `tracker_*` or `issues.*` are available, they do the same operations; use them when they are the only option, and the CLI otherwise.

## Before you act

1. **Confirm a tracker exists.** Look for `issues.config.json`, `issues.config.ts`, or `issues.config.js` in the project root, or the store directory `.issues/`. If none exists, stop and use the `issues-setup` skill.
2. **Read the workflow.** Run `npx --no-install issues describe` (or `tracker_describe`). Take the valid statuses, the transitions, the active plugins, and the input schemas from its output. Do not guess status names or flags.
3. **Read a command's exact input** when unsure: `npx --no-install issues help <command>`, for example `issues help issues.update`. Flags follow the schema property names exactly.

## Rules that prevent damage

- **Author on every create.** `--author` is required. Use the name the user gave you in this session. If you do not know it, ask once. Do not invent one. `--actor` only sets call context for the run and does not fill in `author`.
- **Only valid statuses.** Use the workflow's state names. If a transition is rejected with `TransitionNotAllowed`, tell the user the current status and the allowed next states from `describe`, then ask before changing the workflow or picking a different path.
- **Pass the revision on every change to an existing issue.** Read the issue with `get` (it returns `revision`), then pass `--expectedRevision <revision>` to `update`, `transition`, `link`, or `unlink`. If the result is `Conflict` (stale revision), read the issue again, check whether the newer version still needs your change, and reapply it only if it does. Tell the user when the newer version differs from what they expected.
- **No delete command exists.** Closing work means transitioning to the final state (usually `done`). If the user asks to delete an issue, explain that the CLI cannot do it and ask how they want to proceed.
- **Administrative commands change data.** `issues migrate` and `issues workflow` alter stored data or the workflow. Run them only after the user confirms the exact command and its effect.
- **Long or quoted text goes through a file or stdin.** Use `--input-file` or `--stdin` with a JSON object when the body contains quotes, newlines, or shell characters. Use plain flags for short values.
- **Lock contention is temporary.** `StorageBusy` means another process holds the store lock. Wait a second and retry once. Do not run `recoverJsonStorageLock` on your own. It is only safe when the owning process is confirmed dead, so ask the user.
- **Read the warnings.** A successful write can still return `warnings`. Show them to the user.

## Reading output

- stdout: one JSON object. Writes return `data`, `changedIssues` (IDs and new revisions), and `warnings`. `issues get` returns `issue` and `revision` at the top level. `issues list` returns `items` at the top level with an optional `cursor`. Plugin list commands (`attachments.list`, `conversations.list*`) return `data.items`. `attachments.add` and `conversations.createThread` / `addMessage` return the new ID in `data.id`.
- stderr: a JSON error with `code`, `message`, and `details`. Example: `{"code":"Conflict","message":"Stale issue revision","details":{"id":"..."}}`.
- Exit codes: `0` success. `1` a domain error about the current state: `Conflict`, `TransitionNotAllowed`, `IssueNotFound`, `RecordNotFound`, a label that is not in the allowed list. `2` an input or usage error: missing required property, input that fails its schema, unknown computed field, malformed flags. `130` cancelled.

## Common operations

Replace `ID` with the issue ID. Examples assume the default statuses and the labels and conversations plugins. Check `describe` for the actual set in this project.

```sh
# Create (author is required; body and status are optional)
npx --no-install issues create --title 'Ship search' --body 'Search by title' --author igor

# Read one issue (add --computed attachments.summary when the attachments plugin is installed)
npx --no-install issues get ID

# List open work, sorted by title, first 20 results
npx --no-install issues list --input '{"where":[{"field":"status","op":"in","value":["todo","in-progress"]}],"orderBy":[{"field":"title","direction":"asc"}],"limit":20}'

# Update fields (changes accepts title, body, and plugin fields)
npx --no-install issues update --id ID --expectedRevision 3 --changes '{"title":"Ship search v2"}'

# Move through the workflow
npx --no-install issues transition --id ID --expectedRevision 3 --status in-progress

# Relations: related (symmetric), blockers and subtasks (directed, acyclic)
npx --no-install issues link --id ID --target OTHER_ID --relation blockers --expectedRevision 4
npx --no-install issues unlink --id ID --target OTHER_ID --relation blockers --expectedRevision 5
```

Query operators: `eq` and `in` for scalar fields, `contains` for array membership (for example `fields.labels.values`). Sort with `orderBy` entries that have `field` and `direction` (`asc` or `desc`). For the next page, pass the returned `cursor` with the same `where` and `orderBy`.

Plugin commands, when the plugin is configured:

```sh
# Labels (only values declared in the labels plugin are accepted)
npx --no-install issues labels.add --issueId ID --label bug
npx --no-install issues labels.remove --issueId ID --label bug

# Attachments: a local path or an HTTP(S) URL, with alt text
npx --no-install issues attachments.add --issueId ID --author igor --alt 'Spec' --url https://example.test/spec
npx --no-install issues attachments.list --issueId ID
npx --no-install issues attachments.remove --id ATTACHMENT_ID

# Threads and messages
npx --no-install issues conversations.createThread --issueId ID
npx --no-install issues conversations.listThreads --issueId ID
npx --no-install issues conversations.addMessage --threadId THREAD_ID --author igor --body 'Looks good'
npx --no-install issues conversations.listMessages --threadId THREAD_ID
npx --no-install issues conversations.editMessage --id MESSAGE_ID --body 'Updated text'
npx --no-install issues conversations.removeMessage --id MESSAGE_ID
```

Use `issues commands` to list every available command, including any plugin commands that this project's config adds.

## Using MCP instead of the CLI

With `issues-mcp` connected, use the tools:

- `tracker_get_issue` `{ "id": "..." }` for a read; add `"computed": ["attachments.summary"]` when needed.
- `tracker_list_issues` with the same query object as `--input` above.
- `issues.create`, `issues.update`, `issues.transition`, `issues.link`, `issues.unlink`, `labels.add`, and the other command-named tools take their input as direct arguments. Non-object inputs use `{ "input": ... }`.
- `tracker_execute` `{ "name": "issues.transition", "input": { ... } }` runs any command by name.

Revisions, status rules, the author rule, and error codes are the same. If the MCP server reports an old workflow or a missing plugin, the config changed after the server started. Ask the user to restart the client.

## Reference

- `references/commands.md`: every core and plugin command with its required and optional inputs, the error codes, and common failure fixes.
