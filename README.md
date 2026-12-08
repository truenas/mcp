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

You need Node.js 22 or later. The server is published to npm as
`@truenas/mcp`, and `npx` runs it without a separate install.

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
