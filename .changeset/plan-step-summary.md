---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

Plan steps can carry a short account for an approval card. `PlanStep` gains an optional `summary` (one plain line, verb first), `caution` (the one consequence a person must not miss, where there is one) and `kind` (`check` for a step that changes nothing, `change` otherwise), written by the tool from the same inputs as the call; `description`, `method` and `params` are unchanged. `pool_create`, `dataset_create`, `apps_pool_set`, `user_create`, `smb_share_create`, `service_control` and `service_set_start_on_boot` carry them on every step, as do the switching tools' read steps. A host falls back to `description` where a step has no `summary`. The stdio server's approval prompt leads each call with its summary and caution, with the full description below.
