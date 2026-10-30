---
"@truenas/mcp-base": patch
---

A system that comes back after a reboot no longer answers every call with `ENOTAUTHENTICATED` until the server is restarted. When the socket reopens and the session is still not authenticated, the client logs in again with the system's API key, five seconds after the socket opens and then every thirty seconds until a login succeeds or the socket closes.
