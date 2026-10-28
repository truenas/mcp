---
"@truenas/mcp-base": minor
---

Add `app_start` and `app_stop`, which start and stop one installed application. Each plan names the app and its current state, and a stop's plan says what the app serves will be interrupted. An app already in the requested state is reported as such rather than as an error, and the plan for starting a running app says its containers are recreated.
