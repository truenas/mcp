---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

Tool descriptions no longer carry their result guidance, which is already delivered with a tool's first result. That takes 54 tools' guidance (about 121,000 characters) out of every `tools/list`: the full-access list goes from 576,571 to 455,636 characters. The cross-tool pointers a caller needs before choosing a tool stay in its description. Each description is now held to 2,000 characters, with the 72 already over it held at their current length.
