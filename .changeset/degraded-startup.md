---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

The server keeps serving when a configured system cannot be reached or authenticated at startup. That system stays known, a tool call aimed at it answers with why it is not connected, and the new `systems_connection_status` tool reports every system's state. The base adds `connectAvailableSystems`. Connect failure messages never include the API key. **Breaking** (a minor bump while the version is 0.x, per RELEASING.md): `SystemRegistry.resolve` now returns `ResolvedSystem[]`, which can hold an `UnavailableSystem` with no `client`, and `SystemRegistry.get` throws for a system registered as unavailable.
