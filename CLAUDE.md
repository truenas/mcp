# truenas-mcp

A Yarn 4 workspace with two packages:

- `packages/base` (`@truenas/mcp-base`): the core library — the tool catalog,
  system registry, plan/confirm safety model and multi-system fan-out. Its
  `CLAUDE.md` holds the conventions and rules for changing it, by topic; read it
  before touching anything under `packages/base`.
- `packages/server` (`@truenas/mcp`): the standalone stdio MCP server over the
  base, with its CLI (`truenas-mcp`), config file, audit sink and `init`
  helper. It has no `CLAUDE.md` of its own; its rules are in this file.

This file and `packages/base/CLAUDE.md` state rules, not history: why a rule
came about is in the issues, pull requests and `git log`. Keep both true with
every change. Issues and pull requests from before the move to truenas/mcp
are in truenas-connect/truenas-mcp: commit messages from then cite them as
`truenas-connect/truenas-mcp#N`, and the older base and server
repositories' as `truenas-connect/truenas-mcp-base#N` and
`truenas-connect/truenas-mcp-server#N`.

## Stack

- TypeScript ~5.9, `strict`, ESM source (`"type": "module"`), built by tsup to
  ESM, CJS and `.d.ts` in each package's `dist/`.
- Node ≥ 22; CI runs Node 22 and 24.
- Yarn 4.10.3 through corepack (`corepack enable` once), with
  `nodeLinker: node-modules` — no Plug'n'Play.
- vitest 3 with v8 coverage, eslint 9 flat config with typescript-eslint.
  Each package's config also enables `truenas/max-comment-lines` as an error
  at 20 lines, JSDoc counted, from `@truenas/eslint-rules`: the
  dependency-free rules workspace of `truenas/tn-common-typescript`, a git
  dependency pinned to a commit. Shorten a long comment rather than raising
  the limit, and never move its prose into a tool description.
- `@truenas/api-client` ^16 and `rxjs` 7.8: a peer dependency of the base, a
  direct one of the server. The server adds `@modelcontextprotocol/sdk`, and
  `undici` ^7 for certificate pins; 7 is the major whose dispatcher both
  Node 22's and Node 24's built-in fetch accept.

## Layout

```
package.json              the root scripts; each runs across both workspaces
.releaserc.json           semantic-release: release rules, header patterns, the two-package publish
scripts/release.mjs       `yarn release`: the starting tag and the npm token check, then semantic-release
scripts/docker-context.mjs  the Docker image's build context: both packages as tarballs, packed here or from npm
.github/workflows/        ci.yml (verify and docker; after verify, tier 4 on a PR, tier 5 too where it changes the suites, and tiers 3–5 then the release, then its image, on a push to main), truenas-appliance.yml (tiers 4–5), pr-title.yml, claude.yml (review), nightly-hosts.yml (tier 3)
.claude/review-prompt.md  what the Claude Review check is told to look for, per package
RELEASING.md              how a commit title becomes a release, and the NPM_TOKEN it waits for
packages/base/            the core; see its CLAUDE.md
packages/server/src/      cli, config, init, init-mode and same-system (whether init adds to a config or starts over, and a system the config already has), enrollment and password-session (init's per-system questions and its password path), key-identity (the client name and key ids that tie an install to its keys), new-nas and web-prompt (the runtime tool adding a system, and the loopback page it asks on), run (connect and serve), server (MCP wiring), gate (elicitation), content (file downloads), transfers (files put onto a system from a URL), console (VM serial consoles), pinning and certificate (TLS pins), proxy and socks (the proxy from the environment, and the SOCKS5 client), audit, trace, shutdown
packages/server/Dockerfile  the image published as ghcr.io/truenas/mcp (RELEASING.md)
packages/server/tests/    tier 2 (dist.spec.ts, stdio.spec.ts, fixtures/), tier 3 (hosts/), tier 4 (truenas/), tier 5 (claude-truenas/), docker/ (the image), helpers/, release/ (.releaserc.json)
packages/server/docs/testing-plan.md  the test tiers and the coverage policy
```

## Commands

At the root:

```bash
yarn install --immutable  # never let an install rewrite yarn.lock outside a dependency change
yarn build                # base, then server, to dist/
yarn typecheck            # tsc over src, then over the specs (tsconfig.spec.json)
yarn lint
yarn test                 # tiers 0–1, both packages
yarn test:coverage        # the same, with the coverage floors CI gates on
yarn test:dist            # the server's tier 2, against dist/
yarn verify               # all of the above in CI's order
yarn test:truenas         # tier 4, against dist/ and the TrueNAS system in TN_*; not in verify
```

`yarn workspace @truenas/mcp run <script>` runs one package's script, e.g.
`start` (the server from source through tsx), `init`, `inspect` (the MCP
Inspector), `test:hosts`, `test:claude-truenas` and `test:docker`.

The Docker image is built from tarballs, never from the tree:

```bash
node scripts/docker-context.mjs /tmp/image   # packs both workspaces, building them
docker build -f packages/server/Dockerfile -t truenas-mcp:dev /tmp/image
TRUENAS_MCP_IMAGE=truenas-mcp:dev yarn workspace @truenas/mcp run test:docker
```

`test:docker` skips without `TRUENAS_MCP_IMAGE`. The `docker` job in
`ci.yml` runs it on every PR and push, and the release waits for it. Once
`release` has published both packages, the `image` job builds the image
again from the tagged commit packed at that version and pushes it to
`ghcr.io/truenas/mcp` (`RELEASING.md`). The server's README
documents running it; keep that section true when the server's files,
network use or stdio handling change.

## What a newcomer gets wrong

- **Build before typechecking or testing the server.** The server depends on
  the base through `workspace:*` and reads its `dist/`, not its source. After
  changing the base, `yarn build` at the root, or the server checks run
  against the old base.
- **`@/` is each package's own `src/`.** Both tsconfigs map it, and each
  `vitest.config.ts` maps it again, because `tsconfig.json` excludes the specs
  (they are typechecked through `tsconfig.spec.json`). Import across packages
  only through `@truenas/mcp-base`, never a relative path into `packages/base`.
- **The server's tests come in tiers** (`docs/testing-plan.md`). `yarn test` is
  tiers 0–1: units, and a real MCP `Client` against the server in process.
  `yarn test:dist` is tier 2: the built `dist/cli.js` and a real stdio session,
  so it needs `yarn build` first. `test:hosts` is tier 3, real MCP hosts driven
  by a model: nightly and on every push to `main`, where it gates the
  release; it needs credentials and is never a PR check.
  `test:truenas` is tier 4, `dist/cli.js` against a real TrueNAS named by
  `TN_HOST`, `TN_USERNAME` and `TN_API_KEY` (`TN_ALLOW_SELF_SIGNED=1` for a
  self-signed certificate, which sets the system's `allowSelfSigned`; the
  server's process never inherits the suite's own TLS override); without
  them every test skips and says so. A spec
  under `tests/truenas/` that needs no system is listed in
  `tests/truenas/system-free.ts`, which puts it in `yarn test` and out of
  `test:truenas`. A spec
  that writes makes datasets only in the test pool, never a boot pool, names
  everything it makes `truenas-mcp-e2e-…` (a VM, which takes no `-`,
  `truenas_mcp_e2e_…` through `e2eVmName`) and removes it in teardown; the
  create journeys share that through `tests/truenas/journey.ts`. The test
  pool is the one `TN_TEST_POOL` names or, without it, one the run makes
  with `pool_create` on two unused disks (`ensureTestPool`), which erases
  them, so only on an appliance or with `TN_CREATE_POOL=1`; otherwise the
  spec skips (`tests/truenas/test-pool.ts`). Global teardown destroys a pool
  the run made. What a system can do is a capability
  (`tests/truenas/capabilities.ts`): a spec declares what it needs with
  `needs(...)` (`needs.ts`) and skips without it, every spec that writes
  in the test pool needing `pool`, and one that changes the system itself
  (a reboot, a boot environment, a pool's device) needing `appliance`,
  since only the revert undoes it (the app journeys' older app version is
  one: `older-app-version.ts` edits the catalog over ssh to `TN_SSH`, with
  `older-app-version.py` run on the system); `TN_REQUIRE` lists what a run requires, and a required
  capability that is missing fails the run. It is not in `verify`:
  `.github/workflows/truenas-appliance.yml` runs it nightly on an appliance runner, and `ci.yml`
  calls that once `verify` has passed: on every same-repository PR that
  changes more than Markdown, which no PR is required to pass, and on every
  push to `main`, where it gates the release. Given a password instead
  (`TN_PASSWORD`, as an appliance gives), `yarn workspace @truenas/mcp run
  truenas:key` mints the key first, and `--delete` removes it after
  (`docs/testing-plan.md`, tier 4).
  On an appliance with `TN_BASELINE`, the suite reverts it only where
  `revertBefore` and `revertAfter` (`tests/truenas/reset.ts`) say: before and
  after a spec that declares `appliance` or `older-app-version`, after one
  whose setup or teardown threw or left something behind, and before the
  read-only sweep. A journey that writes only in the test pool relies on its
  teardown. The baseline must be taken after the key exists. Where the run
  makes its pool, the first mutating spec then snapshots the appliance as
  `pooled` and later reverts go there, so `pool_create` runs once per run.
  Its read-only sweep calls every read-only tool `tools/list` advertises; a
  new tool with a required argument the sweep has no source for is skipped
  until `ARGUMENT_SOURCES` in `tests/truenas/sweep.ts` names where its value
  comes from. A new mutating tool fails `yarn test` until
  `tests/truenas/pairings.ts` names the read tool and field that show its
  change, or why none can, and until a tier-4 spec calls it or `UNTESTED`
  there says why none does; a create journey reads its change back through
  that read tool (`actThenRead` in `journey.ts`) and through `admin.ts`.
  A spec's journeys share one `dist/cli.js` session for each approval path
  (`journey-sessions.ts`), so a call meets whatever the spec's earlier calls
  left in the server, such as an unused token; `plan-confirm.spec.ts` starts
  one for each call, which keeps startup covered.
  A run ends by listing each mutating tool as changed, planned only, skipped
  or not reached, from what the journeys record (`tool-coverage.ts`).
  `test:claude-truenas` is tier 5: Claude Code's interactive interface as
  the host of `dist/cli.js` against the tier-4 system, approving plans by
  elicitation, and adding that system with `new_nas` through its URL
  prompt and the page, which the suite answers. It reuses tier 4's setup and `useJourney` and tier 3's
  adapter and `tui.ts`, needs the `TN_*` system, `claude` on `PATH` and
  `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and skips without them.
  The `tier5` job of `truenas-appliance.yml` runs it beside tier 4, on an
  appliance of its own: nightly, on every push to `main`, and on a PR only
  where it changes the suites or the workflows that run them, since it
  spends model credit.
- **Coverage floors are in each package's `vitest.config.ts`**: a global
  branches and statements floor, and per-file floors on the safety-model files.
  They are raised by hand in the pull request that raises the coverage and
  never lowered. A per-file key that matches no file passes silently, so a
  renamed file carries its key. Coverage comes from tiers 0–1 only:
  `cli.ts` and `run.ts` are excluded because subprocesses test them; do not
  "fix" that by deleting the subprocess tests.
- **The PR title is the squash commit's subject on `main`, and it decides the
  release**; the PR description is the commit's body. semantic-release reads
  the title's type on every push to `main` (`RELEASING.md`):
  - `feat`, `fix`, `perf`, `refactor` release a patch; any type with `!`
    releases a minor (the 0.x convention); `docs`, `style`, `test`,
    `build`, `ci`, `chore` and `revert` release nothing. A change to what
    either package ships takes a releasing type, and one that changes only
    tests, CI or docs does not.
  - The form is `type(scope): subject`, checked by `pr-title`. The scope names
    the area (`tools`, `execution`, `catalog`, `server`, `hosts`, `truenas`…);
    the subject says what the code does now, in the present tense. A
    `<ticket> / ` prefix is optional: `TNC-1234 / fix(tools): …`.
  - A breaking change is marked with `!` in the title. The PR description
    carries no `BREAKING CHANGE:` footer unless the title has `!`, since the
    footer alone releases a minor.
  - Commits on a branch follow the same form. Squash-merge keeps them off
    `main`, but they keep the branch readable.
- **A release waits for every test tier** (`RELEASING.md`). On a push to
  `main`, `ci.yml` runs `verify` (tiers 0–2) and `docker` (the image), then
  `hosts` (tier 3, `nightly-hosts.yml`) and `appliance` (tiers 4–5,
  `truenas-appliance.yml`) against the pushed commit, and `release` runs
  only once all four have passed. Any of them failed, cancelled or skipped means no release. The
  gate fails closed: called with `release_gate`, tiers 3 and 5 fail rather
  than skip without a Claude credential, tier 4's `TN_REQUIRE` fails without
  the appliance, and a job whose `truenas-appliance` runner never comes fails
  when GitHub gives up on it after 24 hours. Runs on `main` go one at a
  time, in push order, and a release is always of the commit its tiers ran
  on. A healthy release lands about 20 minutes after the merge: tier 4, the
  slowest, takes 12–18 minutes with its boot. The tiers' timeouts allow up
  to about two and a half hours (tier 3's 140 minutes), plus any wait for an
  appliance runner. Keep `release`'s `if` naming each result it needs.
- **`.claude/review-prompt.md` steers the review check.** When a package's
  responsibilities or safety rules change, keep its section in step.

## The server

- **stdout is the MCP channel.** Nothing but JSON-RPC frames may be written to
  it — no `console.log`, no banner, no progress. Everything human-facing goes
  to stderr (`console.error`). `tests/stdio.spec.ts` audits the raw pipe.
- **A confirmation token is minted only after approval.** With form
  elicitation (a bare `elicitation: {}` counts; URL-mode alone does not), the
  user approves the plan in the host UI (`gate.ts`) and the token never reaches
  the model. Without it, a mutating call is refused unless the config sets
  `requireElicitation: false`, which returns the plan and a token to the model,
  in the text and in `structuredContent`. No tool declares an `outputSchema`,
  since the SDK client would then require `structuredContent` on every
  non-error result of that tool. The default stays `true`, and no safety
  decision is left to the model.
- **`runServer` (`run.ts`) is the whole production path**, connect and serve,
  exported so the tier-2 fixture drives exactly what the binary does. The
  client factory is its only injectable, and there is deliberately no
  environment variable to swap it. It shuts down on SIGTERM, SIGINT, the
  transport closing and the end of stdin, which the SDK's transport does not
  watch for; without that, a container would outlive a host that ends stdin
  and kills its `docker` client. Keep two orderings: the trace file is
  prepared before anything serves, and `enableTracing` follows
  `server.connect` with no `await` between them.
- **A system's `tlsFingerprint` pins its certificate, and its
  `allowSelfSigned` accepts any** (`pinning.ts`); a config setting both on one
  system fails, as does one where an `allowSelfSigned` system shares a
  `host:port` with a system that sets neither, and a system with neither is
  verified as usual. Node's fetch and
  WebSocket take no per-connection TLS options, so these checks go in front
  of undici's global dispatcher, which every connection the process makes
  passes through: an HTTPS request to a checked `host:port` goes to a
  dispatcher whose pools check each connection's certificate, and every other
  request to the dispatcher that was global before. Where that one is the
  `EnvHttpProxyAgent` Node installs for `NODE_USE_ENV_PROXY=1` or
  `--use-env-proxy`, or earlier checks over one (as `new_nas` installs its
  own over `run.ts`'s), the checked dispatcher is one too, from the same
  environment, so a checked host goes through the proxy in a CONNECT tunnel,
  checked inside it. Node takes no SOCKS proxy, so a `socks5://` or
  `socks5h://` proxy in `HTTPS_PROXY` or `ALL_PROXY`, without either switch,
  is the server's own (`proxy.ts`): `runServer`, and `cli.ts` before `init`,
  install an undici `Agent` whose connector opens a tunnel with the SOCKS5
  client in `socks.ts` (except to hosts `NO_PROXY` names), and the checked
  dispatcher over it uses the same connector, so the check runs on the TLS
  session inside the tunnel. undici's own `Socks5ProxyAgent` is never used:
  it does the TLS handshake itself, past the checking connector. Any
  dispatcher but these and a plain `Agent` is refused, since the checks could
  not follow it; so is a SOCKS proxy that is not SOCKS5, or one beside
  either switch. No message quotes a proxy URL's credentials
  (`maskProxyUrl`), and the startup notes (`proxyNotes`) name the SOCKS proxy
  and its variable and warn of each `allowSelfSigned` system a proxy reaches.
  Nothing sets `NODE_TLS_REJECT_UNAUTHORIZED`; a top-level `allowSelfSigned`
  fails the config. undici is a dependency of the server alone, imported only
  when some system has a check of its own, to read a certificate through
  the proxy, or for a SOCKS proxy;
  `tests/helpers/connect-proxy.ts` is a CONNECT proxy for the specs, and
  `tests/helpers/socks-proxy.ts` a SOCKS5 one and a scripted, misbehaving one.
  The client reports a refused connection as a bare network error, so
  `PinGuard.wrap` puts the pin's own message back as the connect failure.
  `init` reads each system's certificate (`certificate.ts`), through the
  environment's proxy, HTTP or SOCKS, where the checks would go through it,
  and offers the pin; `tests/fixtures/tls/` holds two self-signed test certificates and
  `tests/helpers/tls-server.ts` serves them.
- **`runServer` never restores the checks or the SOCKS dispatcher it
  installs**, so a test that installs them itself puts the previous
  dispatcher back.
- **Every connected system gets a file content reader** (`content.ts`), so a
  tool that reads a file (`vm_logs`) works. It downloads with the global
  `fetch`, which the system's check covers, from the scheme and
  host the client is connected over at the time of each read. The download
  URL carries a single-use token and appears in no message.
- **Every connected system gets a file transferer** (`transfers.ts`), so
  `iso_download` works. It downloads the URL here into a private temporary
  directory (removed when the transfer ends, and at exit), hashes it as it
  arrives, and only once it is whole and any SHA-256 matches uploads it with
  `filesystem.put` through `/_upload`, authorised by a single-use
  `auth.generate_token` token that no message quotes. Both legs use the global
  `fetch`, so the download is verified as usual unless its host is a
  system's, whose check applies. A download
  fails on a stall, an overall deadline or more bytes than the request's
  `maxBytes`, and the upload on a deadline; nothing contacts the URL before
  approval. Transfers live in the process: a restart loses them.
- **Every connected system gets a VM console seam** (`console.ts`), so
  `vm_console_read` and `vm_console_write` work. It opens Node's global `WebSocket`, which the
  system's check covers as it covers `fetch`, to the host the client
  is connected over at each attach. The token goes in the first frame, never
  the URL. The seam is wrapped in the base's `keepConsoles`, so a console
  `vm_console_read` keeps stays attached for the life of the process, like a
  transfer. `tests/helpers/websocket-server.ts` is a minimal WebSocket server
  for its specs, since Node ships no server.
- **What the server offers comes from the config.** `readOnly` (top level or
  per system) becomes each system's role through `configRoleMapper`, which the
  executor enforces and which reads `systems` on each call, so it covers a
  system `new_nas` adds; `listingRole`, fixed at startup, lists for
  `ReadOnly` only when every system is read-only or the top-level `readOnly`
  is set. `systems` may be empty, so a first system can be added with
  `new_nas`; until one is,
  `createServer` answers every catalog tool that none is configured
  (`hasSystems`). `tools` is an allowlist checked against the default
  catalog when the config is parsed. `createServer` lists only what the role
  and the allowlist both offer, and refuses a call to anything else before the
  executor sees it.
- **A system that fails to connect is not a startup failure.** The server
  serves the rest and answers calls aimed at it with the reason. A later call
  aimed at it, or at a system whose connection dropped, tries to connect it
  again first (the base's `SystemRegistry.reconnect`).
- **The config file holds API keys**, or names for each system the
  environment variable (`apiKeyEnv`) the server reads its key from at
  startup; `parseConfig` takes the environment, or `false` where only the
  file's shape matters, as when `init` and `new_nas` write a variable this
  process lacks. No key, from either source, may reach a log, a tool result,
  an audit event or an error message, and an error about an `apiKeyEnv` that
  is not a valid name never quotes it, since it may be a key. A key `init`
  creates for a variable is shown once the config is written; one `new_nas`
  creates is shown on its page, which saves the system only once the user
  says they stored it. The server starts no child process, so none inherits
  a key variable; `config.spec.ts` checks the sources for one. It warns when
  the file is not `chmod 600`. `init` can create a key from the user's password
  (`enrollment.ts`): only over a pinned or trusted certificate, never storing
  or printing the password, and deleting the key again when the config is
  not written. It reads or creates no key for a user who cannot create one:
  where the login answers `DENIED` (no privilege) or `auth.me` lists none of
  the roles `api_key.create` takes, it says what is missing and asks for
  another user. Where `auth.me` fails or answers without a role list, it
  goes on. Every
  file the server writes (the config from `init` and `new_nas`, the audit
  log, the trace) is created mode `0600`.
- **A key setup creates is found again by its id, never its name**
  (`key-identity.ts`). Its name is `truenas-mcp (<clientName>)`, the
  config's top-level `clientName`, which the first key created fixes: from
  `TRUENAS_MCP_CLIENT_NAME`, else the host name, except in a container,
  whose host name changes on every run, where the user is asked. Each
  system's `apiKeyId` records its key, and its `hostId` (`system.host_id`,
  where the user may read it) the system; `init` replaces only a key the
  config it overwrites records for the same system, known by `hostId` where
  both runs read one and else by a shared host on which the old key still
  logs in, and only while it is still the user's and named as ours, and
  `new_nas` replaces none. A replaced key
  is never deleted, even when setup stops before writing the config, since
  that config still records it; setup then says whether `init` run again
  finds it, which only a match by `hostId` survives. A key
  string is `<id>-<secret>`, so a config without ids is read for them: by
  `init` from the config it replaces, and by `runServer` at startup, which
  writes them into the file (as `new_nas` writes it) and only notes on
  stderr a file it cannot write, or whose owner or mode the rewrite would
  change. A key the user has that the config does not
  record is listed for deletion, never matched by name.
- **`init` over an existing config adds to it or starts over** (`init-mode.ts`):
  it asks, or `--add` and `--replace` (`--force`) say. Starting over is the
  replacing described above; it asks the read-only and audit log questions
  again, and offers to keep the old config's `requireElicitation` and
  `tools`, naming their values, since it asks nothing about them. Adding
  keeps every entry, key and top-level setting, asks only per-system
  questions, and writes the file once, at the end, through the same rewrite as `new_nas`, so nothing on disk changes
  before then. A system the config already has, known as above by `hostId`
  or else a shared host (`same-system.ts`; a pasted key is used to read the
  host id), is replaced in place or skipped. Its key is never reset: a key
  created for it supersedes the recorded one, which is deleted only after
  the write; a pasted key leaves the old one, which `init` names.
- **`new_nas` adds a system at runtime** (`new-nas.ts`): whether it is
  read-only, then enrollment's questions, asked on a page served on
  `127.0.0.1` at a random path (`web-prompt.ts`) that the host opens through
  URL-mode elicitation, so no
  credential is a tool argument, a form field or a result. It takes no
  confirmation token: the user's answers on the page are the approval, and
  nothing changes on a system or on disk before them. It refuses an
  unverified certificate, connects the system, appends it to the config file
  (written beside it and renamed over it), then registers it, and deletes a
  key it created when a step fails. It is the one tool outside the catalog:
  `createServer` lists it where `listingRole` is Full and the allowlist
  allows, and one call runs at a time, since each installs and restores pins
  on the global dispatcher. `tests/helpers/web-page.ts` answers the page in
  specs.
- **A tool failure is an `isError` result, never a crash**; a startup or CLI
  failure is a curated message on stderr with a non-zero exit
  (`TRUENAS_MCP_DEBUG=1` adds the stack).
- **Every mutating tool is advertised with `destructiveHint: true`**, reversible
  or not: hosts calibrate their own per-call prompt on it, which is the human
  gate on the fallback path.
