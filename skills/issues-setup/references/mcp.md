# MCP server setup

`issues-mcp` is a stdio MCP server for one project. It reads the project's config, exposes the tracker to an AI client, and runs the same operations as the CLI.

## Claude Code: project `.mcp.json`

Create `.mcp.json` at the project root. The command resolves the project-local binary, so no absolute paths are needed and the file is safe to commit:

```json
{
  "mcpServers": {
    "issues": {
      "command": "npx",
      "args": ["--no-install", "issues-mcp", "--cwd", "."]
    }
  }
}
```

Verified in a project with a JSON config and in a project with a TypeScript config, both started from the project root with these exact arguments.

If `.mcp.json` already exists, merge the `issues` key into `mcpServers` and keep the other servers. Do not overwrite the file.

Claude Code asks the user to approve a project-scoped server the first time it starts. Tell them that this prompt is expected.

## Other clients

The server is the same command everywhere: `npx --no-install issues-mcp --cwd <project root>`, run from the project root. The config shape is the same `mcpServers` object. Only the file location differs by client. Look up that client's MCP documentation for the file path and format rather than assuming one. This skill has not verified the other clients' file paths.

## Startup probe

Use this to check that the server starts and lists its tools, without involving a client. It sends `initialize`, the `initialized` notification, and `tools/list`. The stdin is held open for a few seconds so the server stays up long enough to answer:

```sh
{ printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 3; } \
  | npx --no-install issues-mcp --cwd .
```

A healthy start prints a JSON-RPC response with `serverInfo.name` `issues-mcp`, then a `tools/list` response with `tracker_describe`, `tracker_get_issue`, `tracker_list_issues`, `tracker_execute`, and one tool per command.

If the probe prints nothing, check stderr. A `Multiple config files found` error means two config files exist in the project root. Fix that first.

## Tools the client will see

- `tracker_describe`: plugins, commands, schemas, collections, the workflow.
- `tracker_get_issue`: one issue by ID, with optional computed fields.
- `tracker_list_issues`: the portable query object.
- `tracker_execute`: any command by name, with its input.
- One tool per command, named like the command (`issues.create`, `issues.transition`, `labels.add`, ...).

Resources: `issues://tracker/metadata`, `issues://tracker/schema`, `issues://tracker/plugins`, `issues://tracker/commands`, `issues://tracker/workflow`.

## After any change

The server reads the config once at startup. After editing the config, changing the workflow, or changing plugin code, restart the session or the MCP server. Otherwise the client keeps using the old snapshot.
