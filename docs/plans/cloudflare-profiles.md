# Separate Cloudflare connections

Keep existing personal commands and credentials intact. A named SeeYouSunday connection uses its own Aico login and pending approval. Bind it to one explicitly selected account and reject missing or mismatched grants. Start with read permissions.

Exercise selection, account checks, refresh, and failure paths with synthetic grants. Verify installed command help on Aico and leave consent and live account work with the SeeYouSunday session.

## Agent reads and approved changes

1. Extend only the named project read profile with Worker script, route and R2 bucket metadata. Keep code, logs, object data and arbitrary execution out. Serialize rotating refreshes across local CLI processes and sanitize provider failures.
2. Start with changing one existing CNAME destination in a configured project zone. Have the root grant service verify the Cloudflare account, zone and live record through the official MCP server, generate the review, and keep the separate account token private. Use the existing signed tray, browser and phone decisions. Bind one application to the requesting process and the frozen change. Recheck before sending and fail closed on any drift or ambiguity.
3. Exercise the CLI, MCP and signed approval boundaries with synthetic data, including denial, concurrency and replay. Leave installation, consent and live verification with the coordinator.
4. Move personal use only after checking the guard and all other consumers against a separate read grant. Inventory Access and Worker changes before adding typed operations with their own narrow permissions and recovery steps.
