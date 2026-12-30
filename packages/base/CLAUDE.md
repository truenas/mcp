# @truenas/mcp-base

Shared core library for TrueNAS MCP: the tool catalog, system registry, safety
model and multi-system fan-out. A plain TypeScript library with **no
environment assumptions** — no filesystem, no process, no DOM, no network API
called directly. Everything environment-specific enters through an injected
interface in `src/interfaces.ts`. It must run in Node and in a browser.

`README.md` is the user-facing description of the same thing; this file is what
a change to the package needs to know. It states rules, not history: why a rule
came about is in the issues, pull requests and `git log`.

## Commands

```bash
yarn typecheck        # tsc --noEmit, over src and the specs
yarn lint             # eslint
yarn test             # vitest
yarn test:coverage    # vitest with the coverage floors CI gates on
yarn build            # tsup, to dist/ (ESM + CJS + .d.ts)
```

CI (`.github/workflows/ci.yml` at the repository root) runs build, typecheck,
lint, `test:coverage` and the server's `test:dist` on Node 22 and 24; `yarn
verify` at the root runs the same. The coverage floors live in
`vitest.config.ts`: global branches 96 / statements 97, plus per-file floors on
the files where an invariant lives. They are raised in the PR that raises the
coverage and never lowered.

## Layout

```
src/interfaces.ts     the injected interfaces — the whole environment boundary
src/catalog/          Tool, PlanStep, SystemHandle, ToolContext; the catalog and its policy
src/registry/         SystemRegistry, connectSystems, connectAvailableSystems, the client factory, connect-failure wording, reconnecting
src/execution/        the executor, fan-out and its per-system deadline, job outcomes, plan/confirm
src/content/          bounded file content over core.download
src/console/          VM serial consoles over /websocket/shell/
src/tools/            one file per family; all registered by createDefaultCatalog() in index.ts
src/tools/common.ts   the shared guards, watchJob and the switching helpers; not a family, not exported
src/tools/share-account-access.ts  per-account weighing for share_access, smb_share_create and app_install
src/tools/smb-share-service.ts  the SMB service steps and read in smb_share_create
src/tools/share-address.ts  the addresses shares_list and the share creates report
src/tools/app-form.ts  reading a catalog app's install form, for app_install, app_catalog_details and app_config
src/tools/app-folder-access.ts  app_install's folders weighed for the run-as user, and the ACL entry it adds
src/tools/web-ui.ts   the web UI step a tool names where it stops at a password or a permission
src/tools/task-effects.ts  what a task deletes each run, for the plans that enable, reschedule or run it
src/tools/schedule.ts  a cron schedule in words, for the task and scrub task tools
src/tools/vm-cpu.ts   a VM's CPU mode and model, for vms_list, vm_create and vm_update
src/tools/vm-device-rows.ts  reading and naming VM devices, for vm-device-order.ts and vm-device-edit.ts
src/tools/account-admins.ts  whether a lock or a groups change leaves an account able to administer
src/testing/          fixtures the specs import, the catalog budget and the plan-summary check; not the library
src/index.ts          the public barrel — an export here is a contract
```

The `src/tools/` modules listed after `common.ts` are internal helpers, not
families.

## Conventions

- **A tool must not promise more than its normalization delivers.** This is the
  most common review finding here. State what a nullable field means when it
  is null, keep "unreadable", "absent" and "empty" distinct, and keep that
  consistent with sibling fields in the same file. The account of the fields
  lives in `resultGuidance`; what bears on choosing the tool lives in
  `description` (see below).
- **Map API rows through an allowlist of named fields**, never by trimming. It
  keeps out a field a later TrueNAS release adds, and it is what keeps
  credentials out of results.
- **Partial failure is data, not an exception** — see `fanOut` and the
  `failures`/`unavailable` fields tools return.
- **The API surface is `DefaultApiDirectory`** (`ApiSurface` in
  `src/catalog/tool.ts`), the client's *oldest* supported TrueNAS version. Widen
  it only alongside a decision about the minimum supported version.
- **A mutating tool's `execute` is a pure function of its arguments and the
  system.** The confirmation token binds the arguments, not the plan. `execute`
  may refuse; it may not branch to a different call on what it reads.
- **Never assert what was not established.** Where something could not be read
  or checked, say so; mark readings taken from the TrueNAS source rather than
  this API surface `(unconfirmed)` where they were not checked on a live
  system. A reassuring guess is the costly direction to be wrong in.
- **Shared code goes in `common.ts`** (or the named helper modules), never a
  private copy. Copies drift, and a fix to one is not a fix to the rest.

## Tool results and allowlists

- **Name every reported field.** Never spread a middleware row or record
  (`...row`) into a result. An open record (`Record<string, unknown>`) is
  reduced to the facts the tool reports, never forwarded; reducing to a fact
  also survives the field changing shape between API versions.
- **`select` narrows the read; only the allowlist bounds the result.** A
  middleware a version ahead of the client pads a projected row with
  unrequested fields, so a `select` is bandwidth, not the boundary. Write the
  query options inline: the client infers the row type from the literal, and a
  hoisted `const` widens it to `Partial<E>`. A projected field can be absent
  rather than null; map it to null so the result keeps every key it promises.
- **An unconfirmed allowlist names the keys it did not read.** Where the key
  names come from a guess (no declared shape, no live system), report
  `unreported_*` fields through `unreportedKeys` in `common.ts`, built from the
  keys that produced a value, not from the allowlist — a right key with a value
  of the wrong type is the likelier miss. Where the guess is a join key, put
  rows that join nothing in an `unattributed_*` list rather than dropping them.
  A plain allowlist is enough where the shape is declared or confirmed.
- **A discriminated payload gets one allowlist per arm** (`vm_devices`), with
  the discriminator in the envelope and a `default` arm treated as a case you
  expect: the union a method answers with can be narrower than the entity's
  elsewhere in the client, and a newer system can send an arm the oldest
  surface lacks.
- **A cap may drop the line describing a finding, never the finding.** Counts
  and findings are computed over everything; only detail lists are capped, with
  the limit and a `truncated` flag returned. Unbounded prose (a changelog, a
  readme) is omitted rather than capped, because a cap can drop the one line
  that matters while the field still looks like the answer.
- **A field whose read costs more than the tool's bound is opt-in.** Where an
  option applies to the whole query before the limit, or fans out per row,
  default it off; where an opt-in only defers an unbounded cost, cap it too.

## Null, absent, empty and unreadable

- **Drop an unreadable entry or null the list by the direction it moves the
  answer.** Ask what an entry silently disappearing would make the result say.
  If a shorter list makes a claim (a scope one share shorter says that share is
  not audited; a group list one shorter says less authority), null the whole
  list — `strictTextList`, `idList`. If it understates a fact the tool asserts,
  keep or drop — `textList` drops; a list whose emptiness is the finding keeps
  the entry as a row of nulls and still counts it. Totals over a list follow
  the same rule: all-or-nothing where a smaller total reassures. One field can
  correctly read differently in two tools.
- **Independent reads are sections, each with its own `unavailable`.** A
  section is `{ unavailable, entries }`; `entries` is null whenever
  `unavailable` is set and `[]` where the system listed none. A section that
  could not be read still carries every field it promises, as null —
  `undefined` serializes to no key. A read fails the whole tool only where the
  other reads describe its subject (targets for extents and sessions); facts
  about a protocol rather than one entity are caught separately.
- **A supporting read that was never made reports no failure.** Fallback reads
  are made lazily (only where the cheap source carried nothing readable) and
  batched in one `Promise.all`. The fallback condition is "produced no value",
  never a falsy check: `false` is an answer.
- **Not-established is not a status enum.** Where a null or `false` covers
  several causes, the guidance says what it rules out and names what it cannot
  tell apart; never present three readings as partitioning four causes. When a
  field's causes come from a guess, assume the list is incomplete.
- **A companion field splits a null only where the causes need different
  action** (`roles_reported`, `temperature_reported`, `is_mountpoint`), and
  sits beside the raw field rather than replacing it. Where the caller set the
  argument that causes the null, no companion is owed. Where a companion's
  reading qualifies another section too, that section's guidance points at it.
- **A status word this catalog does not know is UNKNOWN, never the negative.**
  A total `Record` over a union from `ApiSurface` is exhaustive over the oldest
  surface only; a newer system can send a word it lacks, so the unmapped case
  must be an honest answer. Test membership with `Object.hasOwn`, not `in`.
- **An optional boolean the payload omits is null, never `false`.** A payload
  that is not the declared list or record is fatal where a mapped empty result
  would read as a positive claim.
- **A unit goes in a field name only where it was established** — by the
  payload's own field name (`used_bytes`) or by the domain (a ZFS size is
  bytes, a drive temperature is Celsius). Otherwise keep the middleware's name
  and say no unit is reported. A wrong suffix is worse than none. `_octal`
  names a rendering this code performs.
- **Name a field for what was measured, not the question asked.** A field
  named after the API field it came from inherits that field's promise; where
  the middleware's own name over-promises (`enabled` on the resilver window,
  `held` meaning only TrueNAS's own hold tag), the guidance says what it does
  not mean first.
- **One fact, one derivation.** Where two sources answer one question, the one
  with a stated meaning wins, and the other is subordinate or omitted.

## Descriptions and `resultGuidance`

- **`description` is advertised in `tools/list` on every session;
  `resultGuidance` arrives with the first successful result of that tool in the
  session.** The split is by when text becomes actionable, not length.
  Anything that bears on whether to call the tool stays in `description`: what
  it does not cover, an unestablished side effect, which ids it takes and from
  where, and a pointer to the tool that does answer. Interpretation of fields
  goes in `resultGuidance`. When in doubt, keep it in `description`. Never
  append guidance to a description (`server.spec.ts` asserts none does).
- **Budget.** `src/testing/catalog-budget.ts` holds `DESCRIPTION_BUDGET`,
  `OVER_BUDGET` (existing over-budget descriptions, which may shrink, never
  grow) and `TOOLS_LIST_CHARS`, checked by `src/tools/index.spec.ts`. A change
  that grows the catalog raises the number in the same diff.
- **Guidance is delivered once per `ToolExecutor`**, which is one per session
  in every deployment. `list()` never carries `resultGuidance`; a test pins it.
- **Name an omission a caller might notice** — a field left out, a category not
  covered (`pool.query` does not list the boot pool), a question the catalog
  cannot answer at all. Say it about the catalog when no tool answers it.
- **A tool name may not promise more than every part delivers**; where a
  broader name is taken, the description and the id argument state the
  boundary first.
- **A pointer to another tool is a claim about it**: read that tool's
  description before writing one.
- **A side effect that could not be established is stated as unestablished**,
  neither denied nor asserted (whether a temperature read wakes a disk).

## Types and the API surface

- **Derive payload types from the method**, through the client's
  `QueryEntity`, `CallResponse` and `CallParams` over `ApiSurface`. Never
  import a generated entity by name: the generator's `$1`/`$2` suffixes and
  enum names change between releases.
- **A declared type is a claim about what arrives, not the value received.**
  Every field is still read through the `common.ts` guards. Where two API
  versions declare a field differently, prefer a reading both shapes satisfy.
- **A declared field whose meaning the surface does not state is omitted**, not
  reported under a guessed name, and the omission is named.
- **Check a method's directory before planning against it.** A job method is
  only reachable through `api.job`/`callAndGetJobId` and a call method only
  through `api.call`; a plausible name (`service.start`) may not exist.
- **An input enum is a `Record<union, true>` over the declared union**, so a
  value the client adds or drops fails to compile. Refusing a value a newer
  system accepts is the conservative direction for a write. A choice list the
  system owns (`pool.dataset.recordsize_choices`) is read, and an unreadable
  one refuses.
- **An unrecognised query parameter is dropped, not refused.** A filter is
  bandwidth; the check on the response is the control. Never act on the first
  row of a filtered read, and never infer existence from a row count — find the
  row whose id is the one asked for. A comparison over two name fields needs a
  filter over both (`['OR', …]`).

## Composites and fleet tools

- **A composite calls other tools' handlers, not the API**, so there is one
  normalization per subject. It catches every read, re-reads each field through
  its own guard by name (handlers are `Promise<unknown>`), and so does not pick
  up a field a composed tool grows. `system_health_report`'s spec pins its
  pools entry's exact key list.
- **A verdict only about something this repository defines.** Health has
  thresholds here, so `system_health_report` has a verdict, with `UNKNOWN`
  wherever a section was not read. Compliance is defined elsewhere, so
  `fleet_compliance_report` reports facts and an `unreadable` list, no verdict.
- **A fleet tool is still written single-system.** The executor's fan-out runs
  the handler per system and reports a failure as an `ERROR` row; never reach
  for the registry or start concurrency in a tool. A fleet row is small and
  fixed-size. **Summarise by dropping fields, never by recomputing them.**

## Plans and plan steps

- **A `PlanStep` is a call `execute` will make**, in the order it makes them;
  a read step says it changes nothing. Plan-time-only reads are not steps.
  Put a read after the mutation where the fact it reports is only readable
  afterwards. The same call made twice (before and after) is one step whose
  description says when it runs again — immediately, or when the watch ends;
  a shared step sentence is parameterised where tools differ. A step whose
  params need an id an earlier step creates names where it comes from rather
  than guessing a number. Where a family dispatches through `client.ops`, the
  step names the operation, not a middleware method.
- **Approval-card fields.** `summary` (one line, starts with a verb, the
  person's own terms — `tank`, `bob`, "the SMB service" — human units via
  `sizeText`, no method names, no all-caps, no hedges), `caution` (the one
  consequence a person must not miss, never a precaution, never understated)
  and `kind` (`check` or `change`). The tool writes them, never the model or the
  host. `readStep` and the SMB service steps set them. `src/testing/plan-summaries.ts`
  wraps every mutating tool's `plan` in every spec: a tool not in
  `WITHOUT_SUMMARY` needs `summary` and `kind` on every step, and any step whose
  description states an erase needs a `caution`. New tools are never added to
  that list; when it is empty, the two fields become required on `PlanStep`.
- **A plan states what the operation does to the data, in the entity's own
  terms**: a cloud sync's `transfer_mode`, a snapshot task's system-wide
  retention pass, a restart that forces a stop. It states the mechanism and its
  scope and computes no outcome. A setting that could not be read is stated as
  such, never defaulted to the harmless value. `src/tools/task-effects.ts`
  gives each task kind's `account` and `caution`. A create that will delete
  later on its own leads its plan with that.
- **A plan identifies an entity in human terms** (name, comment, user),
  every way its listing does, so an approver can spot a mis-aimed id.
- **A plan says what the call will do, not what result fields will hold**:
  those are read at execute time.
- **A condition is not a class.** "A snapshot whose name matches no task's
  schema is skipped" must not become "snapshots taken by hand are safe".
- **Adjacency is not qualification.** A scope sentence beside an effect
  sentence does not scope it, and two lists side by side imply a join; put the
  qualification in the same phrase.

## Mutations

- **Refuse, never branch.** `execute` re-reads what a safety check needs and
  refuses before sending anything if the check fails; that read is a step. It
  never chooses a different method or skips a call on fresh state. Where a tool
  takes a name and the method takes an id, `execute` resolves the name again.
- **Plan-time refusals.** Refuse where the middleware is known to refuse (so
  the plan does not promise a call that will be rejected), where the refusal is
  this catalog's own scope or safety line, or where a reference the approver
  would see as a bare number cannot be resolved. A state that could not be read
  refuses nothing for the first kind (the plan says the call may be rejected);
  for a safety check it refuses (`pool_device_set_online`, `user_create`'s
  privilege check, `apps_pool_set`, `pool_create`). Only an explicit `false`
  counts as off.
- **Supporting reads** (free space, a task's effects) are plan-time only; their
  failure is stated in the plan, never fails it.
- **Take the identifier the method takes, and it must be per-system.** Where
  ids are per-table, a `kind` discriminator is required. A tool over several
  kinds that are the same call is one tool with a discriminator; kinds that
  differ in what the caller is told are separate tools.
- **Read the outcome from what came back, never from what was asked.** Where
  the method returns the entity, read the result off it; where it answers
  `null` or an id, read the state on both sides. `changed` compares two
  readings or is null; `confirmed` is "every field sent read back the same"
  (`agreement`), and `confirmed: false` is not success. Where null is a value
  the tool sends, compare it through a non-null token. Neither read may fail a
  mutation that has landed.
- **Already in the target state is not an error**, and the result says which
  it was. Before writing that sentence, read what the method does with the
  no-op: it may raise (`vm.start` on a running VM — refuse at plan time) or
  still act (an app start recreates containers).
- **A created thing is found by a listing on both sides** where the middleware
  invents its identifier; the difference is null where either listing failed.
- **Several mutating calls:** only the first call's failure throws; after it,
  later failures are data (`complete: false`), nothing is rolled back.
- **Send whole values.** A nested record is sent whole or refused; a field the
  plan names is sent rather than left to an unstated default; an excluded flag
  is sent as its safe value rather than omitted. A whole-map update writes the
  other entries back exactly as read and states the lost-update window.
- **`MutatingTool.singleSystem`** runs a tool on one system per call. Set it
  where the target is named by something that differs per system (record ids,
  job ids, VM ids, disk names) or the effect is disruptive. The set is pinned
  in `src/tools/index.spec.ts`.

## The destructive-action policy and `reversible`

- `Destructiveness` (`src/catalog/tool.ts`) records the operation, not what
  happens to the bytes. `ToolCatalog.register` rejects an `irreversible` tool,
  i.e. one that **composes** an operation nothing takes back (chooses the
  paths, disks or mode, or the input a guest acts on). A tool that triggers
  what an operator configured (a cloud sync run) is `reversible`, and its
  description and plan carry the account of the data.
- `ADMITTED_IRREVERSIBLE` in `src/catalog/catalog.ts` admits `pool_create` and
  `vm_console_write`, by identity. Each further exception is a decision of its
  own, made by a person. What `pool_create` must keep: disks named by kernel
  name and serial, each checked three ways at plan time and again in
  `execute`, refused on anything unread; `singleSystem`; the plan naming every
  disk erased, its serial, model and size. What `vm_console_write` must keep:
  `Role.Full` and `singleSystem`; control bytes only through named keys, with
  no detach key; the VM taken by numeric id only, never a name, and `execute`
  sending only to the row with that id; the plan stating every byte it sends
  and the VM by name and id; the running-state and serial-console checks at plan time and again in
  `execute`; and a fresh attach per call, so each input needs its own approval.
- Do not widen `Destructiveness` with a value that is only true per call; the
  plan and description state per-call effects. `catalog.spec.ts` pins the
  rejection wording; when a field's meaning is narrowed, fix the declaration,
  `AdvertisedTool.destructiveness`, the rejection message and `README.md`
  together.
- **`reversible` does not mean this catalog can undo it.** Where nothing here
  reverses the operation (deleting a clone, restoring a foreign hold tag, a
  limit that usage has outgrown), the description says so beside the field.

## Jobs and watches

- **A job-backed tool watches for a bounded time and reports either how the job
  ended or that it is still going, with the job id.** Awaiting completion holds
  the MCP call open past the host's timeout and loses the id. Each tool keeps
  its own watch constant (30 s today) and returns `watched_seconds`; share a
  sentence, not a number.
- **`watchJob` in `common.ts` is the one implementation.** It calls
  `callAndGetJobId` and `trackJob` separately rather than `api.job`, so an
  error after the job was named ends the watch (`ended: false`, `watch_error`)
  instead of failing a call whose mutation landed. Ending the watch does not
  end the job: `trackJob` only observes. `ended` comes from the tracking
  completing with an emission; `job_id` from the correlation.
- **Terminal is not success.** The success vocabulary is each family's own and
  passed in; an unrecognised state is never read as success, and `succeeded` is
  null unless the run is established to be over. A job's `result` is read only
  where the method declares a real response, through `watchJob`'s `extra`
  callback, by named field, gated on `ended` — a job answer can carry a private
  key or install-time secrets. Every job-backed tool reports `watch_error` and
  puts `WATCH_ERROR_GUIDANCE` in its `resultGuidance`.
- **A read after a watch is a read part-way through** where the job outlived
  the bound; the guidance says so. A completed mutation may fail the call only
  where a read that succeeded shows the operation did not do what was asked,
  and the message keeps the job id.
- The executor (`src/execution/job-outcomes.ts`) observes the jobs a call
  starts; where the call returned but such a job ended in a state other than
  `SUCCESS` or `FINISHED`, the result carries `jobFailures` and the audit
  outcome records it.

## The client seam: `client.ops`

- Use `api.call`/`api.job` where a method only moves between versions — the
  directory types that. Use `system.client.ops.*` where an operation **changes
  shape** between versions (a job on one, a plain call or a client-side
  composition on another) or exists only on newer directories
  (`containers.ts`, `smb.ts`'s `smbStatus`). Do not migrate existing calls.
- A read only newer directories have, with no `ops` member for it, is typed
  against the first directory that declares it (`ApiDirectoryByVersion`) in
  that call alone, and an older system's answer is read through
  `isMissingMethod` as a status the result reports, never an error
  (`vm-guest-addresses.ts`). `ApiSurface` stays as it is.
- What `ops` normalizes but no version fills is reported: results carry
  `api_version`, and the guidance says which fields each version leaves null.
  Nothing branches on the version.
- `ops` pipes the job stages together, so its watch (`watchOperation` in
  `containers.ts`) cannot keep `watchJob`'s two failure eras, and reports a
  four-valued `dispatch` (`JOB`, `SYNCHRONOUS`, `UNREADABLE`, `UNESTABLISHED`).
  **Never bound an `ops` operation with `takeUntil`**: a composed restart's
  start is not dialled until the stop finishes, and unsubscribing would leave it
  never sent. It subscribes once and races a timer.
- Specs over `ops` use `src/testing/ops-systems.ts`: the real versioned
  clients over a spied `api`, so the client's own mapping runs.

## Fan-out, deadlines and connection

- `fanOut` runs each system's part against a guarded client
  (`src/execution/system-deadline.ts`): a single-reply request unanswered for
  `RESPONSE_DEADLINE_MS`, or a part still running at `CALL_CEILING_MS`, gives
  the system up. Giving up unsubscribes its requests (so a queued mutation is
  never sent later) and reports an `ERROR`; on `execute` it says the outcome is
  UNKNOWN. An `ops` operation already started is not torn down. The ceiling
  sits above the longest tool; a tool needing longer moves it deliberately.
- A request whose socket closes before the answer fails at once with the
  client's `ConnectionLostError`. On `execute`, one that may change the system
  gives the system up too, so the outcome is UNKNOWN whatever the tool made of
  the error. A lost read is the tool's to report. `api.call` counts as a
  change unless its method is in `CALL_READS` (`system-deadline.ts`): add a
  read `execute` makes there, and never a method that changes anything.
- `connectAvailableSystems` registers a system that failed to connect as an
  `UnavailableSystem` (reason with the API key cut out, and when it was
  tried), with a `Reconnect` that connects it afresh, side channels included;
  `fanOut` answers for one with an `ERROR` and sends it nothing.
  `connectSystems` fails closed.
- **Reconnecting is `SystemRegistry.reconnect`**, which the executor runs on
  the resolved targets before every call. A connected system is judged by its
  client's own state (`connectionLost` in `src/registry/reconnect.ts`), never
  by a probe request. One that is not, whether it failed at startup or lost
  its session later, is tried at most once per `RECONNECT_INTERVAL_MS`, for
  at most `RECONNECT_TIMEOUT_MS`, and both kinds read alike. A lost session is
  only waited for: the client reopens and logs in again itself, so the
  registry adds no second reconnect path. A target is never swapped for
  another system.
- Both connect functions refuse a host that
  is not a bare host[:port] before connecting, and word every reason through
  `connectFailureReason` (`src/registry/connect-failure.ts`), which reads the
  client's error classes and the Node error code under `fetch`'s "fetch
  failed" to name the cause and what to check. `defaultClientFactory`
  logs in again while a connected client is unauthenticated, because the
  client swallows a rejected relogin.

## Credentials, secrets and the audit boundary

- **No tool takes, asks for or returns a password, key or token.** A secret in
  an argument is recorded in the audit trail and reaches the model; a secret in
  a result or plan reaches the model, the transcript and the provider's logs.
  The audit trail (`AuditEvent`) records arguments and per-system outcomes
  (including error messages), never results — so error text must not quote a
  secret either. A call the executor refuses before its arguments passed
  validation is a `denied` event with their names and no value (a read tool
  rejecting its own is a `read` event, recorded as sent), and the values are cut from the
  validation message too (`src/execution/audit-redaction.ts`): a secret sent
  by mistake may be what gets refused. Only a value quoted whole, as it was
  sent or as JSON, is recognised there, so a new validation message must not
  quote part of one or an altered one.
- Secret-bearing fields declared as plain strings are common (`cloud_backup`'s
  `password`, a display device's `password`, `monpwd`, CHAP `secret`, SSH
  `private_key`, an app's `config`, a certificate's `privatekey`). `app_config`
  is the one tool that reads an app's stored settings, and it shows a value
  only through the installed form, as an allow-list that fails closed:
  `private` on the question or a group above it withholds, as does anything
  no question covers. Never add a name pattern or a deny-list there. Name fields
  so none of them is reported, not even as whether one is set unless that
  answers the tool's question. A credential is read by `id` and `name` only;
  reaching a host through a credential record means naming `host` and `port`.
- **Operator-written command text is treated as a secret**: no cron command,
  init/shutdown command or script path, UPS shutdown command or option string
  in any result or plan. Entries identify themselves by description, id and
  user, and carry a `web_ui` step pointing at the page that shows the text.
- Where a step needs a password, the plan, result or error names the web UI
  page through `src/tools/web-ui.ts` (`WebUiStep`, `webUiSentence`); paths carry
  the `/ui/` prefix.
- The content reader's minted URL carries a single-use token and never leaves
  `src/content/file-content.ts`; the console's token never leaves
  `src/console/serial-console.ts`, which scrubs it from any text it quotes.

## Accounts, shares, datasets and apps

- **A tool that creates or changes a principal refuses to hand it authority**:
  a group carrying a privilege or sudo commands is refused, as is every way that
  answer fails to be read. Group membership changes check only groups being
  added. The catalog will not lock, or change the groups of, the account it is
  signed in as.
- **The last administrator.** `lockout` in `src/tools/account-admins.ts`
  counts accounts that can log in with a password to `FULL_ADMIN`. A definite
  "none left" refuses; an incomplete read is stated. Both checks run again in
  `execute`.
- **Access is weighed, not approximated.** `share-account-access.ts` follows
  the kernel's and Samba's ordering rules; a definite refusal outranks an
  unknown; memberships are read whole or not at all; true means no layer read
  refuses. What it does not weigh is stated.
- **Addresses come from the connected host, never from a system name**:
  `connectedHost` in `common.ts` reads `client.connection.hostname$`, the host
  actually reached after a failover (`share-address.ts`, `apps_list`). A
  loopback host is a relay and gives a null address.
- **Paths are compared as strings, so they must be plain**: `isPlainPath` /
  `plainPathArg` refuse empty, `.` and `..` segments and a trailing slash. A
  path belongs to the dataset with the deepest mountpoint over it.
- **System datasets are refused from one list**: `RESERVED_DATASET_NAMES` and
  `checkNewDatasetName` in `common.ts`, plus `BOOT_POOLS` in `storage.ts`. Add
  a name to the list, never to a tool.
- **An app is installed with no `values` taken**; the form's defaults apply,
  and a required secret refuses with the web UI install page named. An
  argument `app_install` does not know is refused by name (`refuseUnknownArgs`).
  `app-form.ts` is the one reading of the form, shared with
  `app_catalog_details` and `app_config`. A folder ACL entry is an argument, never chosen in
  `execute`, and never sent with `force`.

## The content reader, file transfers, the console seam and event sources

- `SystemHandle.files` is an optional `FileContentReader`;
  `createDownloadContentReader` implements it over `core.download` (a one-shot
  URL for `filesystem.get`) and an injected `ContentFetcher`. The core never
  calls global `fetch`: TLS trust for self-signed appliances is the adapter's
  policy. Without a `ContentReaderFactory` every `files` is `undefined`, and a
  tool that needs content (`vm_logs`) says so. The factory never gets the API
  key. `filesystem.get` takes no range, so `readWindow` enforces the bound,
  keeping at most `maxBytes`.
- `SystemHandle.transfers` is an optional `FileTransferer`, built per system by
  an injected `FileTransfererFactory`, which never gets the API key. It puts a
  file onto the system from a URL in the background and keeps each transfer's
  status for the life of the adapter; the tools (`iso_download`,
  `iso_download_status`) report a bounded watch of it and see no host, upload
  URL or token. A transfer refuses a path that holds anything, checked again
  just before the upload; `filesystem.put` cannot refuse to overwrite, so the
  plan states the window between that check and the write. Without a
  factory, both tools refuse, saying so.
- `SystemHandle.consoles` is an optional `VmConsoleAttacher`;
  `createShellConsole` implements it over `/websocket/shell/` (a token from
  `auth.generate_token` in the first frame, then binary output) and an
  injected `ConsoleSocketOpener`, built per system by a `ConsoleFactory`. An
  attach is a `ConsoleSession` whose `collect` waits a bounded time and keeps
  at most `maxBytes`, and can be called again, and whose `send` writes the
  input's UTF-8 bytes as one binary frame, refusing once the console has ended
  rather than dropping it. Input must be binary: the middleware writes a
  frame's data to the console's terminal as bytes, and a text frame after the
  attach ends the console. An attach is handed over only once it has stayed
  up for `settleMs` (3 s): the system's console client can answer and then
  end at once while an earlier session still holds the console, and input
  sent then is lost. One that ends sooner is closed and attached again with a
  fresh token, up to `ATTACH_ATTEMPTS`, then refused as `ENDED`, quoting the
  system's last output.
  `vm_console_read` and `vm_console_write` attach fresh on every call and
  close before they return, except where a console is kept.
- `VmConsoleAttacher.kept` is optional; `keepConsoles` (`console-keeper.ts`)
  adds it over any attacher. `vm_console_read` with `keep: true` starts
  keeping a VM's console: one attach held in the background and collected
  into the last `KEPT_BYTES` (64 KiB), addressed by absolute byte position so
  a read from a cursor reports what was `dropped` rather than presenting the
  rest as complete. Nothing is ever sent through a kept attach. A console
  takes one attach at a time, so a fresh `attach` to a kept VM (the write
  tool's) detaches the keeper first, marking a gap, attaches with the
  keeper's bound (handing the caller at most its own), and on `close` hands
  its session to the keeper instead of closing it; `vm_console_write` still
  attaches fresh per call. Keeping stops when the console ends (its output
  stays readable, even with the VM stopped), on `keep: false`, or when
  `closeAll` stops every kept console. Positions go on across a stop, so an
  old cursor reads as dropped output. A read with no cursor starts where the
  latest attach began, the keeping's start or its re-attach after the
  console ended, so an earlier boot's output never reads as the current
  screen, and what was dropped since then counts as `dropped`. Whether a kept attach blocks the web
  UI's console is not established.
- `vm_console_write` takes printable `text` and named `keys`
  (`CONSOLE_KEYS` in `vm-console.ts`, xterm's encodings; no Ctrl-], the
  console client's detach key), so every control byte is named in the plan,
  which states the exact bytes; text that is not well-formed UTF-16 (a lone
  surrogate) is refused, since it would not encode to those bytes, and so are
  format characters and line separators (`INVISIBLE`), which the plan's JSON
  quoting would leave invisible. Its arguments are recorded verbatim in the
  audit trail and nothing is masked; the description says never to type a
  secret through it. With `key_delay_ms` it sends the text as one frame and
  each key as its own, that long apart, so a menu that drops keys sent at
  once takes a path in one approval; the plan quotes every frame. A send that
  fails after the first frame went out is data (`complete: false`), not an
  error.
- Both console tools take `attributes`, which keeps each SGR sequence in
  `output` as a `[[sgr …]]` marker (`consoleText`) instead of removing it,
  so a highlighted menu item can be told apart; every other sequence is still
  removed.
- Event sources are reachable through `api.events(name, params)` (`app_logs`).
  A follow never ends, so the tool reads until quiet or a ceiling and releases
  it; nothing arriving is `NOTHING_ARRIVED`, not an empty read.

## Modules and specs

- **`common.ts` holds what says the same thing for every family** — guards,
  stated absences, `watchJob`, the switching helpers (`rowWithId`,
  `switchSentence`, `readStep`, `switchOutcome`), `agreement`, `refuseArgs`,
  `refuseUnknownArgs`, `isMissingMethod`, `incusVms` (the legacy incus VM read, which a system
  without `virt.*` answers as none), the timestamp and path checks. What is a family's own — a
  limit's default, a state vocabulary, a field name, a sentence's words — stays
  in that family and is passed in. The per-family `attempt` helpers are not
  merged yet; do not add another copy of something already in `common.ts`.
  `common.ts` is internal and must not reach `src/index.ts`.
- **The row shape decides the file**, not the protocol or the subject: a
  live-session tool, a catalog listing or a second protocol whose rows share no
  field is its own family.
- **A tool's tests go in its module's spec.** A spec that would pass 1,500
  lines splits by tool: move a block the change touched into a spec named for
  the tool, and stop once the file is under the number. A module can be
  part-split.
- **Registering a tool** means its module and spec, `src/tools/index.ts` and
  `src/tools/index.spec.ts` (the exact catalog list and the `singleSystem`
  set), and `src/index.ts`. `src/index.spec.ts` pins the barrel by identity:
  every registered tool exported, no unregistered tool-shaped export, and each
  export name bound to the same object `src/tools/index.ts` binds; the non-tool
  exports are listed by hand.
- **`src/testing/` is test support**: excluded from `tsconfig.json` and from
  coverage. `fake-systems.ts` stubs `call` and `query` from one map; a job is a
  stream, so job-backed specs carry a local fake.
- **A test that feeds itself the answer cannot check the question.** Where a
  fake returns whatever rows it is given, assert the call shape (for example
  `retrieve_children: true` on a read that needs every dataset).
