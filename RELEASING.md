# Releasing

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
3. The merge runs `.github/workflows/release.yml`, which publishes every
   package whose version is not on npm yet, with provenance, and pushes its
   git tags.

A push to `main` that bumped nothing publishes nothing, and while any changeset
is still pending in `.changeset/` the release job publishes nothing at all.

## Credentials

The release workflow publishes with the `NPM_TOKEN` repository secret, the
same way the other `@truenas` packages do. The `@truenas` npm scope is managed
by IT, who issue the token and rotate it. It needs publish rights on the scope
itself, not on named packages, since neither package existed before the first
release. If the secret is missing or expired, the release job fails at the
publish step and nothing is tagged.

## First publish

There is nothing special about it. With the secret in place, follow
[Cutting a release](#cutting-a-release): `yarn version-packages` consumes
`.changeset/first-release.md` and takes both packages to 0.1.0, and the merge
publishes them.
