# @truenas/mcp

Standalone (community) TrueNAS MCP server: a self-hosted [Model Context
Protocol](https://modelcontextprotocol.io) server you run locally with any MCP
host (Claude Desktop, MCP Inspector, ...), configured with your own TrueNAS
host(s) and API key(s). Fully functional air-gapped — no cloud account.

> **Early access.** truenas-mcp is in early access: do not connect it to
> production systems. Use it only with test or lab systems whose data you can
> afford to lose. Its tools change the systems they are connected to
> (`pool_create` erases disks, `system_update_apply` and `system_reboot` take a
> system down), and a 0.x minor release may change the config or the tools in
> ways that break what worked before.
>
> Pin the version your host runs (see [Installing](#installing)).

This is the stdio adapter over
[`@truenas/mcp-base`](https://github.com/truenas/mcp/tree/main/packages/base#readme),
which holds the tool catalog, system registry, multi-system fan-out, and the
plan/confirm safety model. See its README for the overall design and the
full list of tools.

## What works

- **Tools**: over 100, read-only and mutating, across storage, datasets and
  snapshots, shares, apps, VMs, accounts, tasks, alerts and system settings.
  Mutating tools are two-phase (plan/confirm).
- **Multi-system**: register several systems in the config; every tool takes a
  `systems` argument (name, list, or `"all"`, defaulting when one system is
  registered) and returns structured per-system results.
- **Plan/confirm**: mutating tools never execute without a confirmation token
  minted from a user approval (see [Confirmation flow](#confirmation-flow)).
- **Audit**: every tool execution is recorded — to stderr, or as JSONL when
  `auditLog` is configured.

## Setup

Requires Node.js ≥ 22, or Docker (see [Docker](#docker)).

### Installing

`npx` runs the server without a separate install, which is how the examples
below start it:

```bash
npx -y @truenas/mcp --help
```

`npx -y @truenas/mcp` runs whichever release is newest when the host starts
it, so a new release reaches your host without you choosing it. To choose,
name the version, here and in your MCP host's config. `0.1.8` below is an
example; `npm view @truenas/mcp version` prints the newest.

```bash
npx -y @truenas/mcp@0.1.8 --help
```

```json
"args": ["-y", "@truenas/mcp@0.1.8"]
```

Or install it, which puts the `truenas-mcp` command in place of
`npx -y @truenas/mcp` and stays at the version installed until you update it:

```bash
npm install -g @truenas/mcp@0.1.8   # truenas-mcp on your PATH
truenas-mcp --help
```

Installed into a project folder instead (`npm install @truenas/mcp@0.1.8`),
the command is `node_modules/.bin/truenas-mcp` there; give an MCP host its
full path.

Or, without Node.js, pull the Docker image, tagged with each release's
version and `latest`, and run it as [Docker](#docker) describes:

```bash
docker pull ghcr.io/truenas/mcp:<version>
```

### Creating the config file

The quickest way to create the config file is the interactive helper — it
prompts for each system, writes the file with `chmod 600`, and offers to
verify connectivity right away:

```bash
npx -y @truenas/mcp init
```

It writes `~/.config/truenas-mcp/config.json` unless `--config <path>` or
`TRUENAS_MCP_CONFIG` names another file. For a second install beside an
existing one, pass `--config` here and to the server.

Where a config is already there, `init` asks what to do with it:

1. **Add to it** (the default): keep its systems, their keys, its
   `clientName` and the rest of its settings, and set up more systems
   beside them. `init` asks nothing about read-only mode or the audit log,
   which the config keeps as they are.
2. **Start over**: set up every system again, and replace the config once
   done, as described below. It asks about read-only mode and the audit log
   again. Where the old config sets `requireElicitation` or `tools`, which
   it does not ask about, it shows their values and keeps them unless you
   say not to.

`--add` and `--replace` (or `--force`) choose without asking, as a script or
a container may need. A file that is not a config `init` can read is only
ever replaced, after asking; `--add` refuses it.

When a system being added is one the config already has, `init` says so
and asks whether to replace that entry with the new one or skip the system
(the default). It knows the system by its TrueNAS host id, which it reads
once it has logged in or been given a key, so the same NAS is found whether
you give its host name or its IP address; where either side has no host id,
it goes by a host the two entries share. Replacing an entry never resets its
key in place: the password path creates a new key, and the key the old
entry holds is deleted only once the config is written, so an `init` that
stops first leaves the config and every key it records working. A key
pasted for the new entry leaves the old one on the system, and `init` names
it so you can delete it once nothing uses it. Either way, the config is
written once, at the end, and a system skipped creates nothing.

For each system, `init` offers two ways to get the API key it needs:

1. **Log in with a username and password** (the default). `init` logs in as
   that user, asking for a two-factor code if the system wants one, creates an
   API key for the same user named `truenas-mcp (<client name>)`, logs in
   with the new key to prove it works, and writes the key to the config with
   its id on the system (`apiKeyId`). The password is never stored. The key
   carries **every permission that user has** on the system, so for a
   least-privilege setup, log in as a less-privileged user or paste a key
   instead.

   The client name names this install. The first setup takes it from
   `TRUENAS_MCP_CLIENT_NAME`, or else this machine's host name, except in a
   container, whose host name is new on every run, where `init` asks for
   one. The config keeps it as `clientName`, and from then on the host name
   is never read again.

   Starting over with `init` on the same config replaces the key the config
   records for the same system, by its id, as long as that key still
   belongs to the user and is named `truenas-mcp (…)`: its old value stops
   working, and it is renamed for the client name if that changed. The
   system is known by its TrueNAS host id (`hostId`), which `init` reads
   where the user may (it takes the `READONLY_ADMIN` role), so it is found
   whether you give its host name or its IP address. Where either run
   could not read it, the key is replaced only on a host the two share,
   and only if the key the old config holds still logs in there, since a
   system reinstalled at the same address can give the same id to another
   key. If `init` stops after
   replacing the key and before writing the config, it keeps that key and
   says so: the old config no longer works. Where the old config records
   the system's host id, running `init` again replaces the same key once
   more. Where it does not, the old key that proved the match no longer
   logs in, so running `init` again creates a new key and offers the
   replaced one for deletion. The
   id is read from the key itself (a TrueNAS key is `<id>-<secret>`) where
   the config predates `apiKeyId`. Without such a record (a new config, or
   one since lost) `init` creates a new key beside the others rather than
   guess which one is this install's by its name. Before creating or
   replacing the key, it lists the user's other `truenas-mcp (…)` keys with
   when each was created, marks those another system in the config uses,
   and offers to delete each of the rest, keeping it unless you say
   otherwise: delete only one that nothing uses any more. TrueNAS does not
   record when a key was last used. A key
   created in a run that ends before the config is written is deleted again.
   This path is offered only once the system's certificate is pinned or
   trusted by this machine, so the password never crosses an unverified
   connection.
2. **Paste an API key** created in the TrueNAS web UI, with the username it
   belongs to (the input is masked).

Before either, `init` asks where the server should read the key from: the
config file, which then holds it, or an environment variable the config
names (see [Keeping keys out of the config file](#keeping-keys-out-of-the-config-file)).
In the second case no key is written to disk: once the config is written, a
key `init` created is shown once, with the variable to store it under, and a
pasted key is not echoed.

Or write `~/.config/truenas-mcp/config.json` by hand (point at another path
with `--config` / `TRUENAS_MCP_CONFIG`):

```json
{
  "systems": [
    {
      "name": "nas-a",
      "host": "nas-a.local",
      "username": "truenas_admin",
      "apiKey": "1-abcd..."
    },
    {
      "name": "nas-b",
      "hostnames": ["nas-b.local", "10.0.0.5"],
      "username": "truenas_admin",
      "apiKeyEnv": "NAS_B_API_KEY"
    }
  ],
  "auditLog": "~/.local/state/truenas-mcp/audit.jsonl"
}
```

- `systems` may be empty, `{ "systems": [] }`, to start the server with no
  system and add the first with `new_nas` (below). Until then every other
  tool answers that no system is configured.
- `name` is how the LLM addresses the system (`"all"` is reserved).
- `host` (one) or `hostnames` (primary first, then fallbacks) — exactly one of
  the two. Each entry is a bare `host[:port]` (no URL scheme or path); write
  IPv6 literals bracketed, e.g. `"[2001:db8::1]"`.
- API keys are user-scoped TrueNAS API keys (System → API Keys), whether
  `init` created them or you wrote them in by hand. Each system has exactly
  one of `apiKey`, the key itself, or `apiKeyEnv`, the name of an environment
  variable the server reads it from when it starts. A variable that is unset
  or empty stops the server with an error naming the system and the variable.
  A file holding keys holds credentials: `chmod 600` it (the server warns
  otherwise).
- `apiKeyId` (optional, per system): the id on the system of its key, which
  `init` replaces when it is run again. `init` and `new_nas` write it; when
  the server starts, it writes the id each key shows (a TrueNAS key is
  `<id>-<secret>`) where `apiKeyId` is missing or says another, rewriting
  the file as `new_nas` does. It leaves the file as it is, with only a
  note on stderr, where it cannot write it, or where the rewrite, a file
  of the server's user at mode 600, would change who may read it: a file
  another user owns, or one others may read.
- `hostId` (optional, per system): the system's TrueNAS host id
  (`system.host_id`), which `init` and `new_nas` write where the user may
  read it, so a later setup knows the system by whichever host reaches it.
- `clientName` (optional): what the keys `init` and `new_nas` create are
  named for, `truenas-mcp (<clientName>)`, at most 64 characters. The first
  of them to create a key writes it.
- `auditLog` is optional; without it audit events go to stderr.
- `requireElicitation` (optional, **defaults to `true`**): refuse mutating
  tools when the connected MCP client does not support form elicitation. Set it to
  `false` to opt into the weaker in-chat plan+token fallback instead (see
  [Confirmation flow](#confirmation-flow)). Read-only tools keep working
  either way.
- `tlsFingerprint` (optional, per system): the SHA-256 fingerprint
  (`AB:CD:…`, colons optional) of the one TLS certificate accepted from that
  system's hosts, whoever issued it — the way to trust TrueNAS's default
  self-signed certificate. `init` reads the certificate each system presents,
  shows its fingerprint and offers to pin it, much as SSH does a host key; a
  certificate a public or local CA vouches for needs no pin. Every connection
  to a pinned host is checked, downloads included, and a different
  certificate is refused with an error saying it changed. After renewing or
  replacing the certificate on purpose, re-pin it by re-running `init` or
  editing this field. Through a proxy (see [Through a proxy](#through-a-proxy)),
  the pin is checked against the system's own certificate inside the tunnel.
  A program that embeds the server and sets some other global dispatcher of
  its own fails to start with a pinned system, rather than have the pin
  bypass its dispatcher.
- `allowSelfSigned` (optional, per system): accept whatever certificate that
  system's hosts present. It covers only that system — its API socket,
  downloads and consoles — and goes through a proxy as a pin does; every
  other connection the server makes is still verified, and the server names
  each such system on stderr at startup. A system cannot set both it and
  `tlsFingerprint`, nor share a host and port with a system that sets
  neither. `init` asks about it only for a system left without
  a pin or a trusted certificate; prefer pinning. A system with neither is
  verified as usual, which suits a certificate a CA vouches for. The
  top-level `allowSelfSigned` of older configs is refused when the config is
  loaded. Set to `true`, it turned verification off for the whole process:
  set it on each system that needs it instead. Any other value never had an
  effect, so only the line needs deleting.
- `readOnly` (optional, top level or on a system; `init` asks about the top
  level, `new_nas` about the system it adds): offer no tool that changes
  anything. At the top level, or on every
  system, mutating tools are left out of the tool list and refused if called.
  On some systems only, mutating tools stay listed for the others, and a call
  aimed at a read-only system is refused before anything is planned.
- `tools` (optional): the only tools to offer, by name, e.g.
  `["system_info", "system_health_report"]`. Any other tool is left out of the
  tool list and refused if called. A name that is not a tool fails the config
  when it is loaded. Combined with `readOnly`, a mutating tool on the list is
  still not offered.

### Through a proxy

The server reaches the systems through a proxy named in the environment. Two
kinds are supported:

- **A SOCKS5 proxy**, such as `ssh -D 1080` or Tailscale's userspace
  networking: `socks5://host:port` or `socks5h://host:port`, optionally with
  `user:password@`, in `HTTPS_PROXY` or, where that is unset, `ALL_PROXY`.
  With `socks5h://` the proxy resolves the systems' names, so a name that
  resolves only on the far side works; with `socks5://` this machine resolves
  them. Leave `NODE_USE_ENV_PROXY` and `--use-env-proxy` unset, so the server
  goes through the proxy itself: Node takes no SOCKS proxy, and with either
  set and a SOCKS proxy in `HTTPS_PROXY` it exits before the server can say
  why. At startup the server says on stderr which proxy it uses and
  which variable named it, since `ALL_PROXY` may be set for other tools.
- **An HTTP(S) proxy**, `http://…` or `https://…` in `HTTPS_PROXY` (or
  `HTTP_PROXY`), with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`, which make
  Node itself send connections through it in a CONNECT tunnel. The proxy's
  own certificate, if it has one, is verified as usual.

Either way, every connection the server makes to a system goes through the
proxy, except to the hosts `NO_PROXY` names, and `init` and `new_nas` read
the certificate to pin through it. Certificates are checked inside the
tunnel, against the system's own certificate, as without a proxy: a pin, a
trusted CA, or `allowSelfSigned`. Any other SOCKS proxy (`socks4://`,
`socks://`), or a SOCKS proxy beside `NODE_USE_ENV_PROXY`, stops the server at
startup with an error. None of the server's messages quotes a proxy's
credentials.

**Pin, or use a certificate a CA vouches for, with any proxy.** Then
whoever runs the proxy sees only encrypted traffic. `allowSelfSigned` through
a proxy trusts the proxy: it accepts whatever certificate comes back through
the tunnel, so whoever runs the proxy could present their own and read the
API key. The server warns at startup about each such system.

### Keeping keys out of the config file

Use `apiKeyEnv` wherever the config file sits on a disk that others can read,
such as one that several agent sessions share: whatever is on that disk, every
session can read at any time. With `apiKeyEnv` the key reaches the server from
a vault or a secrets manager as an environment variable, and nothing writes it
to disk. No key, from the file or the environment, appears in a tool result,
an error message, the audit log or stderr, and the server starts no other
process, so none inherits the variable.

The key is out of the file, but not out of reach of other processes run by
the same OS user. The variable stays in the server process's environment for
as long as it runs, and any process of that user can read it there:
`ps eww <pid>` (`ps -E` on macOS) or `/proc/<pid>/environ` on Linux. An agent
session with a shell, running as the same user, is one command away from it.
To close that gap, run the MCP server as a user of its own, which the agent's
user cannot act as.

A process holding a key is not the model seeing it. Where the key goes, and
who types it, decides which:

- Have the vault inject the variable into the **MCP server's** environment
  when it starts: a wrapper that fetches the key from the vault at launch,
  such as `op run -- npx -y @truenas/mcp` (see [Claude Desktop](#claude-desktop)),
  or a reference your MCP host expands from a secret store. Never paste the
  key itself into the `env` of the server's entry in your MCP host's config:
  `claude_desktop_config.json`, `.mcp.json` and the like are ordinary files,
  and a key there is back on disk.
- Never into the agent's shell: a key there is one command away from being
  printed into the conversation.
- When an agent runs `init` through its shell, the password typed into it and
  the key it shows once are part of the conversation. Run `init` yourself, in
  a terminal of your own, to keep them out.
- `new_nas` asks on a page in your browser, so the key it shows once in the
  same mode never reaches the model. It saves the system only once you say on
  the page that you stored the key; otherwise it deletes the key again.

### Adding a system during a session

The `new_nas` tool adds a system to the running server and appends it to the
config file, so the model can offer to onboard a NAS you mention. Your MCP
host opens a page that truenas-mcp serves on `127.0.0.1`. Above every
question, the page warns that the server will be able to do anything the
account you choose can do, and links to TrueNAS's docs on an account and API
key with limited access. It first asks
whether the system is read-only, which writes `readOnly: true` on its entry,
and says that the key still carries every permission of its user, and that a
config file other users or agent sessions can read should
name a variable for the key rather than hold it. Then you answer the same
questions `init` asks for one system: its name and host, whether to
pin its certificate, whether the config holds the key or names a variable for
it, and either a username and password (and two-factor code) for a new API
key, or an API key to paste. Its key is named for the config's
`clientName`, which it writes if the config has none. It never replaces a
key: the system is a new one. Like `init`, it offers to delete that user's
other `truenas-mcp (…)` keys before creating the new one, but not one
another system in the config uses. Passwords, codes and keys go from
your browser to the server only, never through the model. A system whose
certificate is neither trusted nor pinned is refused. Once the key is
verified, the system is connected, written into the config file (every other
entry kept, mode 600) and usable straight away. If a step after the key was
created fails, the key is deleted again. The tool's result tells the model
whether the system is read-only, and if not, that `readOnly` on its entry or
a `tools` list limits it after a restart.

`new_nas` needs a host that supports URL-mode elicitation; with any other it
refuses, saying so, and the system has to go into the config file with
`init` or by hand. URL-mode elicitation is newer than the form elicitation
that approves changes. [Claude Code](#claude-code) supports it: version
2.1.334 was checked by hand, declaring URL-mode elicitation, opening the page
and using the system it added. Other hosts are untried here. Trying is
harmless: a host without it gets the refusal, and nothing changes.

**The page has 10 minutes.** The time starts when `new_nas` opens the page,
at the start of the call, and nothing on the page extends it; after that the call ends with "The page was not
completed in time; nothing was added." Have the system's address and a
password or API key at hand before asking. A host that cancels the call, or
gives up waiting on a tool call after a shorter limit of its own, while you
are still on the page ends it the same way. It is not offered in read-only
mode (top level, or every system), and like any tool it can be left out with
`tools`. Rewriting the file drops any formatting of your own.

#### Adding your first system from the browser

Instead of running `init`, you can start with no systems and add the first
one this way:

1. Write a config file with no systems, `chmod 600` it, at
   `~/.config/truenas-mcp/config.json` or the path you pass with `--config`:

   ```json
   { "systems": [] }
   ```

2. Point your MCP host at the server (see [Claude Code](#claude-code), which
   supports the page, or [Claude Desktop](#claude-desktop)).
   Until a system is added, every tool but `new_nas` answers that none is
   configured.
3. Ask the model to add your NAS, e.g. "add my TrueNAS at nas.local". It
   calls `new_nas`, and your host opens the page, where you answer the
   questions within the 10 minutes.

### Claude Desktop

Add the server to `claude_desktop_config.json`, run through `npx`:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "npx",
      "args": ["-y", "@truenas/mcp"]
    }
  }
}
```

For a system with `apiKeyEnv`, start the server through your vault's
launcher, so the variable is set in the server's environment alone. With
1Password's CLI, for example, and `NAS_B_API_KEY` from the config above:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "op",
      "args": ["run", "--", "npx", "-y", "@truenas/mcp"],
      "env": { "NAS_B_API_KEY": "op://Private/nas-b/credential" }
    }
  }
}
```

The `env` here holds a reference to the secret, which `op run` resolves at
launch, never the key itself (see
[Keeping keys out of the config file](#keeping-keys-out-of-the-config-file)).

The server reads its config file when it starts, so create it first, with
`init` or as above. To pin the version, name it in `args` (see
[Installing](#installing)).

### Claude Code

```bash
claude mcp add truenas -- npx -y @truenas/mcp
```

Add `--scope user` to have it in every project, not only the current one. To
pin the version, name it after `npx -y` (see [Installing](#installing)). As
with Claude Desktop, create the config file first.

### Docker

Each release is also an image, `ghcr.io/truenas/mcp`, tagged with its version
and `latest`, for linux/amd64 and linux/arm64. It runs the server as a user
who is not root, and reads its config from `/config/config.json`. Mount your
config's directory there, and run it as the user who owns that directory:

```bash
docker run -i --rm --init \
  --user "$(id -u):$(id -g)" \
  -v ~/.config/truenas-mcp:/config \
  ghcr.io/truenas/mcp:latest
```

Docker runs the `latest` it last pulled: `docker pull ghcr.io/truenas/mcp`
updates it, or name a release's version in its place to choose one.

- **`-i`, never `-t`.** The server speaks MCP over stdin and stdout, which
  `-i` keeps open; a TTY would corrupt the JSON-RPC stream.
- **`--init`.** Without it the server is the container's first process,
  which ignores SIGTERM until the server sets up its own handling once it
  has connected its systems, so a `docker stop` during startup waits ten
  seconds and then kills it. `--init` puts Docker's small init process in
  front of the server to pass signals on.
- **Mount the directory, not the file.** `new_nas` writes the config beside
  itself and renames it over the old one, which a bind mount of the file
  alone does not allow.
- **`--user`.** The config is `chmod 600` and yours, so the server can read
  it only as your uid. An MCP host does not run a shell, so its config gives
  the numbers themselves (`id -u` and `id -g` print them). With rootless
  Docker the container's root is your own user: pass `--user 0:0` instead.
- **Keys from the environment.** For a system with `apiKeyEnv`, pass the
  variable through with `-e NAME` and no value, so the key is on no command
  line (see [Keeping keys out of the config file](#keeping-keys-out-of-the-config-file)).
- **Use an IP address or a DNS name** for each system. Names like
  `truenas.local`, TrueNAS's default, are resolved by mDNS, which a container
  does not do.
- **Name the install for its keys.** A container's host name is new on
  every run, so `init` asks for a name to call the keys it creates,
  `truenas-mcp (<name>)`, and keeps it in the config; pass
  `-e TRUENAS_MCP_CLIENT_NAME=<name>` to give it without being asked. Since
  the config on the mounted directory records each key's id, running `init`
  again in a new container replaces the same key.
- **Paths in the config are the container's.** Point `auditLog` at a mounted
  directory with an absolute path, as `--trace` below; `~` is not your home
  directory in the container. `iso_download` holds the whole ISO under
  `/tmp` before uploading it, so give `/tmp` a volume of its own.

With those, Claude Desktop's entry, and a system with `apiKeyEnv` through
1Password's CLI as in [Claude Desktop](#claude-desktop), reads:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "op",
      "args": [
        "run", "--", "docker", "run", "-i", "--rm", "--init",
        "--user", "501:20",
        "-v", "/Users/me/.config/truenas-mcp:/config",
        "-v", "/Users/me/.local/state/truenas-mcp:/state",
        "-v", "truenas-mcp-tmp:/tmp",
        "-e", "NAS_B_API_KEY",
        "ghcr.io/truenas/mcp:latest",
        "--trace", "/state/trace.jsonl"
      ],
      "env": { "NAS_B_API_KEY": "op://Private/nas-b/credential" }
    }
  }
}
```

and the config's `auditLog` is `/state/audit.jsonl`. Without 1Password, the
command is `docker` and `args` start at `run`; for Claude Code,
`claude mcp add truenas -- docker run -i --rm --init …`.

**`init` needs `-it`**, since it asks its questions in a terminal. It reads
each system's certificate and creates keys over the container's network:

```bash
docker run -it --rm --init --user "$(id -u):$(id -g)" \
  -v ~/.config/truenas-mcp:/config ghcr.io/truenas/mcp:latest init
```

**To add a system to that config later,** run the same command with
`--add` after `init`. It keeps every system the config has and their
keys, and sets up only the new one; without `--add` it asks whether to
add or start over.

**`new_nas` works only with `--network host`, on Linux.** Its page listens
on `127.0.0.1` in the container and answers only that address, so your
browser cannot reach it through a published port. Host networking shares the
machine's loopback with the container; Docker Desktop on macOS and Windows
does not, so there, add systems with `init --add` or by hand. The server
cannot tell whether host networking is in use, so in a container it still
offers `new_nas` and says so itself: in the tool's description, in the
prompt that opens the page, when the page is not opened, and, with no system
configured, in its answer to every other tool, which points to `init`.

**The server stops when its host closes stdin**, as hosts built on the MCP
SDK do first when they stop a server (then SIGTERM after two seconds, and
SIGKILL two seconds after that). So the container stops with it even when
the host kills the `docker` client before its signal reaches the container.
`docker stop` sends SIGTERM, on which the server writes its last audit events
and exits.

### MCP Inspector (quick test)

```bash
npx @modelcontextprotocol/inspector npx -y @truenas/mcp
```

From a checkout of the repository, `yarn build` at its root and then
`yarn workspace @truenas/mcp run inspect` runs the Inspector against the
source instead.

List the tools, call `system_info`, then try `snapshots_create` to see the
plan/confirm flow end to end (the Inspector supports elicitation).

## Confirmation flow

Mutating tools are two-phase (the core enforces this; the server cannot skip
it). How the user approval happens depends on the MCP client:

- **Client supports form elicitation** — on a mutating call the server asks the
  client to prompt you with the exact plan (per-system API calls); accepting
  executes within the same call. Each call leads with its one-line summary and
  any caution where the tool gives one, with the full description and the exact
  call below. The confirmation token never enters the LLM's context. A client
  declaring a bare `elicitation: {}` supports form elicitation.
- **Client does not support form elicitation** — mutating calls are refused,
  and nothing is executed. Read-only tools still work. This is the default; the
  server would rather stop than approve a mutation it cannot show you. A client
  declaring only URL-mode elicitation, which `new_nas` needs, is one of these.
- **Fallback, opt-in via `"requireElicitation": false`** — the server returns
  the plan *and* a single-use, expiring token to the LLM, instructing it to
  present the plan and re-call with the token only after you approve in chat.
  Be clear about what protects you here: the token itself does **not** — it is
  minted before any approval and only binds the plan's exact arguments and
  target systems (so nothing *other* than what was shown can run). A
  misbehaving LLM could self-confirm, so on this path safety rests entirely on
  the host prompting you for every tool call — and if you have told your host
  to auto-approve this server's tools, nothing is checking. Only enable it
  when you have a specific reason and understand that tradeoff.
  Besides the text, the plan result carries `structuredContent`:
  `{ confirmation_token, expires_at, plan: { tool, args, steps } }`, with
  `expires_at` an ISO 8601 UTC timestamp and `steps` the per-system API calls,
  so a client can read the token without parsing the text. No tool declares an
  `outputSchema`, and every other result is text only.

Either way the token binds the exact tool, arguments, and target systems that
were planned — any drift is rejected and needs a fresh plan.

## Observing a session

To see what an MCP host (e.g. Claude Desktop) is doing with the server:

- **Tool-level**: set `auditLog` in the config — every tool execution (plan,
  execute, denial, per-system outcome) is appended as JSONL. A `denied`
  event keeps the arguments' names with `[redacted]` for each value, unless
  only the confirmation token was rejected; a read tool that rejects its own
  arguments is a `read` event, which records them as sent. Without `auditLog`, the same events go to stderr, which Claude Desktop captures in
  `~/Library/Logs/Claude/mcp-server-<name>.log`.
- **Wire-level**: start the server with `--trace <path>` (or
  `TRUENAS_MCP_TRACE=<path>`) to append every JSON-RPC frame in both
  directions — `initialize`, `tools/list`, tool calls, elicitation
  round-trips:

  ```bash
  tail -f ~/.local/state/truenas-mcp/trace.jsonl | jq
  ```

Note that stdio MCP servers are one-process-per-client: the Inspector cannot
attach to the instance Claude Desktop spawned — the trace file is the way to
watch that conversation.

Startup failures print a curated message; set `TRUENAS_MCP_DEBUG=1` to get
full stack traces.

A system that cannot be reached or authenticated at startup is not a startup
failure. The server starts with the systems that connected, prints a warning
naming each one that did not and why, and answers any tool call aimed at it with
that reason. `systems_connection_status` reports every system's state, so the
model can see which are down and help find the cause. A call aimed at a system
that is not connected, whether it failed at startup or lost its connection
later, tries to connect it again first, at most once every 30 seconds per
system and for at most 10 seconds; until then the call answers with the last
reason and when it was tried. The call goes ahead on the systems that are
connected, and a change aimed at one that is not is never sent anywhere else.

## Development

This needs a checkout of [the repository](https://github.com/truenas/mcp),
not the npm package. From its root:

```bash
corepack enable          # once, to enable Yarn 4
yarn install
yarn build               # the base first, then this package, to dist/ via tsup
yarn typecheck           # tsc --noEmit, both packages
yarn test                # vitest, both packages
yarn lint                # eslint, both packages
yarn test:dist           # this package's tier 2, against dist/
```

This package depends on `@truenas/mcp-base` through `workspace:*`, so it always
builds against the base beside it. Rebuild the base after changing it; this
package reads its `dist/`.

To run the server from the checkout instead of npm, after `yarn build`,
create the config with `yarn workspace @truenas/mcp run init` (it runs from
source, against the base's `dist/`) and point the host at the built server
with `node`, using the full path to the checkout:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "node",
      "args": ["/path/to/truenas-mcp/packages/server/dist/cli.js"]
    }
  }
}
```

## Known limitations (early access)

- A system's role comes only from the config's `readOnly`: otherwise every
  credential is treated as Full access, whatever its TrueNAS role. Real role
  introspection is a core follow-up.
- Rate limiting is not implemented in the core yet.
- Credential revocation requires a server restart (config is read at startup).
