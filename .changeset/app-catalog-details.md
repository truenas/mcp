---
"@truenas/mcp-base": minor
---

Add `app_catalog_details`, a read-only tool over what the TrueNAS app catalog offers. It searches the catalog, or reads up to ten apps by name. For a named app it reports the description, the available versions, and what the latest version's install form asks for: the kinds of storage each storage entry can use, whether a password or other secret has to be chosen, and any other setting with no default. It reads the form the same way `app_install` does, so an app it reports as needing a secret is one `app_install` refuses.
