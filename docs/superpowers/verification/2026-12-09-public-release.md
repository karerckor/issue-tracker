# Public release verification — 2026-12-09

## Published state

- Public repository: [karerckor/issue-tracker](https://github.com/karerckor/issue-tracker), default branch `main`.
- Public npm package: [`@karerckor-dev/issue-tracker@0.1.0`](https://www.npmjs.com/package/@karerckor-dev/issue-tracker), `latest = 0.1.0`.
- [GitHub Release `v0.1.0`](https://github.com/karerckor/issue-tracker/releases/tag/v0.1.0) points to `24fbb8f3c51b12636972c573e30bc21d3dfc4516`, a commit on `main`.
- The release includes the generated changelog and `karerckor-dev-issue-tracker-0.1.0.tgz` asset. npm exposes SLSA provenance attestations for the version.
- The original workspace is a clean Git checkout tracking `origin/main`; `/tmp/issue-tracker-publish` is the earlier publication checkout.

## CI/CD evidence

| Requirement                       | Evidence                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tests on normal PRs               | [PR #1 CI](https://github.com/karerckor/issue-tracker/actions/runs/48261503381) passed Node 22 and 24: installation, formatting, typecheck, 180 tests and installed-tarball smoke.                                                                                                                                                        |
| Version and changelog preparation | [Release PR #2](https://github.com/karerckor/issue-tracker/pull/2) generated `CHANGELOG.md` and advanced the manifest to `0.1.0`. Its [dispatched CI](https://github.com/karerckor/issue-tracker/actions/runs/48262133203) and [PR CI](https://github.com/karerckor/issue-tracker/actions/runs/48262140026) passed on both Node versions. |
| Main-to-npm release               | [Release workflow](https://github.com/karerckor/issue-tracker/actions/runs/48262364535) created the tag/release, checked out `refs/tags/v0.1.0`, validated version and main ancestry, ran the checks and package smoke, published with provenance and uploaded the archive.                                                               |
| Safe repeat publication           | Running `scripts/publish-release.mjs` against the real registry archive exited 0 with `already contains this tarball; continuing release reconciliation`. The 26 release tests also cover mismatched integrity and registry/process errors.                                                                                               |
| Public availability               | Anonymous `npm view` returned version, integrity, tarball URL and attestations. A named registry install succeeded, followed by a clean `npm ci` without `--ignore-scripts` (12 packages).                                                                                                                                                |

The first release exposed two integration issues, both fixed and verified: generated changelog formatting now belongs to Release Please through `.prettierignore`, and absent release-PR outputs use a safe JSON fallback. A no-op Release run succeeded after the latter fix. npm accepted the upload at 08:37 UTC; public metadata became available around 08:42 UTC after processing. Publication was not repeated during that interval.

## Artifact identity

The archive downloaded directly from the npm registry is 83,017 bytes and matches the GitHub Release asset:

```text
SHA-256: cff670615ec4df3c41f59ff924d8e7412356ca0312d6500946199fd7d4e9aebc
SRI: sha512-81z6j/ik0vJkGb8PkgKu9L78zvEB62xa21gTvAA+8kazgZg9xQrhbS+uUcteEDRcy/IXlai/K79OeNRhhI4HvQ==
```

## Persistent demo and registry runners

`/tmp/issue-tracker-demo` now depends on registry version `0.1.0`, pinned in `package.json` and a normal registry-backed `package-lock.json`. The earlier local tarball and its evidence remain available separately. The demo has the TypeScript estimates plugin, default workflow, labels, attachments, conversations, JSON storage, `.mcp.json`, and `npm run verify`.

The published artifact passed:

- Normal registry installation and a clean `npm ci`, followed by the installed CLI/MCP runner.
- Temporary **npx** and **pnpx** execution using the named registry package, including both `issues` and `issues-mcp`.
- The temporary runners used `/tmp/issue-tracker-registry-foreign`, which has **no local `node_modules`**. Their caches were populated from the public registry, independently of the earlier local-archive checks.
- Custom TypeScript command discovery, integer estimate updates and computed results; four built-in plugins; workflow transition; persisted labels, attachment, thread and message.
- Negative estimates and missing authors returned validation errors and left snapshot bytes unchanged.
- Real stdio MCP initialize, tool/resource discovery, custom-plugin writes and computed reads; the next CLI process observed the MCP changes.

Runnable instructions: `/tmp/issue-tracker-demo/README.md`. Evidence:

- `logs/registry-metadata.json`
- `logs/registry-verify-final.txt` and `logs/registry-clean-install-verify.txt`
- `logs/registry-npx-verify.txt` and `logs/registry-pnpx-verify.txt`
- `/tmp/issue-tracker-registry-foreign/verify-runners.mjs` and its `logs/`
- `artifacts/registry-0.1.0.tgz`

The [initial local archive report](2026-12-09-demo.md) records the earlier isolated package smoke, config/declaration coverage and cache recovery. These final checks establish public registry availability and execution in addition to that local coverage.
