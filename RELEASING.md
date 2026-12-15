# Releasing

`@truenas/mcp-base` and `@truenas/mcp` are released together by
semantic-release, at one version, with `@truenas/mcp` depending on exactly
that version of the base. Nobody cuts a release by hand: every push to `main`
releases whatever its commits call for.

## What decides the version

Pull requests are squash-merged, with the PR title as the commit subject and
the PR description as its body. Once every test tier has passed on the
pushed commit (see [What gates a release](#what-gates-a-release)), the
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

## What gates a release

On a push to `main`, `ci.yml` runs, against the pushed commit:

| Job | Tiers | Workflow | Usually takes |
|---|---|---|---|
| `verify` | 0–2, on Node 22 and 24 | `ci.yml` | 3 minutes |
| `docker` | the Docker image (see [The Docker image](#the-docker-image)) | `ci.yml` | a few minutes |
| `hosts` | 3, Claude Code against the tier-2 fixture | `nightly-hosts.yml` | a few minutes (timeout 140) |
| `appliance` | 4 and 5, each on a TrueNAS appliance of its own | `truenas-appliance.yml` | 12–18 minutes with the boot (timeouts 60 and 120) |

`hosts` and `appliance` start once `verify` has passed and run side by side;
`docker` runs beside `verify`. `release` runs only when all four have
passed; any of them failed,
cancelled or skipped means no release. The gate fails closed: called as it
(`release_gate`), tiers 3 and 5 fail without a Claude credential instead of
skipping, tier 4's `TN_REQUIRE` fails without the appliance, and a job no
`truenas-appliance` runner picks up waits for one and fails when GitHub
stops queuing it. A healthy release lands about 20 minutes after the merge,
and the timeouts allow about two and a half hours, plus any wait for a
runner.

Runs on `main` are never cancelled once started, so pushes are tested and
released one at a time, in order. GitHub keeps one run waiting: a newer push
replaces it, and its release takes in the replaced run's commits. A run
releases its own commit or nothing: checkout takes the pushed commit, and
semantic-release releases nothing from a commit `main` has moved past (it
logs that the local branch is behind the remote one), leaving the newer
push's run to release it. Under a steady stream of merges, then, a release
waits for a gap long enough for one run to finish.

To release after a failure, fix it and push, or re-run the failed jobs of
the latest run on `main`; re-running an older run releases nothing.

The nightlies (`truenas-appliance.yml` at 05:00 UTC and `nightly-hosts.yml`
at 06:17) stay: they run against the day's TrueNAS nightly image and Claude
Code release whether or not anything was merged, so they catch a change on
either side that no push would.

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

5. Once `release` has passed, the `image` job pushes the Docker image,
   `ghcr.io/truenas/mcp:<version>`, and `latest` when it is the newest
   release, for linux/amd64 and linux/arm64 (see
   [The Docker image](#the-docker-image)).

The tag is pushed before either publish, so if a publish fails a re-run
releases nothing: from the tag, set both workspaces' `version` to the
release's (`yarn workspaces foreach --all --no-private version <version>`),
build, and publish whichever package is missing by hand, the base first.
That release gets no image, nor does one whose `yarn release` failed after
publishing, as where the GitHub release could not be made: a re-run
publishes nothing, so it pushes none, and the next release's image is the
next one pushed.

## The Docker image

`packages/server/Dockerfile` installs the two packages from tarballs into a
`node:24-slim` image and runs `truenas-mcp` as the `node` user.
`scripts/docker-context.mjs <dir> [<version>]` puts the tarballs in `<dir>`,
the build context: without a version, packed from the checkout; with one,
the ones npm serves for it, to rebuild a published release's image by hand.

The `image` job in `ci.yml` pushes it, after `release`, in the same run,
because a release created with `GITHUB_TOKEN` starts no other workflow. It
holds only `contents: read` and `packages: write`, with which
`GITHUB_TOKEN` pushes to ghcr.io.

- **Only once `yarn release` succeeds.** `release` hands `image` a version
  only where its own `yarn release` tagged the commit in that attempt and
  passed, which means both packages were published, so the image starts at
  once, without waiting for npm to serve them. Where `yarn release` failed,
  even after publishing, and on a re-run of `release`, which finds the tag
  already there and publishes nothing, no image is pushed.
- **`latest` only for the newest release.** The job reads the repository's
  `v*` tags as it runs, so a re-run after a newer release has shipped
  pushes the version alone.
- **The image holds what npm serves.** It packs the tagged commit with both
  workspaces set to the release's version, as `yarn npm publish` packed
  them, so the files match the npm packages. It does not download them from
  npm, which can take several minutes to serve a new version.
- **A failed push is re-run alone.** Where only `image` failed, re-running
  the run's failed jobs re-runs it alone, with the version `release` gave
  it.

The `docker` job in `ci.yml`, on every pull request and push, builds the
image from the checkout and runs `yarn workspace @truenas/mcp run test:docker`
against it (`TRUENAS_MCP_IMAGE` names the image): the MCP handshake and
`tools/list` over `docker run -i` with a config of no systems, then a clean
exit on SIGTERM and on the end of stdin. A release waits for it too.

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

The image needs no secret: `GITHUB_TOKEN` pushes it. The first push creates
the `ghcr.io/truenas/mcp` package, which the image's
`org.opencontainers.image.source` label links to this repository. GitHub may
create it private; until someone with admin rights on it sets it public in
the organization's package settings, only members can pull it.
