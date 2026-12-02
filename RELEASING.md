# Releasing

`@truenas/mcp-base` and `@truenas/mcp` are released together by
semantic-release, at one version, with `@truenas/mcp` depending on exactly
that version of the base. Nobody cuts a release by hand: every push to `main`
releases whatever its commits call for.

## What decides the version

Pull requests are squash-merged, with the PR title as the commit subject and
the PR description as its body. After CI's `verify` jobs pass on `main`, the
`release` job in `.github/workflows/ci.yml` runs semantic-release
(`.releaserc.json`), which reads the type of every commit since the last `v*`
tag:

| Title | Release |
|---|---|
| `feat`, `fix`, `perf`, `refactor` | patch |
| any type with `!` (`feat(server)!: …`) | minor |
| `docs`, `style`, `test`, `build`, `ci`, `chore`, `revert` | none |

The highest of them wins; a push with none releases nothing. A breaking
change is a minor, the 0.x convention; `.releaserc.json` has no rule for a
major, so leaving 0.x means changing that rule. A `revert:` whose body keeps
git's `This reverts commit <sha>.` line releases a patch. A
`BREAKING CHANGE:` footer in the body also makes a minor, so a PR description
carries one only when the title has `!`. The title is checked by
`pr-title.yml`, and `packages/server/tests/release/release-config.spec.ts`
checks that
`.releaserc.json` parses titles with the same pattern.

## What a release does

1. Sets both workspaces' `version` to the new one and builds them. The
   version is not committed: `package.json` on `main` stays `0.0.0`, and the
   tag records the version.
2. Tags the commit `v<version>` and pushes the tag.
3. Publishes `@truenas/mcp-base`, then `@truenas/mcp`, with `yarn npm
   publish`, which writes the base's exact version in place of `workspace:*`.
   Both carry provenance.
4. Creates the GitHub release with notes generated from the commit subjects
   (Features, Bug Fixes, Performance Improvements, Code Refactoring, Reverts),
   and comments on the issues and pull requests it shipped.

The tag is pushed before either publish, so if a publish fails a re-run
releases nothing: from the tag, set both workspaces' `version` to the
release's (`yarn workspaces foreach --all --no-private version <version>`),
build, and publish whichever package is missing by hand, the base first.

## The first release

semantic-release makes its first release `1.0.0` unless a tag precedes it.
While no `v*` tag exists, `yarn release` (`scripts/release.mjs`) tags the root
commit `v0.0.0` locally first, so the first release is a bump from `0.0.0`. History already has breaking commits
(`feat(server)!: …`), so that release is `0.1.0`, which a dry run over `main`
confirms. The first real release pushes `v0.0.0` beside `v0.1.0`.

## Credentials

The job publishes with the `NPM_TOKEN` secret, the same way the other
`@truenas` packages do. In truenas/mcp it is the truenas organization's
secret, not one of the repository's, so releases are on from the first push
to `main` there. The `@truenas` npm scope is managed by IT, who issue the
token and rotate it. It needs publish rights on the scope itself, not on named
packages, since neither package existed before the first release.

**Without `NPM_TOKEN`, releases are off**, as they were in
truenas-connect/truenas-mcp before the move. The job logs a notice saying so,
runs `semantic-release --dry-run`, which logs the version it would release
and the notes, and fails nothing. Where the secret is set, `yarn release`
checks it with `yarn npm whoami` before semantic-release runs, so an expired
or revoked token fails the job with nothing released. Once a missing secret is
set, the next push to `main` releases everything merged since the last tag.
