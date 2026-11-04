---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

A call in which nothing succeeded is now marked as an error (`isError`) to the MCP client: a read that failed on every system, a plan that could be made nowhere, and an approved execution that failed on every system, which is no longer introduced as if it had worked. A job the call started whose tracking ended in any state other than SUCCESS or FINISHED (FAILED, ABORTED) now counts as that system not succeeding: the system's result carries `jobFailures` naming the job, its state and its error, and the audit log records that instead of `ok`. `succeeded` is exported to tell a system's result that succeeded from one that did not.
