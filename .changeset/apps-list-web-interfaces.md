---
"@truenas/mcp-base": minor
---

`apps_list` reports `web_interfaces` for each app: one entry per web interface the system reports, with the URL as the system gave it and an `address` to open. Where the system gives the host as 0.0.0.0, the address uses the host the catalog is connected to, as the TrueNAS web UI does. An empty list means the system reported no web interface for the app, and a null address means it could not be worked out.
