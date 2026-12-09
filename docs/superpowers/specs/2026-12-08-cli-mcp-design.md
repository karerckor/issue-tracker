# CLI and MCP interfaces

Status: implementation authorized by the user's active CLI/MCP goal and standing autonomy directive. Decisions below are implementation choices, not separately selected user preferences.

## Intent

Provide executable scripts in `.bin` that work in arbitrary configured projects.
Offer a separate MCP stdio server that exposes installed plugins, available commands,
issue and extension schemas, computed fields, collections and workflow rules.
Both interfaces use the existing core, not another mutation implementation.

## Approach

Considered a hardcoded CLI/MCP command list and a generic execute-only bridge.
The selected implementation is schema-driven: common commands remain convenient,
every plugin command is callable, and MCP advertises individual commands as tools.
A generic execute tool remains available for arbitrary JSON command inputs.

No additional confirmation round: the user explicitly requested autonomous
implementation and native subagents for independent work.

## Executables and project resolution

- `.bin/issues` and `.bin/issues-mcp` are executable Node wrappers over compiled code.
- npm `bin` publishes them as `issues` and `issues-mcp` (local node_modules/.bin,
  npm exec/npx or a global install). Both wrappers are included in the tarball.
- `--cwd DIR` selects the project; `--config FILE` overrides discovery, relative to
  cwd. Otherwise nearest-parent `issues.config.{json,js,ts}` discovery applies.
- The package's own config imports/descriptors work even when the binary is
  installed outside the project. Existing project-local package resolution wins;
  only this package's public exports receive a fallback. Third-party plugins must
  remain installed/resolvable from their project.
- Fallback applies to config entries, directly loaded local descriptor factories
  and transformed TypeScript modules. Native JavaScript transitive dependencies
  retain ordinary project resolution. Normally resolvable JavaScript retains
  native evaluation, module caching and active Node export conditions.
- Each process uses a configuration snapshot. Restart MCP after changing config
  or plugin code. No hot reload, HTTP transport or automatic migration.

## Shared discovery

`describeConfig(config)` validates and describes configuration without opening storage.
It returns existing metadata plus core issue/snapshot/query schemas, required
namespaces, plugin dependencies, descriptions and storage plugin ID (no options).
Plugin field schemas stay as separately scoped JSON Schema documents so their
references and identifiers are not broken by composing them into another schema.

`openProject({cwd?,path?,actor?})` loads config and metadata once and lazily opens
one Tracker for data operations. Concurrent first calls share the open promise;
close drains/cleans a created instance. Introspection never registers schemas or
creates store directories. Bootstrap failures can be retried on a later call,
without automatically repeating any command.

Optional descriptions on plugins, commands and computed fields improve both
interfaces. Existing definitions remain valid.

## CLI

Successful data operations print JSON to stdout; errors print a JSON error to
stderr with code/message/details. Usage errors exit 2, domain/config errors 1,
successful operations 0; cancellation exits 130. Console diagnostics from trusted
config/plugins go to stderr in the executable wrappers.

- `issues --help`, `issues --version` work without config.
- `issues init [--storage-dir DIR]` creates a JSON config with JSON storage and
  default-statuses, without overwriting existing config. No automatic git changes.
- `issues describe`, `plugins`, `commands [NAME]`, `schema`, `help [NAME]` expose
  configured metadata without opening storage.
- `issues get ID [--computed FIELD[,FIELD] ...]` is light by default.
- `issues list [--input JSON | --input-file FILE | --stdin]` uses the portable query.
- `issues exec NAME` or `issues NAME` invokes any qualified command. Core aliases
  create/update/transition/link/unlink map to issues.*.
- Inputs accept exactly one JSON source (inline, file relative to selected cwd,
  stdin) or schema-driven top-level flags. String flags preserve text; numeric,
  boolean, array and object flags follow their declared schema. Complex/ambiguous
  shapes remain expressible with JSON. No shell/eval execution.
- `issues migrate` and `issues workflow --input '{"statusMap":...}'` explicitly
  invoke the existing administrative interfaces.
- Unknown commands/flags and malformed inputs are rejected before storage opens.

## MCP

Use the official MCP TypeScript SDK v2, stdio transport. The server is a separate
entry point; importing core does not import it. [SDK low-level server reference](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/advanced/low-level-server.md).

- Initialization instructions explain discovery, explicit authors and opt-in
  computed fields. Read-only annotations derive from command modes.
- Stable tools: tracker_describe, tracker_get_issue, tracker_list_issues,
  tracker_execute. Every configured core/plugin command is also an individual tool.
- Tools normally retain qualified command names. Invalid/overlong tool names use
  a deterministic reserved hash name, with an explicit original-command mapping.
- Safe, explicitly closed object command inputs are direct arguments. Other inputs use `{input:...}`;
  referenced schemas must retain their own resolution scope. Command results
  preserve data, changedIssues and warnings in structuredContent and text content.
- Do not advertise a false output schema. Where schemas are nested, scope local
  references correctly, or expose the original schema through discovery and keep
  the envelope schema accurate. Protocol-level unknown tool/resource errors are
  distinguished from domain errors (`isError:true` with stable tracker codes).
- Resources: `issues://tracker/metadata`, `/schema`, `/plugins`, `/commands`,
  `/workflow`. JSON data includes all contributions and schemas, never plugin
  options/credentials. Reads do not compute virtual values or open storage.
- get/list tools call the same read interfaces as CLI. Plugin modes/hooks and
  atomicity stay in core. Cancellation signal is forwarded when supported.
- stdout contains protocol messages only. Graceful shutdown closes transport and
  tracker, including an outstanding lazy open. No automatic mutation retries.

## Verification

Existing core tests must remain green. Add process-level CLI tests from unrelated
temporary projects, schema-driven plugin dispatch, stdin/files, error exits,
introspection without storage, init overwrite protection and global fallback.
Use a real SDK Client over stdio to initialize MCP, list tools/resources, read
schemas, create/read/transition issues, invoke plugin commands, request computed
fields, verify errors/cancellation and close cleanly. Test non-object and referenced
schemas, tool naming collisions, protocol stdout purity and secrets exclusion.
Pack/install into an isolated consumer, verify npm bin links and invoke both binaries
from an uninstalled foreign project. Include build/typecheck/format and fresh review.
