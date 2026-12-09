# Extensible Issue Tracker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Implement the complete agreed v1 as a usable npm library, including its JSON adapter and reference plugins.

**Architecture:** A small typed command engine owns issue invariants, validation and hooks. Plugins declare fields, collections and commands; adapters implement snapshot reads, serializable writes and exclusive maintenance. All writes use the same engine regardless of the eventual interface.

**Tech Stack:** TypeScript, Node >=22, ESM, JSON Schema (Ajv), semver, jiti for TS config, node:test with tsx. One npm package with separate public subpath exports; production core does not import the JSON adapter or reference plugins.

**Spec:** `docs/superpowers/specs/2026-12-08-extensible-issue-tracker-design.md`

## Global Constraints

- No factory, Git, third-party sync or UI behavior in core.
- Core fields: id, title, body, status, related, blockers, subtasks, author.
- JSON-compatible values only; namespaced plugin fields and collections.
- Lightweight reads never run computed resolvers; explicit computed selection only for one issue.
- Write commands are atomic, including plugin records; validators cannot bypass core invariants.
- A plugin cannot directly write another plugin's namespace/collections.
- Related is symmetric; blockers/subtasks are separately acyclic; status graphs allow cycles.
- One active adapter; no invisible callback retries; stable error codes.
- Explicit migrations and workflow reconfiguration invalidate old instances through schemaEpoch.
- Preserve disabled plugins' records and structural schemas.
- The release package name is `@karerckor-dev/issue-tracker`. Publication is handled by the release workflow.

## Review Focus

- Prototype-like IDs and JSON keys must never mutate object prototypes: Task 1/3 tests.
- NaN, undefined, Dates and cyclic values must fail before persistence: Task 1/3 tests.
- Errors after commit must not masquerade as rolled-back writes: Task 3/7 tests.
- Async child calls must not commit after action returns: Task 3/7 tests.
- A crashed owner or migration must never lead to deleting a live lock or accepting a stale schema write: Task 2/6 tests.

## Files and ownership

- `src/types.ts`, `src/errors.ts`, `src/schema.ts`, `src/query.ts`, `src/storage/state.ts`: root-owned shared contracts and portable mechanics.
- `src/core/{registry,engine,mutations,admin}.ts`, `src/index.ts`, `src/plugin.ts`: root-owned runtime and SDK.
- `src/storage/json.ts`, `src/storage-json.ts`, `tests/json*.test.ts`: storage worker.
- `src/config.ts`, `tests/config.test.ts`: config worker.
- `src/plugins/*.ts`, `tests/plugins.test.ts`: reference-plugin worker.
- `tests/helpers/memory.ts`, `tests/conformance.ts`, `tests/core*.test.ts`, `tests/admin.test.ts`, `tests/types.ts`: root-owned acceptance coverage.
- `README.md`, `examples/*`, package exports: integration after workers finish.

All workers share the workspace and must stay within their ownership. Contract changes go through root. They do not spawn agents or modify dependency manifests.

### Task 1: Contracts and portable storage mechanics

**Produces:** `StoragePlugin.open({baseDirectory}) -> Promise<StorageConnection>`; connection has async `read`, `write`, `maintenance`, `close`. Transactions expose async getRegistry/get/query; writable transactions additionally setRegistry/insert/replace/remove. Records are `{ value: {id,...}, revision }`; registry stores schemaEpoch, workflow and installed plugin schemas. `TrackerConfig` contains storage, plugins, workflow?, baseDirectory?.

- [x] Add package/toolchain plus failing schema/query/storage tests; run `npm test -- tests/foundation.test.ts` and observe missing-module failures.
- [x] Define all public contracts in `src/types.ts`, error helpers and typed schema/command/plugin helpers.
- [x] Implement JSON validation, defaults, canonical comparison, safe path query, immutable snapshot transactions and test-only shared memory adapter.
- [x] Verify missing/null sorting (missing first, then null, then values; reverse for descending), scalar type equality, stable ID cursors, unique indexes, revision/no-op semantics, prototype-like IDs and invalid JSON.
- [x] Run `npm run typecheck` and foundation tests. Record results; commit if filesystem allows.

### Task 2: JSON storage adapter

**Consumes:** Task 1 storage contracts and state transaction/query helpers. **Produces:** `jsonStorage({directory,lockTimeoutMs?}): StoragePlugin`; `recoverJsonStorageLock({directory}): Promise<void>` and adapter conformance coverage.

- [x] Write failing tests for persistence, rollback, concurrent writers, timeout, maintenance and corrupt snapshots.
- [x] Implement whole-store snapshot with temp file + atomic rename and an interprocess lock carrying PID/host/token/mode. No unsafe age-based recovery and no callback retry.
- [x] Implement exclusive maintenance across multiple independently committed steps; ordinary operations reject while maintenance is active.
- [x] Add child-process tests for parallel writes, killing a lock owner before publication and explicit recovery refusing live/foreign owners.
- [x] Run targeted JSON tests and shared conformance tests; record exact commands/results.

### Task 3: Registry and command engine

**Produces:** `definePlugin`, `defineCommand`, `defineComputed`, `defineConfig`, `createTracker(config)`, `Tracker.execute/getIssue/listIssues/describe/close`.

- [x] Write failing core tests: create/get/update/conflict, graph invariants, plugin ownership and whole-command rollback.
- [x] Resolve dependency ordering using semver; reject conflicts, invalid schemas and workflow definitions before returning an instance. Core commands return ID data and final changedIssues receipts.
- [x] Implement mutation staging, preparation, final schema/core validation, final validate hooks, atomic commit and warning-only afterCommit failures.
- [x] Test mirror-related hooks, status changes from hooks, final changesets, no-op revisions and forbidden direct patches/foreign writes.
- [x] Implement light get/list, namespaced query validation and explicit computed resolvers with read-only contexts, cancellation and output validation.
- [x] Implement read/write/action dispatch. One outstanding SDK child per action; close context on handler settlement and drain all started children before result/error.
- [x] Test computed call counts, hidden disabled fields, unsupported query fields, action partial receipts and late child calls. Run core tests/typecheck.

### Task 4: JSON/JS/TS configuration loading

**Consumes:** TrackerConfig, module factories and standard errors. **Produces:** `loadConfig({path?,cwd?}) -> Promise<TrackerConfig>`, plus `defineConfig` re-export.

- [x] Write failing tests for all three formats and relative module resolution independent of cwd.
- [x] Implement nearest-directory discovery, ambiguity/missing errors, installed-module and local-descriptor resolution, trusted jiti loading and config baseDirectory.
- [x] Validate malformed descriptors and prevent options/path/credential contents leaking into public errors.
- [x] Run loader tests, including a TS local plugin and multiple config filenames in the same directory.

### Task 5: Reference plugins

**Consumes:** Task 1 plugin/command/context contracts. **Produces:** `defaultStatuses()`, `labels({values})`, `attachments({baseDirectory?})`, `conversations()` through their own public subpaths.

- [x] Write failing plugin integration tests using the test memory adapter and public engine.
- [x] Implement default workflow: todo -> in-progress -> done, with reverse edges in-progress -> todo and done -> todo.
- [x] Labels use optional `{values: string[]}` field with default empty array, prepare dedupe, validator for newly assigned allowlist values, add/remove commands.
- [x] Attachments use their own collection, add/remove/list read commands, required author/alt, exactly one path or http(s) URL, computed summary count.
- [x] Conversations use thread/message collections; createThread/addMessage/editMessage/removeMessage/listThreads/listMessages and computed threads/messages counts. Validate foreign keys and nonempty message text transactionally.
- [x] Verify plugins run entirely through public contexts, roll back on invalid FK, support pagination and do not compute summaries on light get/list.

### Task 6: Administrative lifecycle

**Produces:** `migrate(config)` and `reconfigureWorkflow(config,{statusMap?})`; explicit install/upgrade steps, registry checks, schemaEpoch invalidation.

- [x] Write failing tests for required-field install into existing issues, schema drift, version downgrade and migration rollback/resume.
- [x] Persist structural schemas; register optional new plugins safely, preserve disabled fields and apply stored literal defaults on creation.
- [x] Implement scoped plugin migrations under maintenance with validation at each committed version and no regular command hooks.
- [x] Implement atomic workflow/status mapping and revision changes; reject missing mappings without changing anything.
- [x] Test stale instances in memory and separate JSON processes, and blocking normal operations between maintenance steps. Run admin and JSON tests.

### Task 7: Package integration, documentation and final audit

- [x] Integrate all workers and run the complete typecheck/build/test suite.
- [x] Add compile-time fixtures for command input/output and selected computed/field types; rejection of invalid names and inputs must be checked with `@ts-expect-error`.
- [x] Document configuration, plugins, hooks, storage, lifecycle and the limits of actions/JSON crash safety. Add a runnable public-export example.
- [x] Run `npm pack --dry-run` and install the produced tarball in a temp consumer; exercise every public export and a tracker roundtrip without source/test files.
- [x] Dispatch a fresh whole-project reviewer against the spec and source; fix substantive findings with failing regression tests and rerun full checks.
- [x] Audit every design acceptance scenario against tests/source. Mark the goal complete only when all v1 requirements have direct evidence.
