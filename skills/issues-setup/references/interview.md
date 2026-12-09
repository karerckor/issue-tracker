# Setup interview: question bank

Ask these in batches with AskUserQuestion (at most 4 questions per call). Each entry has the recommended default first. Skip a question when the answer is already obvious from the project, and say so in the summary.

## Batch 1: who and how

**Q1. Who uses the tracker?** (default: mix)
- Solo: only you, locally. No git sharing needed.
- Team through git: several people commit the store to the repo.
- AI agents through MCP: agents create and update issues on the user's behalf.
- Mix of the above (recommended for most projects).

Affects: the author rule (Q2), whether the store is committed (Q3), and MCP (Q9).

**Q2. Default author name.** Free text. Ask for the name that should appear in `author` when the user creates issues. Agents must pass `--author` on every create. Nothing is inferred from git config, so ask.

**Q3. Commit tracker data to git?** (default: no, keep it local)
- No: the store directory goes into `.gitignore`.
- Yes: the store is committed. Remind the user that the store is one `snapshot.json` file, so branches that both change issues will conflict on merge.

## Batch 2: statuses

**Q4. Statuses.** (default: built-in `todo` → `in-progress` → `done`)
- Built-in: `todo`, `in-progress`, `done`. Initial state `todo`. Allowed moves: todo→in-progress, in-progress→done, in-progress→todo, done→todo.
- Custom: the user provides the list (free text).

**Q5. If custom, the order and the transitions.** Ask for:
1. Every status name, in workflow order (for example `backlog, todo, in-progress, review, done`).
2. The initial status (the one new issues get).
3. Every allowed move, as pairs (for example `todo→in-progress`). Transitions are explicit edges. There is no wildcard, so an "any to any" workflow must list every pair. Suggest the common pattern: forward steps, one step back for rework, and reopen from `done`.

Warn about name rules: status names are plain strings. Keep them lowercase with hyphens so that CLI flags and filters stay simple.

**Q6. Existing issues with old status names?** Only ask if a store already has issues. If the user renames or removes statuses, the change needs a status map applied with `issues workflow` (see `config-templates.md`, section "Renaming statuses"). Confirm the mapping before running it.

## Batch 3: plugins

Relations (`related`, `blockers`, `subtasks`) are built in. Mention that and skip questions about them.

**Q7. Labels?** (default: yes, if the team wants tags)
- Yes: ask for the allowed values, for example `bug, docs, feature`. Only these values are accepted, so a typo fails with `ValidationError`. Plugin: `labels`.
- No: skip the plugin.

**Q8. Threads and messages on an issue?** (default: no)
- Yes: discussion threads and messages attached to an issue, useful when agents or people need to leave notes. Plugin: `conversations`.
- No: skip.

**Q9. File or URL references on issues?** (default: no)
- Yes: each issue can reference local paths or HTTP(S) URLs with alt text. The bytes are not stored by the tracker. Plugin: `attachments`.
- No: skip.

## Batch 4: MCP and install source

**Q10. Register the MCP server for an AI client?** (default: yes, Claude Code)
- Claude Code: project-scoped `.mcp.json` at the project root (committed to git). Recommended if the team shares the project.
- Other client (Cursor, Codex, other): same command and arguments, written to that client's own MCP config. Ask which client.
- No: CLI only.

**Q11. Where is the package?**
- GitHub URL: `git+https://github.com/karerckor/issue-tracker.git`. Use for installation from source.
- Local checkout: an absolute path. Good for development. The install is a symlink.
- npm registry: `@karerckor-dev/issue-tracker`. Recommended for a published release.

## Summary to confirm

Before writing any file, show a table like this and ask for confirmation:

| Area | Decision |
| --- | --- |
| Users | mix |
| Default author | `<name>` |
| Store | `.issues/`, local only (gitignored) |
| Statuses | `backlog → todo → in-progress → review → done`, initial `backlog` |
| Plugins | labels (`bug`, `docs`), conversations |
| MCP | Claude Code, `.mcp.json` |
| Package | GitHub URL, dev dependency |
