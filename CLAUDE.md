# truenas-mcp

A Yarn 4 workspace with two packages, each with its own conventions:

- `packages/base` (`@truenas/mcp-base`): the core library. Its `CLAUDE.md` is
  the reference for the catalog and the design decisions behind it.
- `packages/server` (`@truenas/mcp`): the standalone stdio server over the base.

The server depends on the base through `workspace:*` and reads its `dist/`, so
run `yarn build` at the root after changing the base and before typechecking
or testing the server. `yarn verify` runs what CI runs.

A change to what either package ships needs a changeset (`yarn changeset`);
see `RELEASING.md`. Both packages share one version.
