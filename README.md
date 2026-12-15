# TrueNAS MCP

TrueNAS management over the [Model Context Protocol](https://modelcontextprotocol.io),
as two npm packages built from this repository:

| Package | Directory | What it is |
|---|---|---|
| [`@truenas/mcp`](packages/server) | `packages/server` | The standalone server. Run it from any MCP host, such as Claude Desktop, against your own TrueNAS systems and API keys. No cloud account. |
| [`@truenas/mcp-base`](packages/base) | `packages/base` | The shared core: tool catalog, system registry, plan and confirm safety model, multi-system fan-out. A plain TypeScript library with no environment assumptions, for embedding the tool layer in another host, such as a browser. |

The server is one consumer of the base; the TrueNAS Connect UI is another.

> **Early access.** truenas-mcp is in early access: do not connect it to
> production systems. Use it only with test or lab systems whose data you can
> afford to lose. Its tools change the systems they are connected to
> (`pool_create` erases disks, `system_update_apply` and `system_reboot` take a
> system down), and a 0.x minor release may change the config or the tools in
> ways that break what worked before.

## Installation

The server is published to npm as `@truenas/mcp`, which needs Node.js 22 or
later, and as a Docker image, `ghcr.io/truenas/mcp`, which needs only Docker
([below](#with-docker)). With Node.js, `npx` runs it without a separate
install.

1. Create the config file, which names your TrueNAS systems and holds their
   API keys:

   ```bash
   npx -y @truenas/mcp init
   ```

   It asks for each system, writes `~/.config/truenas-mcp/config.json` with
   `chmod 600` (another path with `--config <path>`, which the server then
   needs too), and offers to check the connection. The
   [server README](packages/server/README.md#setup) describes the file and
   each setting, if you would rather write it yourself.

2. Point your MCP host at the server with `npx`. For Claude Desktop, add it
   to `claude_desktop_config.json`:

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

   Restart the host after editing its config.

To run the server from a checkout of this repository instead, see
[Development](#development).

### With Docker

Without Node.js, or to keep the server in a container, run the image
instead. It reads its config from `/config`, so mount the config's
directory there, and run it as the user who owns that directory.

1. Create the config file with `init`, which asks its questions in a
   terminal and so needs `-it`:

   ```bash
   mkdir -p ~/.config/truenas-mcp   # else Docker creates it, owned by root
   docker run -it --rm --init --user "$(id -u):$(id -g)" \
     -v ~/.config/truenas-mcp:/config ghcr.io/truenas/mcp:latest init
   ```

   To add a system later, run it again with `init --add`, which keeps the
   systems the config has and their keys.

2. Point your MCP host at `docker`. For Claude Desktop, with your own home
   directory, and the numbers `id -u` and `id -g` print, since a host runs
   no shell to work them out:

   ```json
   {
     "mcpServers": {
       "truenas": {
         "command": "docker",
         "args": [
           "run", "-i", "--rm", "--init",
           "--user", "501:20",
           "-v", "/Users/me/.config/truenas-mcp:/config",
           "ghcr.io/truenas/mcp:latest"
         ]
       }
     }
   }
   ```

   Serve with `-i` and never `-t`: the server speaks MCP over stdin and
   stdout, which a TTY would corrupt.

The server README's [Docker](packages/server/README.md#docker) section has
the rest: what each flag is for, passing keys with `-e`, mounting
directories for the audit log and the trace, and what does not work in a
container (`.local` names, and `new_nas` outside `--network host` on
Linux).

## Development

```bash
corepack enable          # once, to enable Yarn 4
yarn install
yarn build               # the base first: the server compiles against its dist/
yarn typecheck
yarn lint
yarn test
yarn verify              # everything CI runs
```

Run a script in one package with `yarn workspace <name> run <script>`, for
example `yarn workspace @truenas/mcp run inspect`.

To run the server from this checkout in an MCP host, after `yarn build`,
create the config with `yarn workspace @truenas/mcp run init` and point the
host at the built server with `node`, using the full path to the checkout:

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

After pulling changes, run `yarn install` and `yarn build` again.

## Releasing

Both packages are released together at one version. See
[RELEASING.md](RELEASING.md).

## License

Both packages are licensed under the GNU Affero General Public License,
version 3 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
