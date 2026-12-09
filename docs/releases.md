# Releases

The public package is `@karerckor-dev/issue-tracker`. Its two executables are
`issues` and `issues-mcp`; always select the executable when using npx/pnpx.

## One-time setup

1. Enable Actions and **Allow GitHub Actions to create and approve pull
   requests** under repository Settings → Actions → General.
2. Set repository secret `NPM_TOKEN` to a granular npm token authorized to
   publish public packages under `@karerckor-dev`, with the publishing 2FA bypass
   enabled. Tokens expire; do not commit them. For the first publish, the npm
   identity must have permission to create a package in that organization.
3. Release Please uses `GITHUB_TOKEN`. GitHub suppresses ordinary PR events for
   bot-created PRs, so the release workflow explicitly dispatches CI on the
   release PR branch. No personal GitHub token is required.
4. After the first npm publish, configure an npm trusted publisher with owner
   `karerckor`, repository `issue-tracker`, workflow `release.yml`, and no
   environment. Enable **Allow npm publish** for direct publication (new
   publishers default to staged publication). Then remove `NPM_TOKEN` to use OIDC publishing. The workflow
   already grants `id-token: write`, uses Node 24 and requests provenance.

## Normal release

Use Conventional Commit PR titles and squash merges, for example `fix: reject
invalid estimates`, `feat: add a plugin`, or `feat!: change the plugin API`.
CI runs formatting, typecheck, tests and installed-tarball smoke checks on
Node 22 and 24 for PRs and `main`.

Each push to `main` runs Release Please, which prepares a PR updating
`package.json`, `package-lock.json`, the release manifest and `CHANGELOG.md`.
Review and merge that PR into `main`. The same Release workflow creates the
`vX.Y.Z` tag and GitHub Release, checks out that exact tag, confirms it belongs
to `main` and matches the package version, runs checks, and publishes the
tarball to npm with provenance. It attaches that tarball to the GitHub Release.
Keeping publication in the same workflow handles GitHub's suppression of
workflows triggered by tags created with `GITHUB_TOKEN`.

The manifest starts at `0.0.0` because nothing has been published yet, and
`initial-version` explicitly sets the first release to `0.1.0`. After that, fixes increment the patch and
features increment the minor. Versioned changelog entries belong to release PRs.

## Manual tags and retries

A maintainer may commit a version and changelog update to `main`, tag that
commit as `vX.Y.Z` and push the tag. The Release workflow validates and publishes
it. Do not tag an arbitrary feature branch: ancestry validation rejects it.
For a failed publication, run Release manually **from main** and supply the
existing tag. If npm already accepted the identical tarball, publication is
skipped and the GitHub release asset is reconciled. A different tarball for an
already published version is rejected; npm versions cannot be overwritten.

npm can accept an upload before the version becomes installable while it runs
[publish-time scanning](https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/).
If the publish log says the package is being processed, wait until `npm view`
returns the version before installing or retrying publication. A temporary
registry `404` during this window is not a reason to publish the version again.

## Verification

Confirm CI and Release workflow results, the GitHub Release tag and asset, and
`npm view @karerckor-dev/issue-tracker version dist.integrity`. Test the registry
artifact in a fresh directory, including both executable selections:

```sh
npm install @karerckor-dev/issue-tracker
npx --yes --package=@karerckor-dev/issue-tracker issues --version
pnpx --package=@karerckor-dev/issue-tracker issues --version
```

References: [Release Please action](https://github.com/googleapis/release-please-action)
and [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
