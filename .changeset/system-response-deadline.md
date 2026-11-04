---
"@truenas/mcp-base": patch
---

A system that stops responding no longer hangs every call that includes it. A request to a system that goes unanswered for 30 seconds, or a system's part of a call still running after 120 seconds, ends that system's part with an error naming it and saying it did not respond; the other systems' results are still returned. Every request of that call still waiting to be sent to the system is withdrawn, and no later one is made, so nothing is sent when it reconnects. The exception is a container operation already started, which is left to finish so that a restart is never left half done. A confirmed change on a system given up on is reported as an unknown outcome: it may or may not have been applied.
