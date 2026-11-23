---
"@truenas/mcp-base": minor
---

`disks_list` reports each disk's `identify_light`, the locate light of the enclosure bay `enclosure2.query` lists the disk in, so the change `disk_identify` makes can be read back later. `bay_lookup` says why a light is null: a slot that reported no state (`FOUND`), no managed enclosure slot listing the disk (`NOT_FOUND`), more than one listing it (`MULTIPLE`), or enclosures that could not be read in full (`UNREADABLE`, with `bay_read_error`). An enclosure read that fails leaves the disks listed.
