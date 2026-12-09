# Public release implementation plan

**Goal:** Publish `karerckor/issue-tracker` as a public repository and release
`@karerckor-dev/issue-tracker` with verified CLI, MCP and plugin use.

**Architecture:** Keep the existing Node.js library and executable names. Use
Release Please for version/changelog PRs and `vX.Y.Z` GitHub releases. Publish
the tested release tag in the same workflow (bot-created tags do not start a
second workflow). Also accept manually pushed version tags and manual retries.

The user explicitly requests autonomous execution. Routine design choices and
execution proceed without an approval round.

- [x] Rename imports, package metadata, fixtures, README and setup skills.
      Verify with typecheck, complete tests, formatting and old-name search.
- [x] Create and inspect public GitHub repository `karerckor/issue-tracker`.
- [x] Add PR/main CI for Node 22/24, package smoke and formatting. Add release
      config, changelog, tag validation, publish workflow and maintainer instructions.
- [x] Build and install a tarball in `/tmp/issue-tracker-demo`; verify library,
      CLI via local npm execution and temporary npx/pnpx installs, built-in/custom
      plugins, persistence, invalid inputs and MCP. Preserve runnable examples and
      results. Distinguish local tarball validation from public registry validation.
- [x] Publish source and workflows to GitHub; observe real PR checks and the
      first version tag, GitHub Release and npm publication.
- [x] Install the published registry version with npm/npx/pnpx and audit each
      requirement against current authoritative evidence before declaring completion.

## Environment constraints

Use direct approved `gh api`, `gh pr`, `gh run`, `git push`, `npm view` and
`npm install` invocations for network access; compound shell commands or flags
before the npm subcommand run in the restricted sandbox and cannot resolve DNS.
Git metadata was initially restricted, so publication used
`/tmp/issue-tracker-publish`. After the permission policy changed, the original
workspace was attached to `origin/main` without overwriting working files.
The user supplied `NPM_TOKEN`; the first publish was accepted with provenance.
The registry tarball matches the GitHub Release asset. Public metadata finished
processing, named installation and clean npm ci passed, and both npx and pnpx
passed CLI/MCP custom-plugin checks in a project without local dependencies.
See `docs/superpowers/verification/2026-12-09-public-release.md` for the final
requirement-by-requirement evidence.
