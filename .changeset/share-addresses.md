---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

Share tools report the address a computer opens a share on. Each `shares_list` row, and the results of `smb_share_create` and `nfs_share_create`, carry `addresses`: `windows` (`\\host\share`) and `url` (`smb://host/share`) for SMB, `address` (`host:path`) for NFS, built from the host the catalog is connected over, as `apps_list` builds a web address. An address is null, with `unavailable` saying why, where that host cannot be read or is a loopback tunnel. `by_name` gives the same address by the system's NetBIOS name (SMB) or hostname (NFS), marked as working only where the network resolves it. The descriptions tell the model to give these addresses and never build one. The two create plans gain a last read step for that name.
