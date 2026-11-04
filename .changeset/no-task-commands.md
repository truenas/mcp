---
"@truenas/mcp-base": patch
---

`automated_tasks_list` no longer returns a cron job's `command` or an init/shutdown entry's `command` or `script` path, because that text can hold an inlined password, key or token. Each cron job and init/shutdown entry now carries `web_ui`, naming the web UI page that shows its command and how to find the entry there. An init/shutdown entry's `type` still says whether it runs a command or a script.
