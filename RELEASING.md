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

A push to `main` that bumped nothing publishes nothing.

## First publish

npm trusted publishing is configured per package, and a package has to exist
before it can be configured, so the first version of each is published by hand
by someone with publish rights on the `@truenas` scope:

```bash
npm login
yarn install --immutable
yarn version-packages      # consumes .changeset/first-release.md: both go to 0.1.0
yarn build
yarn workspace @truenas/mcp-base npm publish --access public
yarn workspace @truenas/mcp npm publish --access public
```

The base goes first, since the server's published manifest depends on it. Commit
the version bump and changelogs, tag `@truenas/mcp-base@0.1.0` and
`@truenas/mcp@0.1.0`, and merge to `main` as for any release; the release
workflow then finds both versions already published and does nothing.

Then, for each package, on npmjs.com under Settings, Trusted Publisher, add a
GitHub Actions publisher: organization `truenas-connect`, repository
`truenas-mcp`, workflow `release.yml`. Later releases need no npm token.
