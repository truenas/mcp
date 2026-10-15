# TrueNAS MCP

TrueNAS management over the [Model Context Protocol](https://modelcontextprotocol.io),
as two npm packages built from this repository:

| Package | Directory | What it is |
|---|---|---|
| [`@truenas/mcp`](packages/server) | `packages/server` | The standalone server. Run it with `npx @truenas/mcp` from any MCP host, such as Claude Desktop, against your own TrueNAS systems and API keys. No cloud account. |
| [`@truenas/mcp-base`](packages/base) | `packages/base` | The shared core: tool catalog, system registry, plan and confirm safety model, multi-system fan-out. A plain TypeScript library with no environment assumptions, for embedding the tool layer in another host, such as a browser. |

The server is one consumer of the base; the TrueNAS Connect UI is another.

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

## Releasing

Both packages are released together at one version. See
[RELEASING.md](RELEASING.md).

## License

Both packages are licensed under the GNU Affero General Public License,
version 3 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
