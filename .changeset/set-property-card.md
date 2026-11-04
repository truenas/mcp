---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

`dataset_set_property`'s plan steps carry a one-line `summary` and a `kind` for the approval card, such as "Set snapdir on tank/media to VISIBLE (now DISABLED, set on this dataset)". The change step carries a `caution` where there is a consequence not to miss: `snapdir` VISIBLE or HIDDEN exposing every snapshot through a share, or INHERIT where the parent may; `readonly` ON, or INHERIT from a read-only parent, failing every write; `exec` OFF stopping programs; and a `recordsize` set over an inherited or default one, which no tool here can make inherit again. No caution is given for a change the plan says does nothing. The full description is unchanged.
