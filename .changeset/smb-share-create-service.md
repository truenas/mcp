---
"@truenas/mcp-base": minor
---

`smb_share_create` makes the share reachable. Its plan states whether the SMB service is running and set to start at boot, and by default starts it and sets it to start at boot as two more steps approved with the share. `start_service: false` leaves the service alone, and the plan then says whether anyone can connect. The result reports the service as read after the call, as `smb_service`, with `running` UNKNOWN wherever the state could not be read.
