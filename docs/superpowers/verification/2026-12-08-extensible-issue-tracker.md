# V1 verification

This verifies the approved design in `../specs/2026-12-08-extensible-issue-tracker-design.md`.
The release consists of one ESM npm package with separate core, plugin, storage,
config and reference-plugin exports. Publication is excluded from this task.

## Acceptance evidence

| Design §16 | Evidence |
| --- | --- |
| 1. Minimal core and configured/default workflow | `tests/core.test.ts`, `tests/plugins.test.ts`: create/update, allowed/rejected transitions, return to todo. |
| 2. External plugin contributes data, commands, hooks and computed fields | `tests/core-adversarial.test.ts`, `tests/plugins.test.ts`, README estimates example; runtime and declaration consumer smoke. |
| 3. Invalid input/patch/output leaves no partial write | `tests/core.test.ts`, `tests/core-adversarial.test.ts`: malformed output rollback, forbidden relation/status patches, required own JSON keys, invalid array properties. |
| 4. Issue and plugin collection mutate atomically | Final validator test rolls back multiple issues, mirrors and a staged plugin record. Concurrent primitives preserve disjoint updates. |
| 5. Relation symmetry and acyclicity, including concurrency | `tests/core.test.ts` and `tests/admin-process.test.ts`: opposite blocker edges from separate processes yield one commit and one RelationCycle. |
| 6. Workflow applies to all mutation paths | Core transitions and prepare-hook bypass regression; subscribed transition validator still runs after an earlier title update. |
| 7. Revision conflicts and concurrent writes | Core stale revision tests, shared storage conformance, parallel JSON writer processes and same-command parallel mutation regression. |
| 8. Light reads and selected computed fields | Resolver counters; unknown-name, output validation, frozen/scoped snapshot and cancellation tests. No computed predicates/sorting. |
| 9. After-commit errors preserve success | Core warning test and bootstrap rejection of malformed hook lists before opening storage. |
| 10. JSON/JS/TS config and module resolution | Eight loader tests plus three-format config execution from an installed tarball in a separate consumer. |
| 11. Disabled data is preserved | Admin tests, optional namespace on pre-existing issue, action/read/mutation/hook ownership tests. Disabled required namespace creation is validated against stored defaults/schemas. |
| 12. Explicit install/upgrade and workflow migration | Admin and separate-process tests: scoped required backfill, rollback including throw undefined, intermediate schema checkpoint/resume, status mapping, maintenance exclusion and stale epoch rejection. Stable schema identifiers can be reused across versions. |
| 13. Reference plugins use storage contracts | Plugin integration tests and installed tarball runtime using JSON storage for labels, attachments and conversations. |
| 14. Shared adapter suite | `tests/conformance.ts` runs on JSON and test-only memory; includes unique-index introduction, cursor/revisions, snapshot and context/session lifetime checks. |
| 15. Multiprocess storage crash/recovery | `tests/json-storage.test.ts`: parallel writers, killed owner before publication, live/foreign owner refusal, recovery-owner race, maintenance crash and reader overlap. |
| 16. Mirror hook failure is atomic | Core mirror prepare veto; final changeset sees both sides; a prepare hook can also veto a collection deletion. |
| 17. Action has no encompassing transaction | Partial write receipts, read-only child omission, one outstanding SDK child, issue-read draining, late context rejection, sync microtask revocation and close draining. |

## Package and tooling checks

Final results on Node 22.22.3: strict typecheck and build passed; runtime tests
100/100 passed; formatting passed. The installed tarball smoke passed for nine
public exports, JSON/JS/TS configuration and consumer declarations. The tarball
contained 65 files and excluded implementation source, tests and design documents.
The public-export quickstart completed successfully and removed its temporary store.

- `npm run check`: strict typecheck (including `tests/types.ts`), build and full runtime suite.
- `npm run format:check`: source, test, example and package formatting.
- `npm run pack:check`: builds a real tarball, installs it into a temporary consumer,
  imports all nine public entry points, executes real tracker/reference-plugin/config
  flows and compiles consumer TypeScript against the packed declarations.
- `node examples/quickstart.mjs`: runnable public-export example, temporary store cleaned up.

For this managed environment the package smoke uses an isolated warmed npm cache
and offline installation (`ISSUE_TRACKER_NPM_CACHE`, `ISSUE_TRACKER_NPM_OFFLINE=1`).
It does not resolve source files or development dependencies from this checkout.

## Review resolution

A fresh whole-project review found ten reproducible issues. Each received a failing
public-API regression before its implementation fix. The fixes cover mutation
ordering, all-cause hook subscriptions, captured/validated hooks, declared field
schemas, action epoch admission, own-property JSON validation, independent schema
compilation, tracked action reads, write-only receipts and strict array JSON values.

The array finding was treated as important because it caused different persisted
values across adapters. No known review finding is deferred. Subsequent acceptance
audit also pinned deletion prepare hooks, explicit namespace removal during schema
migration and core-schema validation of stored issues at bootstrap.

## Boundaries

Production PostgreSQL/SQLite/Turso adapters, external sync implementations, CLI/web,
power-loss durability and hostile-plugin isolation remain outside the
approved v1. JSON is intended for small stores on a local disk.

The environment denies `.git` creation. Source, plans, review reports and verification
are saved in the workspace; branch creation and commits could not be performed.
