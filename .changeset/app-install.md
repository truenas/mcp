---
"@truenas/mcp-base": minor
---

Add `app_install`, which installs one app from the TrueNAS app catalog with its install form's default settings. It can attach folders the person already has, so the app can reach their files. It plans first and acts only once the plan is approved. The plan says what will be installed, which folders the app can reach and the port its web interface is published on. It takes no `values`. Where the install form requires a password or other secret, or any other setting with no default, the plan fails, naming each one and the web UI page with that app's install form, where the person installs it instead. The result says whether the app is running.
