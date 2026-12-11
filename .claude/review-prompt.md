Please review the changes and provide comprehensive feedback.

Focus on:
- Code quality and best practices
- Maintainability, good architecture design and patterns
- Adherence to project conventions
- Potential bugs or issues
- Performance considerations
- Security implications

This repository holds two packages. Review each change against the section
for the package it touches, and against both when it changes the base's
public API, since the server is one of that API's consumers.

## packages/base (`@truenas/mcp-base`)

This is the shared core TypeScript library for TrueNAS MCP: the tool catalog,
system registry, safety model (plan/confirm, roles), and multi-system fan-out
used by both the standalone community server and the TrueNAS Connect browser
adapter. Pay particular attention to:
- Safety invariants: mutating tools must never execute without a valid,
  single-use confirmation token bound to the exact tool + arguments + target
  systems; irreversibly destructive operations must stay out of the catalog;
  the advertised tool list must respect role filtering.
- No environment assumptions: the core must not touch the filesystem, process,
  network APIs, or DOM directly — everything environment-specific enters
  through the injected interfaces (CredentialProvider, ConfirmationGate,
  AuditSink). It must run in both Node and the browser.
- Credential isolation: no shared state between registered systems; credentials
  must never appear in results, plans, or audit events.
- Type safety: avoid `any`, prefer precise types, and ensure generics are used
  correctly.
- Public API surface: exported types, functions, and method signatures are
  contracts — watch for breaking changes, inconsistent naming, and missing or
  misleading JSDoc.
- Async correctness: unhandled promise rejections, missing `await`, and race
  conditions — especially in the fan-out and executor paths.
- Resource lifecycle: API clients, subscriptions, and listeners should be
  cleaned up and not leak.
- Job tasks: a tool's `JobTask.start` must make exactly the call `execute`
  makes, after the same refusals, and `finish` must build `execute`'s result
  from the job's record alone, reading every argument it reports back from
  the job's params. A task only ever stands for a confirmed call.

## packages/server (`@truenas/mcp`)

This is the standalone (community) TrueNAS MCP server: the stdio adapter that
wires the shared `@truenas/mcp-base` core (tool catalog, system registry,
plan/confirm safety model, multi-system fan-out) to an MCP host, a local
config file, and local audit sinks. Pay particular attention to:
- Confirmation-gate contract: `ConfirmationService.mint` may only be called
  after a real user approval — through the elicitation gate, or the documented
  fallback path. The server must never execute a mutating tool without a
  token, and safety decisions must never be delegated to the LLM.
- Multi-round-trip state: what a call carries between rounds (`requestState`)
  comes back from the client, so it must stay signed and verified before any
  handler reads it, and must never carry a secret, since the client can read
  it. Client capabilities are read per request.
- Protocol hygiene: stdout is the MCP channel — nothing but protocol traffic
  may ever be written to it; all human-facing output goes to stderr.
- Credential hygiene: the config file holds API keys, or names the
  environment variable (`apiKeyEnv`) each is read from — file-permission
  handling matters, and keys from either source must never leak into logs,
  tool results, audit events, or error messages. In `apiKeyEnv` mode no key
  may be written to disk, and the server must not pass its environment to
  any process it starts.
- Error surfacing: tool failures must come back as structured,
  LLM-interpretable `isError` content rather than crashes; startup and CLI
  failures need clear human-readable messages and correct exit codes.
- Interactive flows: `init` must behave correctly with both TTY and piped
  input (buffered answers, masked secrets, validation re-prompts).
- Async correctness: unhandled promise rejections, missing `await`, and race
  conditions; timers and timeouts must be cleaned up.
- Resource lifecycle: API clients and the registry must be closed on shutdown
  and on error paths; nothing should keep the process alive after the
  transport closes.
- Type safety: avoid `any`, prefer precise types, and keep the exported API
  surface consistent with the core's conventions.

Some common pitfalls to watch for:
- Fixing an issue in a specific place without considering other places or overall architecture.
- Leaving in unused code.
- Missing or inadequate test coverage for new behavior.
- Writing tests that interact with methods that should be private or protected.
