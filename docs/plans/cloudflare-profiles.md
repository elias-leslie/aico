# Cloudflare connections and approved DNS changes

## Project reads

SeeYouSunday has a separate OAuth login, callback state and account binding. Every project command needs `--profile seeyousunday`. Omitting it selects the existing personal connection, even with `--account`. The CLI takes a per-login lock before loading credentials and holds it through the command and any rotation. This serializes local commands sharing a home directory. It cannot coordinate other hosts or tools using the login directly.

Existing grants keep their original permissions. The coordinator can arrange one new OAuth consent with `st cloudflare login --profile seeyousunday --account ACCOUNT_ID` for the intended account only. Check the account and scopes with `st cloudflare status --profile seeyousunday`. Keep the callback private. The new commands require only these additions to the project's existing reads.

| Command after `st cloudflare` | Additional read scope |
| --- | --- |
| `workers --profile seeyousunday` | `workers-scripts.metadata_read` |
| `worker-scripts --profile seeyousunday` | `workers-scripts.metadata_read` |
| `worker-routes --profile seeyousunday --zone example.com` | `workers-routes.read` |
| `r2-buckets --profile seeyousunday` | `workers-r2.metadata_read` |

Each lists a page. Exact collection paths also work with `api GET` and return the same limited fields, including with `--raw`. Use the returned pagination information and the provider's supported page parameters. R2 uses a cursor and the default jurisdiction. See [Workers](https://developers.cloudflare.com/api/workers/methods/list/), [legacy scripts](https://developers.cloudflare.com/api/workers/legacy/scripts/methods/list/), [routes](https://developers.cloudflare.com/api/workers/routes/methods/list/) and [buckets](https://developers.cloudflare.com/api/r2/buckets/methods/list/). There is no project operation for source, bindings, logs, objects or arbitrary MCP execution. DNS listings now include MX priority when supplied, including zero.

The reported Access app and policy failures remain undiagnosed. After rollout, check the named grant and compare the sanitized failure category or recognized numeric code for each read. Check Zero Trust onboarding separately before concluding a scope is missing. Do not expand permissions based on an opaque tool error.

## One CNAME at a time

```sh
st cloudflare dns --profile seeyousunday --zone example.com --name www.example.com --type CNAME
st cloudflare dns-change --profile seeyousunday --account ACCOUNT_ID \
  --zone example.com --name www.example.com --from old.example.net --to new.example.net
```

Use lowercase fully qualified hostnames without trailing dots. Leave the requesting process connected. The root grant service verifies the configured profile, MCP account identity, active zone and exact existing record. The live Aico card shows who asked, the actual account ID, profile, zone, CNAME, old and new destinations, proxy mode, TTL, risk and recovery. Notifications omit the DNS details. An enrolled phone or browser key, or the tray security key, can approve or deny. Pairing alone gives no approval rights.

The signature binds the displayed request. The host also incorporates the exact change, record snapshot and agent into the private challenge. It checks the original socket peer, process and session and reads the account, zone and complete record again. Disconnect, denial, revocation, expiry, a different record or any field drift stops application. Only that waiting connection can use approval, once within one minute of the tap. A service restart cancels outstanding operations. There is no reusable grant, arbitrary payload or separate apply command.

The service serializes local applications and records consumption before sending one [DNS PATCH](https://developers.cloudflare.com/api/dns/records/methods/edit/) with only `content`. It compares the readback with the old record except for that destination and `modified_on`. Comments, tags, TTL, proxy state, settings and other fields stay intact or the result is unconfirmed. Other types, apex, wildcards, creates, deletes and renames are excluded. The read and patch are separate provider calls. Avoid external edits in that interval. On lost confirmation inspect live DNS before doing anything else. Recovery is a fresh review with the observed current destination as `--from` and the previous one as `--to`. Cached answers can outlive the change.

## Rollout and consent

1. The Aico coordinator owns release of the CLI manifest and client and the signed host-steward update on the grant host. Verify installed help and the existing phone approval flow. Android's generic confirmation gives the approval duration. Only the CLI readback or the final grant history confirms a change.
2. The owner controls the project OAuth consent above and separately decides whether to enable DNS changes, which records qualify and whether existing enrolled approval keys should be used. Without a configured file the operation fails before requesting approval.
3. For the writer, use a dedicated [account-owned token](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/) with Account Resources Read for [MCP account detection](https://github.com/cloudflare/mcp#option-2-api-token) and DNS Edit restricted to that specific zone. DNS Write also permits [zone details](https://developers.cloudflare.com/api/zones/methods/get/) and [record details](https://developers.cloudflare.com/api/dns/records/methods/get/). The provider token covers the zone. The root service further limits writes to explicitly configured record IDs. Verify the provider policy when provisioning, since the service checks identity and targets but cannot inventory the token's full permissions.
4. The owner provisions `/etc/host-steward/grants/cloudflare-dns.json` as a root-owned private regular file (0600) in the protected grants directory. Fields are `profile` (seeyousunday), `account` (ID), `zone` (domain), `zone_id`, `records` (object mapping each allowed full hostname to its record ID) and `token`. Keep it out of Aico Logins, command arguments, environment variables, Git and chat. The signed service constructs its own fixed MCP calls. No write credential reaches the CLI, generic grant use, `api` or `call execute`.
5. After consent, verify the read commands against the intended account, exercise denial first, and verify a separately authorized low-impact change and recovery. Local tests use synthetic credentials, signatures and provider replies. They establish no live Cloudflare or handset result.

## Limits and follow-up

Host attribution identifies an Aico agent from process ancestry. The kernel peer and original connection bind application. Session labels alone cannot authenticate a hostile process sharing the Unix account, and unrestricted root can bypass local controls. The older personal OAuth grant remains usable through normal Logins and raw personal `api` and `call`. This release leaves that authority and the existing backup and drift guard intact.

- **Personal adoption.** Inventory delegated callers and raw operations. Establish a separate read-only connection and compare guard snapshots, including DNSSEC, Access, tunnel configurations and rollback verification. Migrate each required change to a reviewed operation. Only after owner consent and parity, retire the old write grant and its raw paths.
- **Access.** Resolve onboarding and read failures first. Start with a single application policy attachment. Show the effective audience and policy order, check for lockout and bypass, and bind the before state and reverse operation. Preserve unrelated policy fields.
- **Workers.** Start with an existing route pointing to an existing Worker. Show the zone, pattern, old and new Worker and traffic impact. Recheck both targets, verify the result and support a separately reviewed reversal. Keep deployment, source, secrets, logs and R2 object access separate.
