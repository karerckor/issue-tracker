---
name: issues-setup
description: Install and configure the `issues` local issue tracker (@karerckor-dev/issue-tracker CLI plus the issues-mcp MCP server) in a project. Interviews the user about their workflow (statuses and transitions, labels, threads, attachments, storage location, whether tracker data is shared through git, which MCP client to wire up), installs the package, writes issues.config.json or issues.config.ts, and registers the MCP server. Use this whenever the user wants to set up, install, initialize, configure, or bootstrap an issue tracker, task tracker, backlog, "issues" CLI, or issues-mcp in a project, or asks for a file-based tracker that agents can use, even if they never name the package.
---

# Set up the issues tracker in a project

The tracker is a local, file-backed CLI (`issues`) plus a stdio MCP server (`issues-mcp`). There is no server to run and no network access. Data lives in a directory (default `.issues/`) and the behavior is defined by one config file in the project.

Work through the steps in order. Do not skip the interview: the statuses, plugins and MCP choices all depend on how the user works, and the config is hard to change later without a migration.

## Ground rules

- Conduct the interview in the user's language. Use AskUserQuestion for choices (at most 4 questions per call) and plain questions for free text such as status names.
- **Never create a real issue during setup.** The CLI has no delete command, so a test issue would stay in the user's store. Verify with read-only commands only (`describe`, `commands`, `list`).
- **Exactly one config file per directory.** `issues.config.json` together with `issues.config.ts` (or `.js`) makes every command fail with `Multiple config files found`. Remove the other one only after the user agrees.
- Do not overwrite an existing config without asking. `issues init` already refuses to overwrite.
- Limit file changes to: the dev dependency in `package.json`, the config file, `.gitignore` (store directory), `.mcp.json`, and optionally a short note in `CLAUDE.md` / `AGENTS.md`. Anything else needs the user's approval.

## Step 1: Preflight (read-only)

Check these before asking anything:

1. Node version: `node -v` must be 22 or newer (the package's `engines` field requires it).
2. Project root: a `package.json` should exist in the working directory. If not, ask whether this is the right directory. The tracker itself does not need a `package.json`, but the install step does.
3. Existing setup: look for `issues.config.json`, `issues.config.ts`, `issues.config.js`, the store directory `.issues/`, and `.mcp.json`. If a config already exists, ask whether to reconfigure it or keep it. Do not proceed silently.
4. Git: check whether the project is a git repository. The answer affects the sharing question in the interview.
5. Package manager: look for `package-lock.json` (npm), `pnpm-lock.yaml` (pnpm), or `yarn.lock` (yarn). Use the matching command in Step 3. The examples below use npm; only npm has been verified.

## Step 2: Interview

Read `references/interview.md` and ask the questions in batches. Propose the recommended default for each question so the user can accept it quickly. Record every answer; the later steps depend on them.

The areas to cover:

- **Who uses it:** solo, team through git, AI agents through MCP, or a mix. This drives the author rule and whether the store is committed.
- **Author name:** the default name written into `author` when someone creates an issue.
- **Storage:** the default `.issues/` directory, and whether that data is committed to git or kept local.
- **Statuses:** the built-in `todo` → `in-progress` → `done` workflow, or custom states with an explicit list of allowed transitions and an initial state.
- **Renaming existing statuses:** only if a store already has issues. This needs a status map (see `references/config-templates.md`).
- **Plugins:** `labels` (with an allowed value list), `conversations` (threads and messages on an issue), `attachments` (file or URL references on an issue). Relations (`related`, `blockers`, `subtasks`) are built in and need no plugin.
- **MCP:** yes or no, and which client (Claude Code by default; Cursor, Codex and others use the same command in their own config file).
- **Package source:** a GitHub URL, a local checkout path, or the npm registry. Use `@karerckor-dev/issue-tracker` for npm or `karerckor/issue-tracker` for GitHub.

Summarize the answers as a short table and ask the user to confirm before you write anything.

## Step 3: Install the package

Install as a dev dependency so that the CLI, the config, and the MCP command all resolve from the project. Pick the source the user chose:

```sh
# From GitHub (the repo must contain the prepare script that builds dist/)
npm install -D git+https://github.com/karerckor/issue-tracker.git

# From a local checkout (symlinked; run `npm run build` in that checkout after source changes)
npm install -D /absolute/path/to/issue-tracker

# From npm
npm install -D @karerckor-dev/issue-tracker
```

Verify the install:

```sh
npx --no-install issues --version
```

It should print `0.1.0` (or the current version). If it prints a `StartupError`, the package was installed without its build output. For a git source, confirm that the installed package has a `dist/` directory. If it does not, the source repository is missing the `prepare` script.

## Step 4: Write the config

Pick the format from the interview:

- **Default statuses and no custom workflow:** run `npx --no-install issues init`. It writes `issues.config.json` with JSON storage in `.issues/` and the default statuses. Then add plugins to the `plugins` array (templates in `references/config-templates.md`).
- **Custom statuses or transitions:** write `issues.config.ts` from the template in `references/config-templates.md`. A custom workflow is a plugin with a `workflow` definition, which is only expressible in code. Make sure no `issues.config.json` remains in the same directory.
- **Custom storage directory:** set `storage.options.directory` (or `--storage-dir` for `init`). Keep it relative to the config file.

Use the plugin import paths exactly as written in the templates. Each plugin is a separate subpath export, such as `@karerckor-dev/issue-tracker/plugins/labels`.

## Step 5: Verify with read-only commands

Run these from the project root. Discovery walks up from the working directory, so the command works from any subdirectory, but the project root is the convention.

```sh
npx --no-install issues describe     # workflow, plugins, commands, field schemas
npx --no-install issues commands     # every command, including plugin commands
npx --no-install issues list         # expect {"items":[]} on a new store
```

Compare the `workflow` section of `describe` with the interview answers and show the user the statuses and allowed transitions. If `describe` fails, read the JSON error on stderr. Common causes are two config files in one directory, an unresolvable plugin module, or a typo in an import path.

## Step 6: Storage and git

- **Local only:** add the store directory to `.gitignore` (the default is `.issues/`). Ask first if the file already exists.
- **Shared through git:** do not ignore the directory. Tell the user that the store is a snapshot file, so two branches that both change issues will produce merge conflicts in it. Check the files created under the store directory before you state the exact conflict behavior.

Do not commit anything unless the user asks you to.

## Step 7: MCP server

Read `references/mcp.md` for the exact config and the client-specific locations. The default for Claude Code is a project-scoped `.mcp.json` at the project root that starts `issues-mcp` with `npx --no-install issues-mcp --cwd .`.

Tell the user:

- Claude Code asks for approval before it runs a project-scoped MCP server. They need to approve it once.
- The MCP server reads the config once at startup. After any change to the config or to plugin code, restart the session or the server.
- The server exposes `tracker_describe`, `tracker_get_issue`, `tracker_list_issues`, `tracker_execute`, and one tool per command (such as `issues.create`).

Check that the server starts with the handshake probe in `references/mcp.md`. Then ask the user to restart the client and confirm that the tools appear, for example with `/mcp` in Claude Code.

## Step 8: Hand off

- Offer to add a short "Issue tracker" section to `CLAUDE.md` or `AGENTS.md`. It should contain the config location, the author rule, the statuses, and a pointer to the `issues-tracker` skill. Write it only if the user agrees.
- Tell the user how to install the daily-use skill next to this one: `npx skills add karerckor/issue-tracker --skill issues-tracker`.
- Finish with a summary: the package source and version, the config file path, the statuses, the plugins, the store location and its git policy, the MCP config path, and the files you changed.

## Reference files

- `references/interview.md`: question bank, options, and recommended defaults for every interview area.
- `references/config-templates.md`: JSON and TypeScript config templates, plugin options, and the status-rename procedure.
- `references/mcp.md`: `.mcp.json` template, other client locations, and the stdio handshake probe.
