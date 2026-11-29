# Releasing

> **Releasing is moving to semantic-release (#176).** Until that lands, no
> workflow publishes: `release.yml` is gone, and the `release` job in
> `.github/workflows/ci.yml` does nothing while there is no semantic-release config.
> The Changesets flow below stops at step 2.

`@truenas/mcp-base` and `@truenas/mcp` are versioned together: Changesets has
them in one `fixed` group, so every release publishes both at the same version,
and `@truenas/mcp` depends on exactly that version of the base.

## Recording a change

A PR that changes what either package ships adds a changeset:

```bash
yarn changeset
```

Pick the bump (patch, minor, major; while the version is 0.x a breaking change
is a minor) and write one line for the changelog. The file lands in
`.changeset/` and is reviewed with the PR. A PR that changes only tests, CI or
docs needs none.

## Cutting a release

1. On a branch from `main`, run `yarn version-packages`. It consumes the
   pending changesets, bumps both versions, writes each package's
   `CHANGELOG.md` and updates the lockfile.
2. Open a PR titled `chore: release <version>` and merge it.
3. Nothing publishes it yet; see the note at the top.

## Credentials

The `release` job in `ci.yml` publishes with the `NPM_TOKEN` repository
secret, the same way the other `@truenas` packages do. The `@truenas` npm scope
is managed by IT, who issue the token and rotate it. It needs publish rights on
the scope itself, not on named packages, since neither package existed before
the first release. Without the secret, the job only dry-runs and publishes
nothing.

## First publish

It waits for semantic-release (#176) and the `NPM_TOKEN` secret; see the note
at the top.
