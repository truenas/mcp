---
"@truenas/mcp": patch
---

The server gives every system it connects a file content reader, so `vm_logs` returns a virtual machine's log instead of failing because the deployment cannot read file content. The log is downloaded from the host the system is connected over, and `allowSelfSigned` applies to the download as it does to the connection.
