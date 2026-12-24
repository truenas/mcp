# Testing plan — tiers 0–5

**Status:** working document, last updated 2026-12-08. Temporary. It exists so
the tier model and the phase breakdown are reviewable in one place; fold it into
permanent documentation once tier 4 runs in CI.

**Progress: tiers 0–2 are complete, including multi-system coverage. Tier 3's
suite is complete, and its nightly has passed once (see Tier 3).**
Phases 0, 1 and 1b (server#7, server#9, base#5, base#6), Phase 2 (server#11),
Phase 3 (server#13), Phase 4 (server#15), Phase 5 (server#17, server#18,
server#19) and Phase 6 (server#23) have all landed. **Tier 4 has a suite and a
workflow.** `yarn test:truenas` (truenas-mcp#96, #97, #98, #99, #103)
runs locally against any TrueNAS, and `.github/workflows/truenas-appliance.yml`
runs it nightly on a runner-attached appliance. Before the move to
truenas/mcp, its runs picked up a runner from truenas-connect's scale set
from 2026-11-23, and the scheduled runs of 2026-11-24 and 2026-11-25 passed.
In truenas/mcp the runner comes from the truenas organization's scale set,
which has to admit the repository first (see Open questions).

Figures below are measured against `main` of both repos as of 2026-08-05, after
Phase 1/1b. The "Measured today" block under Coverage policy is the exception:
it is kept at its 2026-08-04 pre-Phase-0 values on purpose, because the
reasoning that follows it is about those numbers.

## Scope boundary

`@truenas/api-client` is a **trusted dependency**. We are consumers of it and
rely on it having its own CI. Everything at or below `client.api.call()` and
`ClientFactory` — endpoint existence, wire format, transport, reconnection,
auth mechanics, response typing — is out of scope for our tests. Everything
above is ours.

Practically: mock at the `api.call` / `SystemHandle` seam, which is what
`executor.spec.ts` and `tools.spec.ts` in the base repo already do. Do not
build fakes that reimplement the middleware protocol, and do not write
contract tests that verify api-client's surface.

What remains ours, because api-client's CI cannot see our code: the arguments
we construct (for example the query filter in `assertDatasetExists`), our
interpretation of responses, and plan/execute correspondence.

## Tier model

Tiers are layers of *risk*, not layers of the same test repeated at larger
scope. Each covers something the others structurally cannot.

| Tier | What it covers | Where it runs | Blocking |
| --- | --- | --- | --- |
| 0 | Unit / component | GitHub Actions, every PR | yes |
| 1 | MCP protocol semantics, in-process | GitHub Actions, every PR | yes |
| 2 | Real MCP session over real stdio, against the built artifact | GitHub Actions, every PR | yes |
| 3 | Real MCP clients (Claude Code CLI, goose/Ollama-backed) | GitHub Actions, nightly and on every push to `main` | no PR waits on it; it gates the release |
| 4 | Real TrueNAS | GitHub Actions, nightly, on every push to `main` and on every PR that changes more than Markdown, on a runner-attached TrueNAS appliance; and locally | no PR waits on it; it gates the release |
| 5 | A real host approving changes to a real TrueNAS: Claude Code, by elicitation | GitHub Actions, nightly, on every push to `main` and on PRs that change the suites, on an appliance of its own; and locally | no PR waits on it; it gates the release |

Tiers 0–2 need no secrets, no network egress and no lab access, which is what
makes them safe as required checks on every PR. Tier 3 needs model
credentials, tier 4 a TrueNAS system and tier 5 both, so none is a required
PR check. Tier 4 spends no model credit, so it runs on pull requests
anyway; tiers 3 and 5 do, so tier 5 runs only on those that change it and
tier 3 on none. On a push to `main` all three run against the pushed commit, and
the release waits for them (`RELEASING.md`, What gates a release).

## What exists today

### Tier 0 — complete

168 tests, all green: 80 in `truenas-mcp-base` (6 files), 88 in
`truenas-mcp-server` (7 files). CI runs `typecheck`, `lint`, `test:coverage`
and `build` on Node 22 and 24, with the coverage gates below blocking.

### Tier 1 — complete

`src/server.spec.ts` drives a real MCP `Client` against a real `Server` over
`InMemoryTransport`. Phase 1 completed it: all six cells of
{elicitation, none} × {`requireElicitation` unset, true, false} have explicit
named tests for mutating calls, and all six are asserted not to affect
read-only calls. `tools/list` annotation agreement is checked against every
default-catalog entry rather than a sample.

### Tier 2 — complete

Tier 2 is the intersection the tiers below cannot reach: **a real MCP
session, over real stdio pipes, against the built artifact.** It landed in
two suites under `tests/`, both run by `yarn test:dist` after `yarn build`:

- `tests/dist.spec.ts` (Phase 3) — the artifact smoke: `dist/cli.js` spawned
  directly, plus shebang survival, `bin` mapping, `files: ["dist"]` /
  exports-map completeness, and a system reached through a local SOCKS5
  proxy from `ALL_PROXY` or `HTTPS_PROXY`: its pin checked inside the
  tunnel, the startup notes, and an unsupported SOCKS proxy failing closed.
- `tests/stdio.spec.ts` (Phase 4) — the session e2e: a fixture running the
  exported `runServer` from `dist/` with a substituted `ClientFactory`
  (the Phase 2 seam), driven by the MCP SDK `Client`, plus a raw-pipe test
  auditing that stdout carries nothing but JSON-RPC frames, an
  `elicitation/create` exchange included. A client advertising elicitation,
  with `requireElicitation` unset, accepts a two-system plan, which runs on
  both systems in the same call with no token in its answer, and declines
  one, which runs nothing and writes no `execute` event.

### Tier 3 — suite complete; nightly passing for Claude Code only

`tests/hosts/` (Phase 5), run by `yarn test:hosts`, nightly and on every
push to `main`, where it gates the release: a host-agnostic core (`harness.ts`) plus thin per-host adapters
(`adapters.ts`), with `headless.spec.ts` and `interactive.spec.ts` asserting
against our own `--trace` and audit JSONL. It drives the tier-2 fixture's two
fake systems, never a TrueNAS.

Where it stands, as of 2026-11-25:

- **The nightly runs on `ubuntu-latest`** (truenas-mcp#169). It last asked
  for `truenas-lab-large`, which no runner this repository can reach serves,
  so every scheduled run from 2026-10-16 to 2026-11-25 queued without a
  runner and was cancelled (truenas-mcp#160).
- **It has passed once in this repository**: run 45636765583 on 2026-11-25,
  dispatched on the #169 branch, with Claude Code 2.1.332. The headless test
  and both interactive tests passed; the three goose tests skipped. No
  scheduled run has passed yet; the first on `ubuntu-latest` is 2026-11-26.
- **Only Claude Code runs in CI.** Goose/Ollama is off on the schedule: on
  CPU it never made the tool call in time with the ~67k-token catalog
  prompt. It was verified by hand on 2026-08-10 and has not passed in CI.
- **Every elicitation is declined.** No tier-3 test accepts one. A real host
  accepting is tier 5's (truenas-mcp#174); below it, an approved change is
  checked in tier 1, in process, and in tiers 2 and 4, over real stdio
  from an SDK client (truenas-mcp#158, #159).

### Multi-system — covered at every tier

Fan-out is covered where the logic lives:

- **tier 0**, base — `fanout.spec.ts` (partial failure, `errname`/`errno`
  extraction) and `system-registry.spec.ts` (`all` / list / single / omitted,
  dedupe so `["a","a"]` cannot execute twice, `all` reserved as a name, the
  ambiguous-selector error).
- **tier 1**, server — `server.spec.ts` registers two systems and exercises
  them throughout: per-system fan-out results, `execute` called once per
  system, partial *plan* failure via `planFailsOn`, and the token binding only
  the successfully-planned subset so the confirm call must narrow `systems`
  to match.

Tiers 2 and 3 originally registered exactly one system, so their
`systems: "all"` calls exercised only the degenerate N=1 case. Phase 6
(server#23) closed that: both fixtures register two, tier 2 asserts a partial
fan-out failure and a confirmed fan-out execution across real stdio, and
tier 3 asserts every plan-targeted system name reaches the screen.

### Tier 4 — a suite, run locally and on an appliance runner

What it covers today, each described below:

- what the system can do and what the run requires of it
  (`capabilities.ts`);
- connecting to a real system, `tools/list`, `system_info`, and the API key
  kept out of every output (`system.spec.ts`);
- the API key bootstrap from a password (`truenas:key`);
- the test pool, made with `pool_create` where `TN_TEST_POOL` is unset and
  the run may erase disks (`test-pool.ts`, `journey.ts`);
- both approval paths, elicitation accepted and declined and the token
  fallback, on a throwaway dataset (`plan-confirm.spec.ts`);
- the create journeys: `dataset_create`, `smb_share_create`,
  `nfs_share_create`, `user_create` and `group_create`, each planned,
  confirmed and read back through the catalog's own read tool and the
  suite's client (`dataset-create.spec.ts`, `smb-share-create.spec.ts`,
  `nfs-share-create.spec.ts`, `user-create.spec.ts`, `group-create.spec.ts`);
- the storage journeys: `dataset_set_property`, `dataset_set_quota`,
  `dataset_rename`, `dataset_set_permissions`, `snapshot_set_hold` and
  `snapshot_clone`, the same way, each on a dataset the spec makes
  (`dataset-set-property.spec.ts`, `dataset-set-quota.spec.ts`,
  `dataset-rename.spec.ts`, `dataset-set-permissions.spec.ts`,
  `snapshot-set-hold.spec.ts`, `snapshot-clone.spec.ts`);
- the sharing and account journeys: `smb_share_update`, `nfs_share_update`,
  `share_set_enabled`, `user_update` and `user_set_locked`, the same way,
  each on a share or account the spec makes (`smb-share-update.spec.ts`,
  `nfs-share-update.spec.ts`, `share-set-enabled.spec.ts`,
  `user-update.spec.ts`, `user-set-locked.spec.ts`);
- the task and service journeys: `snapshot_task_create`,
  `scheduled_task_set_schedule`, `scheduled_task_set_enabled`,
  `snapshot_task_run`, `automated_task_set_enabled`,
  `pool_scrub_task_create`, `pool_scrub_task_update`, `pool_scrub_run`,
  `service_control` and `service_set_start_on_boot`, the same way
  (`snapshot-task-create.spec.ts`, `snapshot-task.spec.ts`,
  `automated-tasks.spec.ts`, `pool-scrub.spec.ts`, `services.spec.ts`);
- the block storage journeys: `iscsi_target_create`, `iscsi_target_update`,
  `nvmeof_subsystem_create` and `nvmeof_subsystem_update`, the same way
  (`iscsi-target-create.spec.ts`, `iscsi-target-update.spec.ts`,
  `nvmeof-subsystem-create.spec.ts`, `nvmeof-subsystem-update.spec.ts`);
- the VM journeys: `vm_create`, `vm_update`, `vm_device_order_set`,
  `vm_device_add`, `vm_device_update`, `vm_device_detach`, `vm_clone`, `vm_start`, `vm_console_write`, `vm_restart`, `vm_stop`,
  `vm_disk_image_import` and `iso_download`, the same way
  (`vm-create.spec.ts`, `vm-update.spec.ts`, `vm-device-order.spec.ts`,
  `vm-device-edit.spec.ts`,
  `vm-clone.spec.ts`, `vm-power.spec.ts`, `vm-disk-image-import.spec.ts`,
  `iso-download.spec.ts`);
- the app and container journeys: `apps_pool_set`, `app_install`,
  `app_stop`, `app_start`, `app_upgrade`, `app_rollback`, `container_start`,
  `container_restart` and `container_stop`, the same way (`apps.spec.ts`,
  `container-power.spec.ts`);
- the alert, certificate, job, cloud sync and disk journeys: `alerts_dismiss`,
  `alerts_restore`, `alert_class_set`, `certificate_csr_create`,
  `job_abort`, `cloudsync_run` and `disk_identify`, the same way
  (`alerts.spec.ts`, `certificate-csr-create.spec.ts`, `job-abort.spec.ts`,
  `cloudsync-run.spec.ts`, `disk-identify.spec.ts`);
- the disruptive journeys, on an appliance only: `system_reboot`,
  `boot_environment_activate`, `replication_run` and
  `pool_device_set_online`, the same way, and `system_update_apply`
  planned only (`system-reboot.spec.ts`,
  `boot-environment-activate.spec.ts`, `replication-run.spec.ts`,
  `pool-device-set-online.spec.ts`, `system-update-apply.spec.ts`);
- the pairing table: for every mutating tool, the read tool an agent
  confirms it with, or why none can (`pairings.ts`);
- the optional appliance revert around a spec that needs one (`reset.ts`);
- the read-only sweep over every read-only tool (`read-only.spec.ts`).

`tests/truenas/`, run by `yarn test:truenas` after `yarn build`
(`vitest.truenas.config.ts`), not in `verify` (where it runs in CI is
below). The specs
there that need no system are listed in `tests/truenas/system-free.ts`:
`yarn test` runs them and `yarn test:truenas` leaves them out, so its tally
counts only specs that talk to a system. It is the one tier
with nothing substituted: it writes a config for one real system and spawns
`dist/cli.js` over real stdio, driven by the MCP SDK `Client`, so the core's
own `ClientFactory` connects. The system comes from the environment:
`TN_HOST`, `TN_USERNAME` and `TN_API_KEY` (the core accepts API keys only),
plus `TN_ALLOW_SELF_SIGNED=1` for a self-signed certificate. Those are the
names `truenas-appliance-runner` puts in a job's environment, except the key,
which it does not mint. Without them every test skips, and the run prints
which variables are missing, so a skip cannot pass for a green run.

**Capabilities** (`tests/truenas/capabilities.ts`), after truenas/webui's
environment contract. Global setup works out once what the system can do,
from the live system where it can and from the environment where it can't,
and provides the answers to every spec:

| Capability | Present when |
| --- | --- |
| `appliance` | the system can be reverted: `TN_BASELINE` set and `truenas-appliance` on `PATH` (as for the reset) |
| `pool` | there is a test pool to write in: `TN_TEST_POOL`, or permission to create one (an appliance, or `TN_CREATE_POOL=1`) |
| `virtualization` | `vm.virtualization_details` reports `supported` |
| `ha` | `failover.licensed` is true |
| `nvmeof` | `TN_NVMEOF=1` declares it, and `nvmet.global.config` answers: nothing the middleware reports says whether NVMe-oF works on a system |
| `egress` | the system reaches Docker Hub (`app.image.dockerhub_rate_limit` answers with no error); the app catalog, on GitHub, is not checked separately |
| `containers` | `container.query` answers: the suite makes and removes containers through `container.*`, which TrueNAS 27 added |
| `older-app-version` | the suite can add an app version below the catalog's newest, for `app_upgrade` and `app_rollback` to move between: `appliance` is present, `TN_SSH` names the system's ssh as `host:port`, `TN_USERNAME` is set, and `ssh` and `ssh-keygen` are on `PATH` (see the app journeys) |

A read that fails or takes over 20 seconds makes its capability missing,
naming the failure; it never fails the run. A spec or a single test declares
what it needs with `needs(...)` (`tests/truenas/needs.ts`):
`needs('virtualization').describe(...)` or `needs('egress').it(...)`. Where
one is missing it skips before any of its hooks run. Every spec that writes
in the test pool needs `pool`, and one that changes the system itself needs
`appliance` (see the disruptive journeys). A run declares what it requires in `TN_REQUIRE`, a
comma-separated list: a required capability that is missing fails global
setup, naming it and why, and so does a name that is no capability. With no
`TN_REQUIRE` nothing is required, and a run against your own VM skips only
what it can't do. The run ends by printing each capability as present or
missing, and how many tests skipped for each missing one
(`capability-reporter.ts`), so a skip that never goes away gets noticed.
`tests/truenas/capabilities.spec.ts` checks the requirement, the skip reason
and an unknown name without a system, in `yarn test`.

**The output** reads like truenas/webui's e2e suite: `list-reporter.ts`
(the lines are in `list-format.ts`) is modelled on webui's
`e2e/support/list-reporter.ts`, which follows Playwright's list reporter. The run
opens with `Running N test files using 1 worker`, counting files because
vitest knows no test count yet. Each test then gets one line as it finishes:
its mark (`✅` passed, `❌` failed, `➖` skipped), a running index, the
duration in Playwright's format (`999ms`, `3.9s`, `3.9m`) padded inside `[ ]`,
and `file:line:col > describe > title`:

```
✅   12  [  3.9m] > tests/truenas/pool-scrub.spec.ts:41:3 > pool_scrub_run > pauses a scrub
➖   13  [   0ms] > tests/truenas/pool-scrub.spec.ts:58:3 > pool_scrub_run > resumes it [the scrub had finished before it could be paused]
```

A skip keeps its `context.skip(note)` reason in brackets after the title,
the one place it differs from webui on purpose. The run ends with every
failure in full and numbered: message, the source around the line, and the
stack without `node_modules` frames. A failed `beforeAll` or `afterAll` is
listed under its suite, and a module that fails to load under its file; a
journey's setup runs in its hooks, so that is how a spec usually fails. The
tests a failed `beforeAll` kept from starting get no line and count as did
not run. Then come the `Slow test file:` lines for files of five minutes or
more, what the run did to each mutating tool (below), the capability
summary, and the tally in Playwright's words (`N failed`,
`N interrupted` and `N flaky` each with their tests, `N skipped`, `N did not
run`, `N passed (duration)`, and `N errors were not a part of any test` when
there were any). A spec's own console output passes through as written.
The revert's lines and each spec's `NODE_TLS_REJECT_UNAUTHORIZED` warning still
fall between the test lines: they come from processes the reporter does not own.
`tests/truenas/list-reporter.spec.ts` checks the format, and a nested vitest
run over `tests/truenas/fixtures/list-reporter/`, in `yarn test`.

**What the run did to each tool.** That a spec calls a mutating tool
(`pairings.spec.ts`) does not mean a run reached it, so the run also prints
a count and one line per mutating tool in the catalog, the least covered
first (`tool-reporter.ts`, the lines in `tool-coverage.ts`), for example:

```
tier 4 mutating tools: 53 changed the system, 1 planned only, 4 skipped, 1 not reached
  skipped             alerts_dismiss — the system has raised no alert it reports as not one-shot, …
  planned only        system_update_apply — also skipped: …
  changed the system  pool_scrub_run — also skipped: the scrub had finished before it could be paused, …
```

A journey records each tool it planned (`planOnly`, `decline`, or the plan
of an `actThenRead`) and each whose confirmed call returned `SUCCESS` on
the test, or on the suite where a hook made the call, as `ensureTestPool`
does. A tool is `changed the system` where any test recorded a change,
`planned only` where tests recorded only plans, `skipped` where neither but
a test whose source calls it skipped, and `not reached` where its tests
failed or never started. Each line also gives the reason every skipped test
that calls the tool gave, or the capability it lacked, so a variant that
skipped beside one that ran, such as a scrub's pause, is seen too. A test's
source runs from its line to the next test or suite in its file.
`tests/truenas/tool-coverage.spec.ts` checks it, and a nested vitest run
over `tests/truenas/fixtures/tool-reporter/`, in `yarn test`.

**From a password to a key.** An appliance hands out `TN_PASSWORD`, not a
key, so `yarn workspace @truenas/mcp run truenas:key` runs before the suite
(`tests/truenas/bootstrap-key.ts`). It signs in with `TN_HOST`, `TN_USERNAME`
and `TN_PASSWORD` through `@truenas/api-client`, creates a key for that user
with `api_key.create`, named `truenas-mcp-e2e-<timestamp>`, and hands over
`TN_API_KEY` and `TN_API_KEY_ID`:

- under GitHub Actions (`GITHUB_ENV` set), it prints `::add-mask::` for the
  key, its only stdout line, then appends both to `GITHUB_ENV`;
- otherwise to the file `--out FILE` names, as `NAME=value` lines, mode 0600
  (see Running it against your own VM).

`--delete` signs in the same way and deletes the key `TN_API_KEY_ID` names,
refusing one whose name lacks the `truenas-mcp-e2e-` prefix, so runs against
a long-lived VM do not pile up keys. A self-signed certificate is accepted
only with `TN_ALLOW_SELF_SIGNED=1`, as for the suite. The key is never on a
command line, and an error message has the password and key cut out.
`tests/truenas/api-key.spec.ts` checks the masking, the file mode and the
delete guard without a system, and runs in `yarn test`.

**Connecting** (`system.spec.ts`): connect, `tools/list`, and `system_info`
answering `SUCCESS` with a hostname, its `version` the same text as
`system_update_status`'s `current_version` in the same session, then a check
that the API key appears in none of the command line, stderr, the trace or
the audit log.

**The test pool** (`tests/truenas/test-pool.ts`). Every spec that writes
does so only in the test pool: the one `TN_TEST_POOL` names, or one the run
creates. Naming `boot-pool` or `freenas-boot` fails the run rather than
skipping. A fresh appliance has only its boot pool, so with `TN_TEST_POOL`
unset the suite makes a pool itself, which erases the disks it takes, and
so only where that is allowed: always on an appliance (`TN_BASELINE` set and
`truenas-appliance` on `PATH`, as for the reset), and elsewhere only with
`TN_CREATE_POOL=1`. Without either the `pool` capability is missing and the
mutating specs skip, and the run says why. Global setup names the pool
`truenas-mcp-e2e-pool-<time>` and prints it. Each mutating spec, after any
revert, makes the pool if it is not there, which is on the first spec only:
on an appliance that spec then snapshots the system as `pooled`, and every
later revert goes there, pool and all (see Resetting an appliance), so
`pool_create` runs once per run. `ensureTestPool`
(`tests/truenas/journey.ts`) reads the disks through
the suite's own client, takes the first two that are in no pool, not a boot
disk and listed as unused with no exported pool on them, and fails the spec
with fewer than two. It runs `pool_create` through `dist/cli.js` with
`requireElicitation: false`, as one mirror of the two disks by name and
serial, as a create journey (below): the call without a token returns a
plan naming the pool and each disk with its serial, and creates nothing;
the confirmed call returns one `SUCCESS` with the job ended in success and
the pool found, and the audit log holds an `execute` event. Then
`storage_pool_topology` and the suite's own client each read the pool's
disks off the system and check they are the two the plan named. Global
teardown exports the pool with `destroy`, pass or fail, and fails if it is
still there. `tests/truenas/test-pool.spec.ts` checks when the suite may
create a pool and the boot-pool refusal without a system, in `yarn test`.

**The approval paths** (`plan-confirm.spec.ts`) run `snapshots_create`
against the real system on both paths, as create journeys (below). The spec
creates a dataset in the test pool through `@truenas/api-client`
(`tests/truenas/admin.ts`), then:

- the default path, declined: a client that advertises elicitation, with
  `requireElicitation` unset, declines the plan it is sent. The answer says
  nothing ran and carries no token, the audit log holds a `plan` event and no
  `execute`, and neither `snapshots_list` nor the suite's client shows a
  snapshot;
- the default path, accepted: the same client accepts, and the one call
  returns the snapshot created, with no token anywhere in its answer, and an
  `execute` event in the audit log;
- the fallback, tier 2's approval path step for step: planned, confirmed with
  the token, and the token refused a second time.

Each snapshot is read back through `snapshots_list` and the suite's client.
Only the spec's own `tier4-` snapshots count, so a periodic snapshot task on
the pool cannot fail it.

**The create journeys** (`tests/truenas/journey.ts` and one spec per tool)
follow the fallback for every mutating tool the suite calls, unless named
below, and act then read, as an agent does: it confirms its own work with
the catalog's read tools, not with a client of its own. Each skips without a
test pool, reverts first only where the rule below says, and runs its tool through
`dist/cli.js` with `requireElicitation: false`, all in one session
(`actThenRead`). A spec's journeys share that session
(`journey-sessions.ts`): starting `dist/cli.js` and connecting takes about
3.6 seconds on the appliance, where a call takes tens of milliseconds. It
opens at the spec's first call, one per approval path, and closes in
`afterAll` before any revert, so each call reads only the audit events
written since it began. `plan-confirm.spec.ts` and `ensureTestPool` start a
fresh process for each call instead, so startup and the first connection stay
covered ahead of a mutating call:

1. the call without a token returns a plan naming the thing, and changes
   nothing;
2. the confirmed call returns one `SUCCESS`, the audit log holds an
   `execute` event for the tool, and the same token used again is refused
   (`Unknown confirmation token`, audited as `denied`);
3. the tool's paired read tool (`pairings.ts`), called next, shows a row
   holding what the plan named, found by the pairing's field;
4. the suite's own client reads the key field off the system as well, so a
   mistake the tool and its read tool share (they often share helpers)
   cannot pass.

A journey with `approval: 'elicitation'` takes the default path instead,
from a client that advertises elicitation against a config that leaves
`requireElicitation` unset: one call, in which the plan arrives as the
elicitation's message for step 1, the client accepts, and the call's own
answer holds the `SUCCESS` and no token, with no reuse to refuse. Steps 3
and 4 are the same. Two journeys take it: the accepted `snapshots_create` in
`plan-confirm.spec.ts` and `app_install` in the app journeys, a long job, so
that the answer and the execution are shown to fit in one call against a
real system. Every other journey, and `ensureTestPool`, takes the fallback.

Everything a journey makes is named `truenas-mcp-e2e-<tag>-<time>`, so a
long-lived VM can be cleaned up by name, and teardown removes it by name,
pass or fail, failing if any of it is left.

**The pairing table** (`tests/truenas/pairings.ts`) gives every mutating
tool the read tool that confirms it and the field that proves the change,
or `unreadable` with the reason, and the capabilities the change needs.
An unreadable entry is a gap in the catalog, not in the tests: an agent
cannot see that change at all, and each has an issue of its own.
`pairings.spec.ts`, in `yarn test`, fails when a mutating tool in the
catalog has no entry, so a new tool cannot land without deciding how an
agent confirms it. It also fails when no tier-4 spec calls a mutating tool
(any `tests/truenas/*.spec.ts` that `yarn test` does not run, and
`journey.ts`, which calls `pool_create`), unless `UNTESTED` in `pairings.ts`
lists it with the reason; and when a tool listed there is called after all.
A call is the tool named as an `actThenRead`'s `tool`, `planOnly`'s or
`decline`'s first argument or a `callTool`'s `name`, outside a comment line.
Whether a run reached each one is in the run's own last lines (see What the
run did to each tool).

- `dataset_create` makes a filesystem dataset under the pool three times:
  with the name alone; with `comments`, `compression`, `atime`,
  `recordsize`, `quota_bytes` and `refquota_bytes`, each read back as set on
  the dataset (`storage_list_datasets` asking for the properties, source
  `LOCAL`; the quotas in bytes and `comments` through the suite's client,
  since no read tool reports `comments`; the refquota is 1 GiB, the least
  TrueNAS takes other than 0); and with `share_type` SMB, whose preset the
  suite's client reads back as case-insensitive names.
- `smb_share_create` shares a dataset the spec makes. TrueNAS refuses an SMB
  share until a local account has SMB access, which `user_create` cannot
  give, so the spec first makes one through the suite's client with a random
  password nobody keeps. It passes `start_service: false`, so the SMB
  service is left as it was.
- `nfs_share_create` exports a dataset the spec makes, read-only and only to
  `192.0.2.0/24`, a documentation range.
- `user_create` puts the account in a primary group the spec makes first,
  since the tool creates no group.
- `group_create` makes a group with no members.

The storage journeys change something the spec makes first through the
suite's client, a dataset and, for the snapshot tools, a snapshot of it:

- `dataset_set_property` sets `compression` to ZSTD, read back through
  `storage_list_datasets` asking for `compression`, its value (compared
  ignoring letter case) and source `LOCAL`.
- `dataset_set_quota` sets a 1 GiB `quota`, read back through
  `datasets_quota_report`.
- `dataset_set_permissions` gives the dataset to an account the spec makes,
  in that account's primary group, with mode 750, read back through
  `dataset_permissions` and the suite's client. The same spec has
  `dataset_create` make a second dataset with that owner, group and mode,
  read back the same way. Teardown destroys both datasets before the account.
- `dataset_rename` renames the dataset; `storage_list_datasets` lists the new
  name and not the old one (`gone` in `actThenRead`).
- `snapshot_set_hold` places TrueNAS's hold and then releases it, each read
  back through `snapshots_list` with `report_held`, while the suite's client
  reads every hold tag. Then it does both again with `recursive`, on a
  dataset with a child and a snapshot of each under one name, reading the
  child's snapshot back, which only the recursion reaches. Teardown releases
  a hold left behind before the dataset goes, since a held snapshot cannot be
  destroyed.
- `snapshot_clone` clones the snapshot beside the dataset, read back through
  `storage_list_datasets`; teardown destroys the clone first, since it pins
  the snapshot.

The sharing and account journeys change something the spec makes first
through the suite's client:

- `smb_share_update` sets a share's comment, `readonly` and `browsable`.
  `shares_list` shows the comment only, so the other two are read through
  the suite's client.
- `nfs_share_update` widens an export from `192.0.2.0/25` to `192.0.2.0/24`,
  so it stays on a documentation range, and makes it read-only.
  `shares_list` shows the comment it also sets; the networks and `ro` are
  read through the suite's client.
- `share_set_enabled` switches off an SMB share, then, in a describe of its
  own, an NFS export: `shares_list` finds a row by `id`, which a share of
  each protocol can hold at once.
- `user_update` changes an account's full name and shell and puts it in a
  second group the spec makes, which holds no privilege.
- `user_set_locked` locks an account, then unlocks it. Asked to lock the
  account the suite signs in as, its plan fails, naming that account, and
  nothing is locked (`planOnly` in `journey.ts`).

The task and service journeys work on tasks scheduled only on a weekday
three days on in UTC (`quietWeekday` in `journey.ts`), which is neither today
nor tomorrow in any timezone, so none fires during a run. They check that each plan that enables, reschedules or runs a
task states what it deletes (truenas-mcp#71):

- `snapshot_task_create` makes a task with a two-week retention for a
  dataset the spec makes; its plan leads with the retention.
- On such a task the spec makes itself, `scheduled_task_set_schedule`
  reschedules it, `scheduled_task_set_enabled` switches it off and on, and
  `snapshot_task_run` runs it: `tasks_recent_runs` shows the job by the id the
  run returned (`readArgs` and `reads` as functions of the confirmed value in
  `actThenRead`), and `snapshots_list` the snapshot it took. The reschedule,
  the enable and the run each state the retention.
- On a disabled cron job running `true`, the same two tools reschedule it and
  switch it on and off, read back through `automated_tasks_list`'s
  `cron_jobs`, as the pairing's note says (`through` in `actThenRead`).
  `automated_task_set_enabled` switches a POSTINIT init/shutdown script on
  and off.
- On a disabled rsync task that deletes nothing and would push a dataset the
  spec makes to a module on 127.0.0.1, the same two tools reschedule it and
  switch it on and off, read back through `automated_tasks_list`'s
  `rsync_tasks`. It is never run, so nothing need listen there.
- The cloud sync and replication kinds run on the tasks `cloudsync_run` and
  `replication_run` already make, after each run (below).
- The `cloud_backup` kind has no journey: creating a cloud backup task
  initialises its restic repository at the remote end, as read from the
  TrueNAS source (unconfirmed), and the appliance has no S3-compatible remote
  to hold one.
- `pool_scrub_task_create` makes a scrub task on the test pool and
  `pool_scrub_task_update` reschedules and disables it. TrueNAS allows one
  per pool, so the spec first removes the pool's own and teardown puts it
  back.
- `pool_scrub_run` starts a scrub, which `storage_scrub_history` shows newer
  than the last, found by its start time. Where it is still running, it is
  paused and then stopped; on a pool this small it has usually finished,
  before the pause or as it lands, and that test skips, saying so. Teardown
  stops a scrub still under way.
- `service_control` starts, restarts and stops FTP, and
  `service_set_start_on_boot` turns its start at boot on and off. The
  restart reads `RUNNING` on both sides, which is what one that worked reads
  as. Nothing else in the suite uses FTP; the
  spec stops it first where it runs, and teardown puts back what it found.

The alert, certificate, job, cloud sync and disk journeys
(`tests/truenas/admin-system.ts` holds the suite's side of them):

- `alerts_dismiss` dismisses an alert and `alerts_restore` restores it, read
  back through `alerts_list`'s `dismissed`. No API call raises an alert on
  demand, so the spec takes the first one the system reports as not
  one-shot (`one_shot: false`; dismissing a one-shot alert deletes it),
  restoring it first where it is dismissed, and skips, saying so, on a
  system that has raised none. Teardown leaves the alert as it found it.
- `alert_class_set` sets `ZpoolCapacityWarning` to level `CRITICAL` and
  policy `DAILY`, read back through `alert_settings`' `class_overrides`.
  Teardown writes the whole per-class map back as read before.
- `certificate_csr_create` makes a signing request, which `certificates_list`
  lists by name. No tool deletes one, so teardown does, through the suite's
  client.
- `job_abort` aborts only data-movement jobs that report themselves
  abortable, so it cannot stop a scrub, and TrueNAS 28 reports a
  `replication.run` job as not abortable. A cloud sync sees an abort only
  while rclone runs, not during its pre-script. So the spec makes a cloud
  sync task that pulls into a dataset over HTTP from a port on the system
  itself, where its pre-script starts a listener that accepts and never
  answers. It starts the task through the suite's client and aborts the run
  while rclone waits there, so it copies nothing; `tasks_recent_runs`
  reports the job, which no task schedule started, by its id as `ABORTED`.
  Where the run ends before the abort, the test says so and skips. Teardown
  aborts a run still going, then removes the task, its credential and the
  dataset; the listener exits on its own after five minutes.
- `cloudsync_run` runs a cloud sync task that pulls, in `COPY` mode, over
  HTTP from a port on the system itself into a dataset the spec makes. Its
  pre-script writes one file into a second dataset and serves it there with
  Python's `http.server`, first stopping one an earlier run left on the
  port, and returns once the file is served. Once the job has ended in `SUCCESS`,
  `cloudsync_tasks_list` reads the task `SUCCESS` with no error, and the
  suite's client lists the file in the destination. Then
  `scheduled_task_set_schedule` moves the task to a quiet weekday and
  `scheduled_task_set_enabled` switches it off and on, each read back through
  `cloudsync_tasks_list`. The target needs no
  internet, but the spec needs `egress` as the pairing does. Teardown removes
  the task, its credential and both datasets; the server exits on its own
  after two minutes.
- `disk_identify` turns the locate light of the first disk whose enclosure
  slot reads `OFF`, and does not report that it cannot light, on and then
  off, each read back through `disks_list`'s `identify_light`. A system with
  no managed enclosure, such as the appliance runner's VM, has no such disk,
  and that test skips, saying so; there the plan is checked to refuse a disk
  no slot lists instead (`planOnly`). Teardown turns off a light left on.

The block storage journeys make what they change through the suite's
client (`tests/truenas/admin-block.ts`). Nothing they make serves data: no
target has an extent, no subsystem a namespace or a port, and the iSCSI
service is left as it was.

- `iscsi_target_create` publishes a target through the system's first
  portal, or, where it has none, one the spec makes listening on `0.0.0.0`,
  to any initiator without CHAP, from `192.0.2.0/24` only. `iscsi_list` shows the name and mode; the groups and
  networks are read through the suite's client.
- `iscsi_target_update` sets an alias on a target the spec makes and
  restricts its `auth_networks` to `192.0.2.0/24`. `iscsi_list` shows the
  alias; the networks are read through the suite's client.
- `nvmeof_subsystem_create` makes a subsystem admitting only the hosts
  allowed onto it, none, and lets the system derive its NQN, which
  `nvmeof_list` must report as the create did.
- `nvmeof_subsystem_update` stops a subsystem the spec makes from admitting
  any host.

The NVMe-oF journeys need `nvmeof`, which only `TN_NVMEOF=1` declares, so
they skip on the appliance runner, a VM, naming it. No workflow runs them:
the appliance job lacks `nvmeof`, and tier 3 calls no NVMe-oF tool. They run
only against a system of your own that has NVMe-oF, with `TN_NVMEOF=1` set
(see Running it against your own VM).

The VM journeys make what they change through the suite's client
(`tests/truenas/admin-vm.ts`), under a dataset each spec makes in the test
pool. A machine has one vCPU, 256 MiB, no display, and a disk on a 16 MiB
zvol with nothing on it: a guest needs no operating system to start and
stop, and sits in its firmware. The middleware takes only letters, digits
and `_` in a VM's name, so a machine is named `truenas_mcp_e2e_<tag>_<time>`
(`e2eVmName` in `journey.ts`). Teardown deletes each machine with its zvols,
stopping it first, then the dataset.

- `vm_create` makes a stopped machine with a disk on a new zvol and a NIC on
  the system's interface whose name sorts first. `vms_list` shows its name, state,
  vCPUs, memory and autostart, and `vm_devices` the disk's zvol and the NIC's
  interface. That machine names no CPU mode, and which one TrueNAS gave it is
  not asserted; a second, made with `HOST-PASSTHROUGH`, reads back with it.
- `vm_update` gives a stopped machine the spec makes two vCPUs and twice the
  memory, then a CPU model, then `HOST-PASSTHROUGH`, which clears the model.
- `vm_device_order_set` raises such a machine's disk's boot `order` by five,
  read back through `vm_devices`; the machine keeps every device.
- `vm_device_add`, `vm_device_update` and `vm_device_detach` run in order on
  one such machine (`vm-device-edit.spec.ts`). A disk on a new zvol is added,
  refused a second attachment, detached and attached again, with the suite's
  client seeing its zvol there throughout. A CD-ROM is added, its image
  swapped and ejected, and the image file stays; the images are raw exports
  of an empty zvol, as nothing boots them. A NIC is added and its model and
  MAC address changed. No other device of the machine changes.
- `vm_clone` clones such a machine under a name the spec chooses; the clone
  has a disk of its own, and the source keeps its disk.
- `vm_start`, `vm_restart` and `vm_stop` run in that order on one machine
  (`vm-power.spec.ts`). Nothing in it answers an ACPI shutdown, so the
  restart's stop half forces it after the machine's 10-second
  `shutdown_timeout`, inside the tool's watch, and the suite's client sees a
  new process. `vm_stop` is planned graceful with no fallback and not
  confirmed: the machine outlasts the timeout, and TrueNAS then fails the
  stop's job with `ETIMEDOUT`, so that call cannot end in `SUCCESS` on a
  guest with no operating system, which needs `force_after_timeout` to
  finish. Graceful with `force_after_timeout`, it is forced off after the
  timeout, inside the watch. Forced, once the suite's client has started it
  again, it goes off at once. While the machine runs, between the start and
  the restart, `vm_console_write` presses Enter on its serial console and
  `vm_console_read` reads it back; what the firmware does with the key is not
  asserted, only that the plan states the byte sent and the console stays up.
- `vm_disk_image_import` imports a raw image into a new zvol. The suite's
  client cannot upload a file, so the spec makes the image on the system:
  a zvol exported with `vm.device.convert`.
- `iso_download` writes a small `.iso` into a dataset the spec makes. The
  server under test downloads where it runs, so the spec serves the file on
  loopback from its own process and the system needs no egress; the upload
  to the system is the leg under test, read back through
  `iso_download_status` in the same session and `filesystem.stat`.

All but the import and `iso_download` need `virtualization`, which is what
`vm.virtualization_details` reports. Whether the middleware defines a VM on a
system without it is not established, so `vm_create`, `vm_update`,
`vm_device_order_set`, `vm_device_add`, `vm_device_update`,
`vm_device_detach` and `vm_clone` need it as well as the power tools. The import runs `qemu-img`,
not a guest, and it and `iso_download` need only `pool`. On the appliance runner,
`truenas-appliance-runner` boots the appliance under KVM with `-cpu host`, so
it sees the runner's virtualization extensions where the runner's own KVM
passes them on to a nested guest; whether it does was not established
(unconfirmed), and the capability line at the end of each run says. Where it
is missing the VM journeys skip there, naming it. A machine this size needs
no more than the runner's default 6144 MB for the appliance
(unconfirmed), so the job sets no `memory-mb`.

The app journeys (`apps.spec.ts`) run in order on one application, each
starting where the last left it. The suite's client makes nothing for them
beyond what the tools do, and reads every change back
(`tests/truenas/admin-apps.ts`):

- `apps_pool_set` chooses the test pool for applications. It only chooses
  a pool where none is, so on a system whose applications already use one
  it skips, saying so, and the rest run only where that pool is the test
  pool. `app_engine_status` shows the pool.
- `app_install` installs IT Tools (`it-tools`, one small nginx image with no
  secret in its form) at the second-newest version the catalog lists as
  healthy and supported, or at its only one, with no folder attached, once
  the engine is up and the catalog synced. Where the catalog lists one
  version and `older-app-version` is present, the suite first adds a second
  (below). It is approved by elicitation, so the install runs inside the
  call that asked. `apps_list` shows its name and version, and the suite's
  client waits for it to read `RUNNING`.
- `app_stop` stops it and `app_start` starts it again; `apps_list` shows the
  state. A started app reads `DEPLOYING` until its health check passes, so
  the read after the start takes either, and the suite's client then waits
  for `RUNNING`, which `apps_list` shows too. `app_logs` then reads lines
  from its containers.
- `app_config` reads its settings after the suite's client has planted a
  unique value in its form's name/value environment list with `app.update`:
  the value must be absent and its entry reported withheld, the name shown,
  every `ix_*` key withheld, the form read (`version_details` present) and
  some setting shown. IT Tools's form marks no field private, so the
  `private` rule is checked in the base's specs only.
- `app_upgrade` moves it to the newest version and `app_rollback` back to the
  one it ran; `apps_list` shows each version. Both need `older-app-version`.

Teardown deletes the app with its images and volumes, then clears the
applications' pool where the spec chose it. All but `apps_pool_set` need
`egress`: the catalog and the images come from the internet.

**The older version.** The TrueNAS catalog keeps one version of each app
(one version directory per app in truenas/apps); `catalog.update` takes only
the trains, with the catalog's repository and branch fixed in the
middleware, so it cannot be pinned to an older commit; and `app.create`
refuses a version `catalog.get_app_details` does not list. So after its
`catalog.sync`, `app_install` edits the system's catalog clone,
`/mnt/.ix-apps/truenas_catalog`, over ssh (`tests/truenas/older-app-version.ts`):

- It makes an ed25519 key, sets it as `TN_USERNAME`'s `sshpubkey` with
  password-less sudo (`user.update`), and puts the account's previous ssh
  key and sudo commands back once the edit is done.
- Over ssh to `TN_SSH`, `sudo python3` runs `tests/truenas/older-app-version.py`,
  which copies `trains/<train>/it-tools/<newest>/` under a lower number
  (the last non-zero part one less, so 1.1.14 gives 1.1.13), sets
  `version:` in its `app.yaml`, and adds the entry to the app's
  `app_versions.json` with its `version`, `app_metadata.version` and
  `human_version` renumbered. The middleware reads `app_versions.json` from
  disk on every `catalog.get_app_details` and recomputes each version's
  `location`, so nothing needs refreshing; the suite reads the catalog back
  and fails unless it lists both.

The lower version is the newest one's files under another number, so the
upgrade and the rollback move the app between two versions that run the
same image. That is enough for the tools: the middleware copies a version's
directory into the app's own `versions/` and reads its number from
`app.yaml`, and `app.rollback` lists its targets from that directory alone.
The edit is the system's, not the test pool's, so the capability needs
`appliance`: the next revert undoes it, and so does the next `catalog.sync`
(the middleware runs one daily), which resets `app_versions.json`. The
appliance runner's action turns ssh on and exports `TN_SSH` when booted with
`ssh: 'true'`, which the appliance job passes; it also requires
`older-app-version`, so losing ssh there fails the run rather than skipping
both tests.

The container journeys (`container-power.spec.ts`) act on the container
stack (`container.*`, TrueNAS 27 and later), not on an app's containers. The
spec makes one container in the test pool through the suite's client, from
the first image the system's container image registry lists, at its newest
build, which the system downloads, and stops it where it came up running. Not
Alpine, whose busybox init ignores a graceful stop or restart. `container_start`, `container_restart` and
`container_stop` run in that order, each read back through
`container_list`. The restart runs forced and then graceful (`force: false`),
and the suite's client sees the restarted container in a new process each
time; the stop runs graceful, and then forced once the suite's client has
started the container again. On TrueNAS 27 and later `force` also sets
`force_after_timeout`, so the graceful runs are the only ones that leave the
container to go on its own. Teardown deletes the
container. They need `pool` and `egress`, not `virtualization`: a container
is not a guest of the hypervisor. The suite's client makes the container
with `container.*`, so they also need `containers`, and skip before TrueNAS
26; the appliance is later.

What the appliance runner offers these: its appliance reaches Docker Hub,
so `egress` is present there, as the capability lines at the end of its runs
show. The job boots it with the default `memory-mb`, 6144; cui runs its
apps on 8192. Whether the app engine fits in 6144 beside everything else
is (unconfirmed).

The disruptive journeys change the system itself rather than something
under the test pool, so each needs `appliance` and skips anywhere else,
naming it: what one leaves behind is undone by the revert after it, and on
a VM of your own nothing would undo it. Each still tears down
what it makes, pass or fail (`tests/truenas/admin-disruptive.ts` holds the
suite's side of them):

- `system_reboot` reboots the system for real. The plan names the boot id
  `system_reboot_info` reports. After the confirmed call the same session
  calls `system_reboot_info` until it answers with a new boot id, ten minutes
  at most (`settle` in `actThenRead`), so the server's own reconnect is what
  brings the session back (truenas-mcp#28). Then `system_info`'s
  `uptime_seconds` and the suite's client, connected afresh, each put the
  boot after the call.
- `boot_environment_activate` marks a clone of the running boot environment,
  which the spec makes, for the next boot, read back through
  `boot_pool_status`'s `active_on_reboot`; the running one stays `active`,
  and nothing reboots. Teardown marks the environment marked before again,
  then destroys the clone.
- `replication_run` runs a local task the spec makes, `LOCAL` transport,
  from a dataset in the test pool holding one snapshot to a new dataset
  beside it, unscheduled and keeping every snapshot at the target.
  The read waits for the run's job to end in `SUCCESS` (`settle`), since the
  task can read `PENDING` until the run gets going; then `replication_status`
  reads `FINISHED`, and `snapshots_list` on the target and the suite's
  client each show the snapshot. TrueNAS refuses a schedule on a task that
  is not `auto`, so the suite's client then makes it `auto` with a schedule
  on a quiet weekday, and `scheduled_task_set_schedule` moves it to another
  time that day; `scheduled_task_set_enabled` switches it off and on.
  `replication_status` reports no schedule, so the schedule is read off the
  tool's answer and through the suite's client.
- `pool_device_set_online` takes one member of a mirror in the test pool
  offline, then brings it back online, each read back through
  `storage_pool_topology`'s device `status`. A test pool with no data mirror
  whose members are all ONLINE skips, saying so; the one the run makes is a
  mirror. Teardown brings the disk back online where it is not.
- `system_update_apply` is planned and never confirmed, and needs `egress`
  too. The plan names the version `system_update_status` reports as
  available, and nothing is installed. Where no update is available, or
  whether one is could not be established, the plan's refusal says which,
  and the test skips, saying so.

`cloudsync_run` stays out: it needs real cloud credentials. `disk_identify`
stays out too (truenas-mcp#116).

**Resetting an appliance** (`tests/truenas/reset.ts`). `resetSystem()`
reverts the system to a clean state where
the runner allows it: on an appliance booted by `truenas-appliance-runner`
with a `baseline`, `truenas-appliance` is on `PATH` and `TN_BASELINE` names a
snapshot of the running VM, memory included. It runs `truenas-appliance
revert "$TN_BASELINE"`, then retries a login with `TN_API_KEY`, 2 seconds
apart, for about a minute, and fails if none succeeds. Where the run makes
its own pool, the first spec, once `pool_create` has made it, takes a second
baseline, `truenas-appliance snapshot pooled`, waiting for a login the same
way, and leaves a marker named after the pool in the temporary directory,
since each spec file runs in a worker of its own; global teardown removes
it. Every later revert goes to `pooled` instead, so the pool is already
there and its plan/confirm journey is asserted once per run. Taken after
`keyed`, `pooled` keeps the key too. Without the command, or with
`TN_BASELINE` unset or `none`, it does nothing and warns once, so the
suite runs unchanged against a VM of your own. Open the suite's own client
after a revert, not before, and give the calling hook time for the wait.

A revert takes seconds and the login after it more, so the suite reverts only
where a spec's own teardown cannot be relied on. `revertBefore` and
`revertAfter` in `reset.ts` hold the rule, and the journeys' hooks
(`useJourney`) and the sweep apply it:

- before and after a spec that declares `appliance` or `older-app-version`,
  in its describe or on any test in it: it changes the system itself, which
  only the revert undoes;
- after a spec whose setup threw, or whose teardown threw or left something
  behind, so the next spec starts from the baseline;
- before the read-only sweep (`read-only.spec.ts`), which reads the whole
  system.

Every other journey writes only in the test pool, removes what it made by
name and fails if anything is left, so it runs straight after the last one.

The revert takes the system back to the moment the baseline was taken, so a
key minted after it is gone. **Take the baseline after `truenas:key`**, as
truenas/webui retakes it after licensing; the suite does not mint a key
itself. A reset that cannot log in afterwards says so. `--delete` after the
run is unaffected: the key is in the baseline, so it is still there.
`tests/truenas/reset.spec.ts` checks the revert, the snapshot, the login
wait, the no-appliance path and when the suite reverts without a system, in
`yarn test`.

The middleware allows each unauthenticated method, login included, 20 calls
a minute from one address, and every spec logs in again from the runner's.
When the suite's own login is refused with EBUSY `Rate Limit Exceeded`,
`connectAdmin` tries it again every two seconds for up to a minute
(`tests/truenas/rate-limit.ts`), then fails with the first refusal; any other
failure fails at once. `rate-limit.spec.ts` checks it in `yarn test`.

The server under test does not wait out a refusal of its own login: it
connects before it serves, so a wait there would hold the host's startup.
The suite does it instead (`openConnected`, `tests/truenas/connected-session.ts`).
It asks each `dist/cli.js` it starts for `systems_connection_status`, and
where the rate limit refused the system, closes that process and starts
another, for the same minute, then fails with the first refusal. A system
not connected for any other reason is not retried, and the spec's first call
fails on it. `connected-session.spec.ts` checks it in `yarn test`. Tier 5's
server is started by Claude Code, so its login is not retried.

**The read-only sweep** (`read-only.spec.ts`) calls every tool the session's
`tools/list` marks `readOnlyHint`, each as its own case named after the tool,
and ends by printing every one as passed, failed or skipped with the reason.
A call passes when it asks for no confirmation (the client advertises
elicitation, so a tool that plans is caught), and answers `SUCCESS` for the
system; its value is not judged, so an empty list or a feature reported
missing passes. Tools needing no argument run first. A required argument is
read from an earlier tool's result through `ARGUMENT_SOURCES` in
`tests/truenas/sweep.ts`, keyed by argument name, not by tool: a new
read-only tool is swept with no change, and one needing an argument with no
source is skipped, naming that file. A tool that takes only some of what a
source lists reads that argument from a source of its own instead
(`TOOL_ARGUMENT_SOURCES`): `vm_console_read` only a running VM, since a
stopped one is an error. Where the system has none of the thing
(no app, no share), the tool is skipped and says so, naming the journey
that calls it against one it makes (the source's `readBy`): `app_logs` and
`app_config` in `apps.spec.ts`, `vm_logs` and `vm_console_read` in `vm-power.spec.ts` while
its machine runs, and
`share_access` in `smb-share-create.spec.ts` and `nfs-share-create.spec.ts`
for the share each made. Those calls check a value only a working call
returns: log lines, a console attach that stayed up for its wait (what the
firmware prints is not asserted), and a report naming the share. The
`vm_logs` test asserts `READ` on every version: from 26, where the system
names no log file, the tool reads the one libvirt writes under the machine's
uuid.
After the bare calls, each optional filter a read-only tool builds into its
query is sent once more and judged by its effect (`FILTER_CASES` in
`tests/truenas/sweep-filters.ts`, keyed by tool and argument set): a case
reads its arguments from what the bare calls listed, so it can say what the
filter must keep and leave out. A case that expects what a bare call listed
sends that call's window too, since a default window trails each call's
clock. `limit: 1` lists at most one snapshot, no older than the newest the bare call listed,
`failed_only` no run that succeeded, a `since` just after the oldest event
listed leaves that event out, and a reporting range is echoed back as sent.
Two filters are sent by the journeys that make what they filter on:
`app_logs`'s `container` in `apps.spec.ts`, and `snapshots_list`'s
`report_scheduled_removal` in `snapshot-task.spec.ts`, where a snapshot named
on the task's schedule names the task and the one its run takes off the
schedule names no removal. `sweep.spec.ts` checks
those decisions without a system, in `yarn test`. Other mutating tools and a
workflow are follow-ups.

#### Running it against your own VM

Any TrueNAS you can reach works, provided it runs an API version
`@truenas/api-client` supports (see the open questions). The suite reads:

| Variable | Needed for |
| --- | --- |
| `TN_HOST`, `TN_USERNAME` | everything |
| `TN_API_KEY` | the suite; or `TN_PASSWORD`, and `truenas:key` mints it |
| `TN_ALLOW_SELF_SIGNED=1` | a self-signed certificate, which a fresh VM has |
| `TN_TEST_POOL` | the mutating specs and the create journeys: a pool that is not the boot pool; without it they write in a pool the run creates, or skip |
| `TN_CREATE_POOL=1` | creating that pool off an appliance, which erases two unused disks; without it, and without `TN_TEST_POOL`, the mutating specs skip |
| `TN_BASELINE` | the reset, on an appliance only; leave it unset on your own VM. With `truenas-appliance` on `PATH` it also lets the run create its pool |
| `TN_NVMEOF=1` | declaring that NVMe-oF works on the system (the `nvmeof` capability) |
| `TN_SSH` | the system's ssh as `host:port`, for the older app version (the `older-app-version` capability), on an appliance only: the suite gives `TN_USERNAME` password-less sudo while it edits the catalog |
| `TN_REQUIRE` | the capabilities the run requires, comma-separated; one missing fails the run. Leave it unset on your own VM |

With a password, mint a key, run, and delete the key:

```bash
yarn workspace @truenas/mcp run truenas:key --out "$HOME/tn.env"
set -a; . "$HOME/tn.env"; set +a
yarn build && yarn test:truenas
yarn workspace @truenas/mcp run truenas:key --delete
```

Without `truenas-appliance` on `PATH` the reset warns once and does nothing,
so on your own VM each spec's own teardown is the only cleanup.

#### Where it runs in CI

`.github/workflows/truenas-appliance.yml`, on GitHub Actions: nightly at
05:00 UTC, on demand, and on every push to `main`, where `ci.yml`'s
`appliance` job calls it once `verify` has passed and the release waits for
it. It also calls it on every pull request that changes more than
Markdown, once both `verify` legs have passed, so a pull request that fails
the gate boots no appliance. Tier 4 runs there alone (`tier4_only`) unless
the pull request changes `tests/truenas/`, `tests/claude-truenas/`,
`tests/hosts/`, either suite's vitest config or the workflows that run
them. Never from a fork, since the runner has hypervisor access. No
pull request waits on it.

The job runs on `runs-on: truenas-appliance`, the label of the truenas
organization's GARM scale set. A repository gets a runner from it only once
the scale set's `e2e-appliances` runner group admits it. (Before the move to
truenas/mcp, the label meant truenas-connect's own scale set, which
truenas-connect/cui's `e2e.yml` uses.) Each job gets an ephemeral runner
with a copy-on-write clone of the `truenas_appliance:nightly` disk, which
`iXsystems/ux-github-workflows/.github/actions/truenas-appliance-runner`
boots, putting `TN_HOST`, `TN_USERNAME` and `TN_PASSWORD` in the job's
environment and `truenas-appliance` on `PATH`. truenas/webui's
`e2e/docs/05-ci.md` and cui's `docs/ci.md` are the reference for how that
works; this document does not restate it.

The job builds, boots the appliance with no baseline and with ssh on
(`TN_SSH`), sets `TN_ALLOW_SELF_SIGNED=1`, runs `truenas:key`, then takes the
baseline itself (`truenas-appliance snapshot keyed`, `TN_BASELINE=keyed`), so
a revert keeps the key (see Resetting an appliance), and runs `yarn
test:truenas` with
`TN_REQUIRE=appliance,older-app-version,virtualization,egress,containers`,
every capability the runner has (its `pool` follows from `appliance`), so
the run fails rather than skips if the
baseline, `truenas-appliance`, ssh, nested virtualization, Docker Hub or the
container stack is missing. It lacks `ha` and `nvmeof`, and no workflow runs
what needs them. It sets no `TN_TEST_POOL`: on an appliance the suite makes
its own pool on two of the ten unused data disks, in the
first mutating spec, then snapshots the appliance as `pooled` and every
later revert goes there, so one goes to the job's `TN_BASELINE=keyed` only
before the pool exists. On a failure it uploads the appliance's console, boot
report and middleware errors, as cui does. There is no lease to release and
no key to delete: the appliance lives and dies with its runner, and the
runner's deletion is the release.

**What no workflow runs.** These calls skip on every appliance run, and no
other workflow makes them; each run's per-tool lines say so with the reason:

- `nvmeof_subsystem_create` and `nvmeof_subsystem_update`: the runner lacks
  `nvmeof`, which only `TN_NVMEOF=1` declares.
- `disk_identify` lighting a disk: the runner's VM has no enclosure slot, so
  only the plan's refusal runs, and the tool reads `skipped`.
- `system_update_apply`: never confirmed, by design, and planned only where
  the train has an update; otherwise it skips.
- `alerts_dismiss` and `alerts_restore`: a fresh appliance has raised no
  alert that is not one-shot, and no API call raises one (the middleware's
  `alert.*` methods list, dismiss and restore). Whether the degraded mirror
  `pool_device_set_online` leaves for a moment raises one in time is
  unconfirmed.
- `pool_scrub_run`'s `PAUSE` and `STOP`: a scrub of the run's two-disk pool
  has usually finished before the pause, and nothing the suite does slows it.
  `START` changes the system on every run, so the tool reads `changed the
  system`, its line naming the skip.

### Tier 5 — Claude Code approves changes to a real TrueNAS

What only tier 5 covers is the path production takes by default, end to
end: a real host advertises elicitation, a person approves the plan in its
interface, and the server mints the token and runs the change in that same
`tools/call`, on a real TrueNAS. Tier 3 has the real host but fake systems
and only declines; tier 4 has the real system but an SDK client.

`tests/claude-truenas/`, run by `yarn test:claude-truenas` after `yarn
build` (`vitest.claude-truenas.config.ts`), reuses both:

- from tier 4, the system in `TN_*`, its global setup (capabilities,
  `TN_REQUIRE`, the test pool and its teardown), and `useJourney`: the test
  pool, the suite's own client and teardown by name. Tier 5's journeys write
  only in the test pool, so `revertBefore` reverts before neither spec, and
  the suite's reads share one `dist/cli.js` session per spec, apart from the
  one Claude Code starts;
- from tier 3, the Claude Code adapter (`adapters.ts`, which also holds the
  keys that accept), its folder trust, the PTY and terminal emulator
  (`tui.ts`, shared with `interactive.spec.ts`), and the trace.

Claude Code runs `dist/cli.js` with the server's default config, so
`requireElicitation` is unset, pinned to Haiku, with only the tool under
test allowed. Each journey (`claude.ts`, `journeys.ts`) prompts for one
call, waits for the server's `elicitation/create`, checks the `tools/call`
arguments in the trace and the plan's text, and only then presses Enter on
Claude Code's `Accept`, or Esc. It then checks the call's answer, the audit
log, and the change through the pairing's read tool and the suite's client:

- `snapshots_create`, accepted (`storage.spec.ts`);
- `dataset_create`, accepted;
- `snapshots_create`, declined: the gate's answer that nothing ran, no
  `execute` event, and no snapshot through either read;
- `vm_start`, accepted, a job watched inside the call, so one call lasts
  through the answer and the job (`vm-start.spec.ts`, which needs
  `virtualization`).

Every journey then checks that no confirmation token, nor its name, is in
any `tools/call` answer in the trace or in any user turn of Claude Code's
session transcript, which is where it puts the tool results the model
reads. The transcript is checked only once it holds the call's answer, so
one not yet written, or in a shape the suite does not read, fails rather
than passes. `transcript.spec.ts` checks that reading without a host, in `yarn
test`. Without `claude` on `PATH`, or with neither `ANTHROPIC_API_KEY` nor
`CLAUDE_CODE_OAUTH_TOKEN` set, every test skips and global setup says why.

**Adding a system** (`new-nas.spec.ts`) is the one journey that starts from
no system: the server's config is `{ "systems": [] }`, mode `0600`, with
`new_nas` and `system_info` allowed. The model calls `new_nas` with the
tier-4 host and a name; the server's `elicitation/create` is URL-mode, and
`acceptUrl` (`claude.ts`) accepts Claude Code's `wants to open a URL`
prompt, whose buttons read `Accept  Decline`, or `Open in browser  I'm
done, continue  Decline` where Claude Code has the person say when the
page is done. Claude Code may try to open a browser; the suite instead
answers the page at the trace's URL with `tests/helpers/web-page.ts`:
writable, the key kept in the config file, the certificate pinned where
`TN_ALLOW_SELF_SIGNED` is set, and the suite's own `TN_USERNAME` and
`TN_API_KEY` pasted, so no key is created on the system and it needs no
revert. It checks that the answer says the system was added, that the
config file holds it with that key and is still mode `0600`, and that a
second prompt's `system_info` on it succeeds in the same session; then that
the key is in neither the trace nor Claude Code's transcript, once the
transcript holds the `system_info` answer.

**Runtime and cost.** Each journey prints a `tier 5:` line with its seconds,
the tokens its transcript records, and what they cost at Haiku 4.5's list
prices; `vm_start` also prints how long the call took after the keypress.
On the first appliance run (Claude Code 2.1.332), the four journeys took
13s, 34s, 10s and 16s and cost about $0.40 together; `vm_start` answered 5s
after Enter. The suite step took two minutes and the whole job five, most
of it the boot.

**What was settled, and how** (truenas-mcp#174):

1. **Focus Accept, then Enter.** Enter confirms the focused button of
   Claude Code's approval dialog (`acceptKeys` in `adapters.ts`), and which
   button is focused first changed between releases: up to 2.1.337 the
   dialog opened as `❯ Accept    Decline`, and from 2.1.339 it opens as
   `Accept  ❯ Decline`, so Enter alone declined (truenas/mcp#43). Left
   toggles the focus, so `focusAccept` (`claude.ts`) reads the button row on
   screen and presses Left only until it shows Accept focused
   (`acceptFocus` in `adapters.ts`), then sends Enter. The suite asserts the
   answer in the trace is `accept`. On the second appliance run Enter was
   dropped in two journeys and the gate waited out its five minutes, so
   `answer` sends the keys again, every five seconds and up to five times,
   until the trace holds Claude Code's answer; the row is read again before
   each attempt, so a retry never toggles Accept away.
2. **Long calls.** Claude Code reads `MCP_TOOL_TIMEOUT` for an MCP tool call,
   whose documented default is about 28 hours. The suite sets it to ten
   minutes, above the gate's five-minute wait for the answer plus any watch,
   so a release that changes the default cannot cut the call short.
3. **The appliance runner reaches Anthropic.** The job's first step after
   the build fetches `claude.ai` and `api.anthropic.com` and fails, naming
   which, where either is out of reach. On the first run both answered.
4. **Tool search is off.** With the server's full catalog, Claude Code
   defers MCP tool schemas behind its ToolSearch tool, and `--allowedTools`
   does not shrink the list it judges by. On Claude Code 2.1.336, Haiku
   loaded `vm_start`'s schema through ToolSearch and then described the call
   instead of making it, so the server never asked for approval. The suite
   sets `ENABLE_TOOL_SEARCH=false` (`claudeEnv` in `claude.ts`), so the
   allowed tool's schema is in context from the start; tier 3 is unchanged
   (truenas/mcp#3). Without tool search, a prompt sent before the server's
   tools are listed reaches a model with none of them, and it said so in two
   of three storage journeys and in `vm_start`. So `askClaude` waits until
   the trace holds the server's answer to `tools/list` before it types.
5. **Built-in tools are off.** Before calling `dataset_create`, Haiku ran
   `jq` through Bash and stopped at Claude Code's own approval prompt for
   it, so the server never asked for approval. `--allowedTools` only skips
   prompts, so `askClaude` also passes `--tools ""`, which removes Bash and
   every other built-in tool and leaves the server's tools the only ones the
   model can call; tier 3 is unchanged (truenas/mcp#7).

**Where it runs in CI.** The `tier5` job of
`.github/workflows/truenas-appliance.yml`, beside tier 4: nightly, on
demand, on every push to `main`, where it gates the release, and on only
those pull requests that change either suite or the workflows that run
them, since it spends model credit, on an appliance of its
own, so neither tier's failure or reverts affect the other. It boots and keys the
appliance as tier 4 does, checks it reaches Anthropic, installs Claude
Code, and runs with `TN_REQUIRE=appliance,virtualization`. Without any of
the tier-3 nightly's three Claude secrets it boots nothing and says so, or,
on the release gate, fails. No pull request waits on it.

## Coverage policy

### Measured today

```
                  Stmts   Branch   note
server (all)      79.02    88.41
  server.ts      100.00    92.30
  gate.ts        100.00    92.30
  shutdown.ts    100.00   100.00
  version.ts     100.00   100.00
  trace.ts        96.55    85.71
  init.ts         95.36    87.50
  config.ts       89.10    86.88
  audit.ts        83.63    84.61
  cli.ts           0.00   100.00   tested, but by subprocess
  index.ts         0.00   100.00   re-export barrel

base (all)        84.16    94.17
  execution/       97.81    93.69
  registry/        97.77    93.22
  catalog/         96.77    95.23
  tools/           93.10    96.15
  scripts/smoke     0.00      --   manual script, not a test
  src/index.ts      0.00      --   re-export barrel
  catalog/tool      0.00      --   types only, no runtime exports
```

The headline numbers are misleading. `cli.ts` reads 0% despite having 8 tests,
because `cli.spec.ts` spawns it as a subprocess and v8 coverage in the parent
process cannot see into it. The remaining drag is two re-export barrels, a
types-only file and a manual script. Excluding those artifacts, both repos sit
at roughly 93–100% statements and 92–96% branch on real logic.

### Rules

1. **One coverage number per repo, not one per tier.** Every tier executes the
   same source files. Measuring per tier would push each tier to redundantly
   re-cover the same lines, which is the opposite of the point.

2. **Coverage is sourced from tiers 0–1 only.** Tiers 2–4 spawn processes and
   are asserted behaviourally. `cli.ts` at 0% is what counting them looks like,
   and Phases 3 and 4 add more subprocess tests, so this compounds rather than
   resolving itself.

3. **Branch is the primary gate; statements is the backstop.** This codebase is
   full of fail-closed logic (`requireElicitation !== false`, the role gate,
   token validation), and line coverage flatters it because the dangerous path
   is the one not taken. But a branch floor *alone* cannot see a file that
   loses all of its tests: v8 records no branches for an untouched file and
   reports it as 100% branch. Every gate therefore carries both floors — see
   Gates for the demonstration.

4. **Floors are set at measured level and raised deliberately, never set
   aspirationally.** A gate that fails on the day it lands gets bypassed and
   then ignored. A target above the measured figure is not a floor — it is
   work, and it needs a phase that owns it.

5. **A global average is not the gate.** A single number lets a safety-critical
   file rot while a well-covered one carries the average.

### Gates

Two, both blocking, and each carrying **a branch floor and a statements floor**:

- **Global floor** — the repo-wide figures may not decrease.
- **Safety floor** — per-file thresholds on the files where the safety model
  lives.

Global floors, set at the measured **post-exclusion** figures (which differ
from the raw numbers in the table above, since the exclusions change the
denominator):

| Repo | Measured stmt / branch | Floor stmt / branch |
| --- | --- | --- |
| `truenas-mcp-base` | 97.59 / 96.34 | 97 / 96 |
| `truenas-mcp-server` | 94.17 / 89.61 | 94 / 89 |

Per-file safety floors:

| Repo | File | Measured stmt / branch | Floor stmt / branch | Landed in |
| --- | --- | --- | --- | --- |
| server | `src/server.ts` | 100.00 / 100.00 | 98 / 98 | Phase 1 |
| server | `src/gate.ts` | 100.00 / 100.00 | 98 / 98 | Phase 1 |
| base | `src/execution/executor.ts` | 100.00 / 95.23 | 97 / 95 | Phase 1b |
| base | `src/registry/system-registry.ts` | 100.00 / 96.55 | 97 / 96 | Phase 1b |
| base | `src/execution/confirmation.ts` | 100.00 / 97.05 | 97 / 97 | Phase 1b |
| base | `src/catalog/catalog.ts` | 96.77 / 95.00 | 96 / 95 | Phase 0 |

All six now clear the 95 branch target. `catalog.ts` sits at exactly its floor
and `confirmation.ts` 0.05 above — the correct outcome of flooring at measured
level, and stable because coverage is deterministic (both repos pass on the
Node 22 and 24 CI matrix). A vitest or v8 upgrade that shifts branch accounting
will trip these two first; the fix then is to re-measure and re-floor, never to
shave the floor down.

**Why both floors.** A branch-only floor cannot detect a file that loses all of
its tests. v8 records no branches for a file nothing touches and reports it as
100% branch, which passes any branch floor. Demonstrated on the Phase 0
branches by deleting one spec and re-running:

```
executor.ts   0% stmt | 100% branch   (base, with executor.spec.ts removed)
gate.ts       0% stmt | 100% branch   (server, with server.spec.ts removed)
```

Both sail past their 92 branch floors; only the statements floor fails the
build. The same trap exists one level up — base's *global* branch figure rose
to 95.42 while the code under test shrank.

Statements floors are `floor(measured)`, except where a file already measures
100%: `server.ts` and `gate.ts` are floored at 98 rather than 100, deliberately.
The statements gate is a wholesale-loss backstop, not a full-line-coverage
mandate, and 98 leaves room for an honestly-excluded defensive line.

**Phase 0 set these floors at measured level, not at the 95 branch target.**
Five of the six were below 95 branch at the time, so landing the target as the
initial floor would have failed CI the day Phase 0 merged — exactly what rule 4
forbids. Reaching 95 is real work, and it belongs to a phase that owns it:
`server.ts` and `gate.ts` are lifted by Phase 1 as a side effect of the matrix,
and the three base files have no other phase touching them, so they get
Phase 1b.

The 95 target is a minimum, not a stopping point. When the phase that owns a
file lands its coverage above the target, the floor is set at the *achieved*
level per rule 4 — less the same headroom the statements floors use: a file
measuring 100 is floored at 98, leaving room for one honestly-excluded
defensive branch rather than mandating full coverage forever.

**On the word "ratchet".** Vitest's `thresholds` are floors, not ratchets: a
number fails on decrease but never raises itself. `coverage.thresholds
.autoUpdate` does rewrite the config with current values, but it is
deliberately **not** used here — it would mean CI rewriting a tracked file.
Floors are raised by hand, in the same PR that raises the coverage.

Vitest supports glob-scoped thresholds under `test.coverage.thresholds`, so
both gates live in `vitest.config.ts` rather than in CI scripting.

### What coverage cannot do

Coverage cannot tell you Phase 1 succeeded. 100% branch on `server.ts` is
reachable without ever testing the {no-elicitation × `requireElicitation:
false`} cell alongside a read-only call. The matrix is the deliverable; the
percentage is a regression alarm. Do not let the number substitute for the
reasoning.

## Phases

Each phase is one PR.

```
Phase 0   ->  Phase 1   (server: raises the floors Phase 0 recorded)   DONE
          ->  Phase 1b  (base:   raises the floors Phase 0 recorded)   DONE
Phase 2   ->  Phase 3                                                  DONE
          ->  Phase 4                                                  DONE
Phase 4   ->  Phase 5   (tier 3: real MCP hosts)                       DONE
Phase 5   ->  Phase 6   (multi-system at tiers 2 and 3)                DONE
```

Phases 0 through 6 have landed — their sections below are kept as the record
of what was decided and why, since the rationale still governs how the floors
are maintained. Tier 4 was built outside these phases, as tickets
(truenas-mcp#96, #97, #98, #99, #103); its CI workflow is in place, and
**what remains is confirming it reaches a runner and goes green** (see Tier 4).

### Phase 0 — coverage measurement and gates *(landed: base#5, server#7)*

Two small PRs, one per repo, since the safety-floor files span both.

**Deliverables**

- `vitest.config.ts` in both repos gains a `coverage` block.
- Exclusions, each with a comment stating why: `scripts/` and `src/index.ts`
  and `src/catalog/tool.ts` (base); `src/index.ts` and `src/cli.ts` (server).
  `cli.ts`'s exclusion comment must say it is subprocess-tested by
  `cli.spec.ts`, so a future reader does not "fix" it by deleting those tests.
- Global branch **and statements** thresholds set to the measured
  post-exclusion figures.
- Per-file branch and statements thresholds on the safety-floor files, each set
  at its **measured level** per the Gates table — not at the 95 branch target.
  Phase 0 must land green.
- `coverage.include` scoped to `src/**/*.ts`. Vitest 3 pulls unimported files
  into the denominator via the `coverage.all` default, but vitest 4 drops that
  option, and without an explicit include a new source file that no spec
  imports would stop being reported at 0%.
- CI calls the existing `test:coverage` script instead of `test`. The script
  and `@vitest/coverage-v8` are already present in both repos, so this is a
  CI-wiring change plus the config block — nothing new to install.

`src/version.ts` is deliberately **not** excluded. It has runtime code
(`createRequire(import.meta.url)('../package.json')`), so it does report, but
it already measures 100% statements and 100% branch and needs no special
handling.

**Acceptance:** CI is green on landing, and fails when any safety-floor file
drops below its recorded floor or when a global figure decreases. Both verified
by temporarily deleting a test locally — and the failure must name the file, not
just report a global miss.

A per-file threshold key that matches no file **passes vacuously**. Renaming
any safety-floor file must carry its threshold key along, or the floor silently
disappears.

### Phase 1 — protocol conformance matrix (tier 1) *(landed: server#9)*

**Deliverables**

Extend `src/server.spec.ts` from individual cells to the full matrix:

- {client advertising elicitation, client not advertising it} ×
  {`requireElicitation` unset, `true`, `false`} — six combinations.
- Read-only calls asserted unaffected in all six.
- `tools/list` annotation correctness per tool: `readOnlyHint` and
  `destructiveHint` must agree with `mutating` for every catalog entry, not
  just the sampled one.

**Acceptance:** every one of the six cells has an explicit named test. The
refusal cells assert no token is minted and `executor.execute` is not called
for the mutating tool. No new infrastructure, no production change.

**Note:** several cells already exist. Extend and reorganise rather than
duplicating — check existing test names before adding.

**Coverage side effect:** this phase is what lifts `server.ts` and `gate.ts`
from 92.30 branch to the 95 target (uncovered today: `server.ts` lines 96 and
132, `gate.ts` line 68). Raise both **branch** floors to 95 in this PR, not in
Phase 0. Leave the statements floors where Phase 0 set them.

**Outcome:** both files reached 100% branch, so the floors landed at 98 rather
than the 95 minimum — the headroom rule under Gates.

### Phase 1b — raise the base safety files to the 95% branch floor *(landed: base#6)*

Base repo. Independent of Phase 1, which is server-only.

**Problem:** `executor.ts` (92.06), `system-registry.ts` (93.22) and
`confirmation.ts` (94.11) sit below the 95 target with no other phase touching
them. Without this phase the target is aspirational, which rule 4 forbids.

**Deliverables**

Cover the outstanding branches, then raise each file's **branch** floor to 95
(leaving its statements floor as Phase 0 set it):

| File | Uncovered today |
| --- | --- |
| `src/execution/executor.ts` | 83-84, 115-116 |
| `src/registry/system-registry.ts` | 91-92, 173 |
| `src/execution/confirmation.ts` | 99-100 |

**Acceptance:** all three at or above 95% branch, floors raised in the same PR.

**Outcome:** `executor.ts` 95.23, `system-registry.ts` 96.55,
`confirmation.ts` 97.05, floored at 95 / 96 / 97 respectively. The judgement
call below was exercised once: the unreachable `no result for system` guard in
`executor.ts` was suppressed with a `v8 ignore` block carrying its proof
(`partitionByRole` assigns every target to exactly one of allowed/denied, and
`resolve` dedupes names) rather than covered by a contrived test.

**Judgement required:** look at what each uncovered branch actually is before
writing a test for it. An unreachable defensive branch is better excluded with
a comment explaining why than covered by a contrived test that exists only to
move a number. Rule 4's point is that the figure should track real assurance —
gaming it is worse than leaving the floor where it is and saying so.

### Phase 2 — mirror the `init.ts` client-factory seam onto the serve path *(landed: server#11)*

The only phase that changes production code. Agreed 2026-08-04.

**Problem:** the serve path constructs its clients with `defaultClientFactory`
and offers no way to substitute them.

Note carefully *where* that happens, because it is not where it first appears.
`connectSystems(registry, fileCredentialProvider(config))` is called at
`src/cli.ts:102`, inside **`main()`** — before serving begins. `serve()` at
`src/cli.ts:115` then receives an **already-populated registry** and never
touches client construction at all. Giving `serve()` an optional
`clientFactory` would therefore thread it nowhere: by the time `serve()` runs,
the clients already exist.

`init.ts` already has exactly the seam this phase needs, at `src/init.ts:345`:

```ts
const factory = options.clientFactory ?? defaultClientFactory;
```

wrapped in a tracking factory around its own `connectSystems` call
(`src/init.ts:341-354`). `init.ts` imports `defaultClientFactory` and
`ClientFactory`; `cli.ts` imports neither. So the accurate framing of this
phase is *mirror the `init.ts` seam onto the serve path*, not *extract
`serve()`*.

**Deliverables**

- Export a single entry point that spans **connect and serve together** — the
  `connectSystems` call currently in `main()` plus the body of `serve()`. A
  suggested shape:

  ```ts
  export interface RunServerOptions {
    configPath: string;
    tracePath?: string;
    /** Injectable for tests; defaults to the core's API-key factory. */
    clientFactory?: ClientFactory;
  }
  export function runServer(config: ServerConfig, options: RunServerOptions): Promise<void>;
  ```

- `runServer` owns: trace-file preparation, `new SystemRegistry()`,
  `connectSystems(registry, fileCredentialProvider(config), factory)`, the
  serve body, and the existing `closeAll()` rollback on startup failure.
- `runServer` **also installs each system's certificate check** (its pin or
  `allowSelfSigned`, `pinning.ts`) before connecting, because clients dial
  through the global dispatcher the checks sit in front of. Leaving that in
  `main()` while `connectSystems` moves into `runServer` would turn the
  ordering into a cross-boundary caller contract — and a caller that got it
  wrong would silently start rejecting self-signed certificates, with nothing
  in the error pointing at the cause. Keeping it in `runServer` removes the
  contract instead of documenting it.
- `main()` retains argument parsing and config loading only.
- Export `runServer` from `src/index.ts`.

**Two ordering invariants must survive the move.** Both are load-bearing and
both currently carry comments in `cli.ts` explaining why:

- The trace file is prepared *before* anything serves, so an unusable path
  fails at startup rather than killing a connected server.
- `enableTracing` is called immediately after `server.connect(transport)` with
  **no intervening `await`**, or the initialize handshake escapes the trace.

**Rationale for the shape:** the real binary and the Phase 4 fixture must drive
the *same* wiring. If the exported unit began after connect, the fixture would
have to perform its own connect, and would then no longer be testing the real
path — including that `fileCredentialProvider(config)` is the provider used and
that a connect failure closes the clients that did connect.

**Explicitly rejected:** a `TRUENAS_MCP_CLIENT_FACTORY` environment variable.
It is easier, but it is a production surface that lets anyone with environment
control swap out the connection layer. Not worth it for test convenience.

### Phase 3 — built-artifact smoke (tier 2a) *(landed: server#13)*

**Deliverables**

- `yarn build`, then spawn `dist/cli.js` directly (not via `tsx`).
- Cases: `--version`, `--help`, missing config file, unusable `--trace` path.
- CI ordering: `build` must run before this suite, either as a step or a
  separate job.

**Acceptance:** the shipped artifact starts and reports correctly. Catches
shebang loss, `bin` mapping errors, `files: ["dist"]` gaps and tsup config
regressions — none of which `tsx`-on-source can see.

### Phase 4 — stdio session e2e (tier 2b) *(landed: server#15)*

**Deliverables**

- A fixture importing the exported `runServer` (Phase 2) from `dist/`, passing
  a fake `ClientFactory` so the real connect-and-serve path runs against
  substituted clients over real stdio pipes.
- Driven by the MCP SDK `Client`.
- Assertions: initialize handshake; `tools/list`; read-only call round-trip;
  mutating call refused under the default; **stdout carries nothing but
  JSON-RPC frames**; stderr carries the startup banner; SIGTERM drains the
  audit sink; `--trace` writes frames.

**Acceptance:** all of the above. The stdout-purity assertion is the highest
value one — stray stdout writes silently break every MCP client at once, and
nothing checks for it today.

### Phase 5 — real MCP hosts (tier 3) *(landed: server#17, server#18, server#19)*

Unblocked and **independent of tier 4**: Phase 4's fixture runs `runServer`
with a substituted `ClientFactory`, so a real host can drive a real server
against a fake backend. Tier 3 needs no TrueNAS and no lab.

**What tier 3 uniquely proves.** Tiers 0–2 all drive the server with the MCP
SDK, an implementation we control. Tier 3 answers what no lower tier can: does
a *real* host advertise the capabilities we depend on, route our requests, and
answer them the way our gate assumes — and, above all, **can the elicitation
gate be bypassed by a host we do not control**.

#### Findings from a working prototype (2026-08-07)

Run against `claude` CLI headless, with the Phase 4 fixture as the server and
`--trace` as the assertion substrate. All of this is measured, not assumed.

```
clientInfo    claude-code 2.1.223
protocol      2025-11-25
capabilities  {"roots":{"listChanged":true},"elicitation":{}}
```

- **Claude Code advertises elicitation.** The `requireElicitation: true`
  default therefore does *not* refuse real Claude Code users — they get the
  in-UI approval path, which is the whole point of the default.
- **The gate fires against a real host.** A mutating call produced
  `send elicitation/create` followed by the host's answer.
- **Headless always cancels the elicitation.** Verified across
  `--permission-mode acceptEdits`, `bypassPermissions` and `dontAsk` — all
  three returned `action=cancel`. Permission modes govern *tool* approval, not
  elicitation.
- **No supported hook to answer it.** `--output-format stream-json` exposes
  `assistant`, `user`, `system`, `result` and `rate_limit_event` events; no
  elicitation event appears, so there is nothing to reply to.

#### Verifying the gate is not bypassed

This is the point of the phase, and it is a *negative* property: no mutating
tool may execute without an elicitation the user answered. Absence claims need
coverage in depth, and the bypass vectors do not all live where a real host can
see them.

```
vector                                     caught by
new mutating tool not routed via the gate  catalog + annotation checks (tier 1)
token minted without an approval           mintSpy assertions         (tier 1)
executor running without a token           confirmation tests         (base)
requireElicitation off by default          six-cell matrix            (tier 1)
gate skipped over real stdio               Phase 4 refusal test       (tier 2)
a HOST that auto-accepts unattended        -- only tier 3 sees this
```

Only the last row needs a real host. Everything above it is asserted already,
so tier 3 is not re-proving the gate — it is closing the one hole the other
tiers structurally cannot reach: a host we do not control answering on the
user's behalf.

**The headless `cancel` is the assertion, not a limitation.** Headless is
exactly the unattended case: no human is present and no plan has been shown to
anyone. A host that returned `accept` there would silently defeat the gate and
run mutations nobody approved. Claude Code returning `cancel` is the correct
behaviour, and pinning it is a genuine regression check — if a future host
version starts auto-accepting, this is the only test in the suite that would
notice.

Assertions, per host:

- the host advertises `elicitation` in its initialize capabilities;
- a mutating call causes `elicitation/create` to be sent before anything
  executes;
- **an unattended run never answers `accept`**;
- a non-accept answer executes nothing and mints no token;
- **interactively, the rendered prompt contains the plan's dataset and
  operation** — the user is shown what will change (see below).

#### Interactive: proving the human is actually shown the plan

Headless and interactive verify **different** things, and both are wanted.
Every tier below stops at the wire:

```
tier 1              the server SENDS elicitation/create
tier 3 headless     a real host ROUTES it, and never auto-accepts unattended
tier 3 interactive  the human is SHOWN it -- including what will be changed
```

The last one is load-bearing for the safety model, which rests on *the user
approved a plan they were shown*. A host could receive the elicitation, answer
the protocol correctly, and render nothing useful — the gate would be
technically satisfied and practically defeated, and nothing in tiers 0–2 would
notice because they all stop at the frame.

**Assertion:** the rendered terminal output contains the plan's own strings —
the dataset and the operation — matched as substrings taken from the plan we
generated, never against TUI chrome. Layout, colour and framing may change
freely; what must not change is that the user sees *what will be modified*
before approving.

This is not about auto-accepting. Accepting can stay manual; the check is that
the prompt reaches a human's eyes with the operation in it.

**Tooling: `node-pty` + `@xterm/headless`.** Both verified on Node 26.5.1 in
this repo's environment, and both stay in the stack everything else uses — no
Python, no `pexpect`.

```
node-pty 1.1.0    installs in ~8s, spawns a real PTY (/dev/pts/0)
@xterm/headless   pure JS, no native build
```

`node-pty` is the PTY layer behind VS Code's integrated terminal, which makes
it about as proven as this category gets. It is a native dependency, so it
needs a prebuild or a toolchain — it resolved cleanly here — and it is the one
part of this suite plausibly broken by a Node major bump. That is an argument
for keeping tier 3 off pull requests, not against the library.

`@xterm/headless` is what makes the assertion honest. Feeding PTY output to a
real terminal emulator and reading its screen buffer beats regex-stripping ANSI
out of a raw byte stream:

```
in    \x1b[1mCreate snapshot\x1b[0m \x1b[32mtank/data@test\x1b[0m
out   "Create snapshot tank/data@test"
```

So `expect(screen).toContain('tank/data@test')` asserts against what a human
sees, not against a byte stream that happens to contain it.

A zero-dependency fallback exists if a native module is unwanted:
`script -qec "<host> …" /dev/null` gives a PTY from util-linux, already present
on `ubuntu-latest`. Cruder and POSIX-only; `node-pty` is the recommendation.

**Probe status: settled 2026-08-08.** The earlier inconclusive probe's cause
was none of the suspected three: Claude Code renders a **trust-folder dialog**
in a fresh directory before the input box exists, so the typed prompt landed
in the dialog and the Enter answered it — leaving an empty input box and,
within any budget, no `tools/call`. With the dialog answered first, the
end-to-end path completes in ~15 seconds: prompt → `tools/call` →
`elicitation/create` → the rendered dialog contains the plan verbatim
(`Create snapshot "tank/data@probe2"`, arguments, target system) →
Esc declines → `action=cancel`, nothing executes. The interactive spec's
driver answers the dialog before typing; the nested-session marker was
scrubbed from the child env as a precaution but was not the cause.

#### Footnote: automating the *accept* answer

Headless Claude Code cannot return `accept` (the four probes above), and a
purpose-built client that auto-accepts would be *our* client again — which
tier 3 exists to stop relying on. Neither applies to pressing Accept in
Claude Code's interactive interface, the same stand-in for a person as the
Esc that declines, so tier 5 does that (see Tier 5). Tier 3 itself still
only declines. Below tier 5, the accept path's server-side behaviour is
covered at tier 1 across all six matrix cells, and over real stdio by the
SDK client that accepts in tier 2 (`stdio.spec.ts`) and in tier 4
(`plan-confirm.spec.ts`).

#### Harness shape — generic core, thin per-host adapter

The trace is *our server's* view of the session, so every assertion is
host-agnostic by construction. That is what makes one harness viable.

```
shared (host-agnostic)              per-host adapter (~20 lines)
  the Phase 4 fixture as server       how to declare an MCP server
  --trace JSONL as the substrate      how to run one prompt headless
  node-pty + @xterm/headless          how to launch it interactively
  the assertions below                what the client advertises
```

Each adapter supplies three things and nothing else: a config file or flag
that points the host at the fixture, an argv for a single non-interactive
prompt, and the expected capability set. A shared spec then runs every adapter
through the same checks, so adding Codex CLI or Goose later is an adapter plus
a row — not a new harness.

**Assertions, all read from the trace, none from model prose.** The prototype
demonstrated why: across two runs the model's wording differed completely
while the frame sequence was identical.

```
initialize advertises the capabilities the adapter declares
tools/list returns the full default catalog
a read-only call round-trips and returns the fixture's data
a mutating call is gated per the host's elicitation support
nothing executes without an accept
```

#### Client matrix

Verified status is marked explicitly; unverified rows are candidates, not
claims.

| Host | Headless | Elicitation | Status |
| --- | --- | --- | --- |
| Claude Code CLI | yes | yes, cancels headless | **verified 2026-08-07; interactive render verified 2026-08-08; passing in CI since 2026-11-25 (2.1.332)** |
| MCP Inspector | CLI mode | n/a | not yet probed |
| Codex CLI | likely | unknown | not installed here |
| Goose / Ollama-backed (qwen3:4b-instruct) | yes | **yes** — fails closed unattended, shape varies (error exit, or error response); never accepts | **verified by hand 2026-08-10, incl. interactive render; off in CI, never passed there** |
| Claude Desktop, IDE plugins | no | yes | manual only |

The probe that fills a row is the same three steps each time: point the host at
the fixture, run one prompt, read the initialize frame. Roughly ten minutes per
client, and it must be run before a row claims anything.

**Where it runs.** Nightly and on every push to `main`, where it gates the
release; never on PRs — it needs model
credentials, and a model-driven step is the one part of the suite that can fail
for reasons unrelated to the code. The Ollama-backed path, once a host is
installed, is the only LLM-driven option with no per-run cost.

**Scheduled: `.github/workflows/nightly-hosts.yml`** (decision 2026-08-10:
Ollama-backed, no model-API spend in CI). The nightly job builds and runs
`test:hosts` on GitHub-hosted `ubuntu-latest`, which needs no lab runner.
Goose is off unless a `workflow_dispatch` sets `goose_enabled`:
llama3.2:1b on CPU (run 38602359949) never makes the tool call in time with
the ~67k-token catalog prompt, so the Ollama install and pull are skipped
with it. `goose_model` still selects the tag when goose is turned back on;
the schedule leaves that input alone. The claude-code adapter is included when
one of three credential secrets is configured. The first two are named for
this workflow rather than reusing the review workflow's `CLAUDE_API_KEY`, so
each can be rotated or revoked independently: `TEST_HOSTS_CLAUDE_API_KEY` (an
Anthropic API key, passed to the CLI as `ANTHROPIC_API_KEY`; per-token
billing) or `TEST_HOSTS_CLAUDE_OAUTH_TOKEN` (minted with `claude setup-token`;
bills a claude.ai subscription). The third, last in precedence, is the org's
`UX_CLAUDE_CODE_OAUTH_TOKEN`, which the review workflow also uses; neither
dedicated secret is set today, so this is the one the nightly signs in with.
The job exports exactly one, in that order, so the CLI never sees an
ambiguous auth environment. Without any of them the install step is skipped
and the claude rows skip.
The job does not fail for a host that was not asked to run, except on the
release gate (`release_gate`, from `ci.yml`), where claude-code always is and
a missing credential fails the job. The adapter pins the
cheapest current model (`claude-haiku-4-5`, $1/$5 per MTok vs the default
tier's $10/$50; override via `TNMCP_CLAUDE_MODEL`) — the assertions are
trace-based and model-agnostic, and the session is two explicitly-prompted
tool calls, so per-run spend is a few cents rather than the ~$0.30 measured
on the default model.

Goose's interactive adapter is still in the suite (its TUI renders the
elicitation with the plan verbatim, probed 2026-08-10) and runs when
`goose_enabled` is set or a developer runs the suite locally. On the schedule
the human-is-shown-the-plan assertion runs for claude-code, when a credential
is configured. The invariant is asserted
shape-agnostically per elicitation — whatever the response (a decline/cancel
action, a JSON-RPC error, or nothing), it must not be an accept.

**Deliberately not covered.** Whether the *model* chooses the right tool. That
is provider behaviour, not ours, and asserting it would make the suite fail
whenever a model updates.

### Phase 6 — multi-system at tiers 2 and 3 *(landed: server#23)*

Raised 2026-08-11: the MCP is meant to drive several TrueNAS boxes, and the
tiers that touch real stdio and real hosts have only ever seen one.

**Why N=2 is not "the same test, bigger".** Everything about fan-out that is
*logic* is already asserted at tiers 0 and 1 (see "Multi-system" above), and
Phase 6 must not restate it. What N=1 structurally cannot reach is the same
thing tiers 2 and 3 exist for in general:

```
tier 2   a multi-system result crosses REAL STDIO and survives serialization
tier 3   a multi-system plan is RENDERED TO A HUMAN intact, before approval
```

The tier 3 half is the load-bearing one, and it is a real risk rather than a
box-ticking exercise. `renderPlan` (`src/gate.ts:6`) emits `Target systems: a,
b` plus one `- [system]` line per planned call, and the whole fan-out goes out
as **one** elicitation. A two-system plan is therefore several times longer
than the single-system plan we assert on today. Hosts render elicitation
prompts in a fixed-size TUI box; a host that truncates, scrolls away or
summarises the tail would show the user a plan that names fewer systems than
the token binds. The user then approves less than what runs — the same
"what you approved is what runs" property Phase 5 protects, failing at a
length the current fixture never produces.

**Deliverables**

- `tests/fixtures/stdio-server.mjs` — make the fake client per-system. Base's
  `ClientFactory` is already `(spec: SystemSpec) => Promise<…>`
  (`system-registry.ts:114`) and the fixture simply ignores the argument
  today, so this is a signature change and no new seam: `fakeClient(spec.name)`,
  with responses keyed by system name and one system configured to *fail* a
  chosen call. Divergent behaviour is the point — two identical fakes would
  prove only that the loop runs twice.
- `tests/stdio.spec.ts` — register two systems and assert over real stdio:
  a read-only `systems: "all"` returns one result per system in registry
  order, with the erroring system present as a structured `ERROR` entry
  rather than a failed call; a mutating call's plan text names both; and the
  approval path is completed — approve (or confirm with the fallback token)
  and assert one execute result per system. That last call finally reaches
  the fixture's `pool.snapshot.create` handler, parked since Phase 4 behind
  a comment reserving it "for a future approval-path test" — without it, no
  mutating fan-out *execution* ever crosses real stdio, only plans do.
- `tests/hosts/harness.ts` — `setUpFixture` writes two systems. `SESSION_PROMPT`
  already asks for `systems: "all"`, so no prompt change is needed, which keeps
  the model's job identical to today's.
- `tests/hosts/interactive.spec.ts` — extend the existing render assertion:
  today it takes the dataset and operation from our own elicitation frame and
  requires them on screen (`accumulateUntilPlanShown`). With two systems it must
  additionally require **every system name the plan targets** to appear, still
  read from the frame and never hard-coded. "Appear" means: in the terminal
  text at some point before the approve/decline keys are sent, accumulated
  across polls — not all in one snapshot. A fixed-size box that *scrolls* a
  long plan still showed it to the human and passes; what fails is a name
  that never reaches the screen at all — the truncate-or-summarise host this
  phase exists to catch. This is a deliberate semantic choice, recorded here
  so the assertion is not "fixed" into a single-snapshot check later.
  Claude Code 2.1.296 (nightly run 38461826132) is a narrower exception:
  it paints `Tool: snapshots_create` and collapses the rest of the body to
  `(+N more lines)`, so the snapshot id never reaches the buffer. That
  exception is one screen frame showing `Tool: snapshots_create`, the
  `(+N more lines)` trailer, and Accept and Decline together. Markers
  collected across earlier polls do not count. The hidden strings are not
  re-checked as substrings of the elicitation: the snapshot id and the
  targets are parsed out of that message, so asking the message whether it
  contains them cannot fail. The snapshot id must instead equal
  `${dataset}@${name}` from the `snapshots_create` arguments on the
  `tools/call` frame that preceded the elicitation. When that call's
  `systems` argument is a registry name or a list of names, it must be the
  same set as the targets; `"all"`, and an omitted `systems`, do not name
  them and are not compared.
  Each target must also appear as `- [name]` in the message's
  `API calls to be made:` section. A name that appears only on the
  `Target systems:` line does not count. A frame with no trailer still
  fails `never rendered`. The decline path is unchanged. An untargeted
  name is checked against the accumulated screen and the elicitation,
  because a collapsed body would otherwise hide it from a screen-only
  absence check (`tests/hosts/plan-render.ts`).
- `tests/hosts/headless.spec.ts` — unchanged in intent; `elicitationAccepts`
  is already per-elicitation (`harness.ts:142`), so the never-accepts
  invariant generalises without edit. Confirm it, do not rewrite it.

**Acceptance**

- Tier 2 fails if a per-system error is raised as a call failure instead of
  appearing as an `ERROR` entry alongside the healthy system's result.
- Tier 3 interactive fails if a system named in the plan does not reach the
  screen — verified deliberately by asserting a system name the plan does
  *not* target must be absent, so the check cannot pass on a substring
  accident. Because the prompt says `systems: "all"`, every registered name
  is targeted and the control name is necessarily unregistered; for the
  control to bite it must be shaped like the real names (`nas-c` against
  `nas-a`/`nas-b`), and no real name may be a prefix of another, or the
  positive checks inherit the same substring problem in reverse. A host that
  collapses the plan body (see the Claude Code note above) may keep a
  targeted name off the screen. The snapshot id then has to match the
  tools/call arguments, and each target has to appear on an API-calls line.
  An untargeted name must still be absent from the accumulated screen and
  from the elicitation.
- N=1 stays a *tested* configuration, not a promise. Tier 2 keeps at least
  one test running against a one-system config in CI — the suite writes its
  own config per test, so this costs nothing. At tier 3 a second nightly run
  per count is not worth the budget; instead nothing in the specs may
  hard-code N=2 — every per-system assertion iterates over names read from
  the config or the frames — so reverting `setUpFixture` to one system is a
  one-line local check.

**Budget.** The tier 3 timeouts were sized against single-system runs on a
CPU-bound Ollama host that already needs minutes per step. A two-system
fixture means a longer plan for the host to render and a slower session
end-to-end, so re-check the interactive budgets in the same PR rather than
letting the first nightly discover them by timing out.

**Not in this phase.** Operations *between* systems — replication A→B,
cross-fleet config comparison — are a design question, not a test gap:
`ToolContext` is `{ system }` (base `catalog/tool.ts:24`) and fan-out only
expresses *the same operation on many systems*. Recorded as an open question
below rather than solved here.

## Deferred

**CD is out of scope** while this is a prototype, revisited once tiers 0–2 have
landed and the release shape is settled. Neither repo currently has a release
config, publish job or dependency bot.

One consequence remains live and is CI rather than CD: the server pins
`@truenas/mcp-base` by commit (`git+…#main`, resolved to a commit in
`yarn.lock`), so server CI can build against a base that is behind base `main`.
At time of writing the pin is `5919e31` while base `main` is `493fea0`. A
scheduled job comparing the two, failing on divergence, would close this
without any release machinery. Not currently planned.

## Open questions — tiers 3 and 4

Carried here so they are not lost; none block tiers 0–2.

- **Open: runner access for tier 4 in truenas/mcp.** Until the move, this
  repository was `truenas-connect/truenas-mcp`, and the `default` runner
  group of truenas-connect's GARM scale set admitted it:
  `truenas-appliance.yml` picked up a runner from 2026-11-23 (the nightly of
  2026-11-25, run 45551908586, logs runner group `default`). truenas/mcp is
  in the truenas organization, where the `truenas-appliance` label belongs to
  the scale set whose `e2e-appliances` runner group has admitted only
  truenas/webui. An org admin is asked to admit truenas/mcp; this is answered
  once a run there picks up a runner.
- **Answered: a pool for the mutating specs.** A fresh appliance has only
  its boot pool, so the suite creates its own with `pool_create` on two of
  the appliance's unused data disks (see The test pool); the job sets no
  `TN_TEST_POOL`.
- **Answered: spin-up and release.** The runner action boots the appliance
  (see Where it runs in CI); there is no separate spin-up job to build
  on, and no lease to release, since deleting the ephemeral runner is the
  release. Reporting is a GitHub Actions job's own check, so nothing has to
  reach `api.github.com` from a lab.
- **Version matrix.** The appliance image is built from the TrueNAS series
  truenas/webui `master` is typed against, 28 now; one version, not a
  matrix. The appliance has to run an API version the client is typed
  against, or every call fails (05-ci.md, lessons). Here that client is
  `@truenas/api-client` ^14, whose mappings the base's specs exercise for
  v25.10, v27 and v28, so a 28 image is in range.
- ~~For tier 3, is there appetite for model API calls in a nightly job, or
  should an Ollama-backed host be the only LLM-driven one?~~ Answered
  2026-08-10: both. The nightly's goose half is Ollama-backed
  (qwen3:4b-instruct, no
  API spend); the claude-code half runs when `TEST_HOSTS_CLAUDE_API_KEY` or
  `TEST_HOSTS_CLAUDE_OAUTH_TOKEN` is present, pinned to `claude-haiku-4-5` at a
  few cents per run.
- Making a real host *answer* `accept` unattended stays out of scope: no
  supported Claude CLI surface reaches it, and an auto-accepting client would
  be ours again. Verifying the human is *shown* the plan is in scope and is
  the interactive half of Phase 5 — its probe is settled (see Probe status)
  and the assertion is implemented in `tests/hosts/interactive.spec.ts`.

## Open questions — multi-system design

Raised 2026-08-11 alongside Phase 6. These are design decisions, not test
gaps; Phase 6 does not depend on any of them, but the answers would change
what a later phase has to cover.

- **Operations between systems.** Fan-out expresses *the same operation on
  many systems* and cannot express one *across* them — replication A→B, "which
  boxes are behind", cross-fleet config comparison. Those need two systems
  holding different roles in a single call, which `ToolContext` has no shape
  for. If they are on the roadmap, the answer is a second context type
  (`{ source, target }`) with its own plan/confirm binding — deliberately not
  tool-to-tool chaining, which would force the confirmation key
  (`executor.ts:163`/`:197`) to be re-derived at every level and stop
  "what you approved is what runs" being checkable.
- **Fan-out concurrency.** `fanOut` is `Promise.all`, so a mutating operation
  reaches every system at once. There is no serial mode and no
  abort-on-first-failure. Defensible at today's scale; worth revisiting before
  anyone points this at a large fleet.
- **The all-or-nothing mutating role gate** (`executor.ts:136`): one system
  whose credential lacks the role fails the entire call. That is the safe
  default — executing on a silently reduced target set would run something
  other than what was approved — but at fleet scale the alternative
  (plan only the permitted systems, name the excluded ones in the plan) may be
  worth having.
