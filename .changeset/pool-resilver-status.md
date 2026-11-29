---
"@truenas/mcp-base": minor
---

Add `pool_resilver_status`, a read-only tool reporting each pool's most recent resilver: its state (a paused one as `PAUSED`), times, duration, error count, progress counters and, while it runs, the estimated seconds left. A pool whose last scan was a scrub, one never scanned and one not being read each report their own state.
