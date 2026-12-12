# Cloudflare periodic backup & drift guard (Aico)

## Scope
Own only the Aico implementation for periodic private sanitized Cloudflare configuration backups and dangerous-drift detection, alerting the owner through Aico's existing Android FCM + Status pipeline (`packages/notify`, `packages/status`, `packages/jobs`, `packages/ops`). No new UI, no new wrappers, no live Cloudflare mutations, no new API keys or OAuth scope expansion.

## Verified `st cloudflare` permissions (2026-12-12)
Saved OAuth grant (`cloudflare-mcp-oauth`, workstation `davion-sidarli` only):
`offline_access user:read account:read zone.read dns.read dns.write access-app.read access-app.write access-policy.read access-policy.write access-group.read argotunnel.read argotunnel.write`

### Active checks
1. **Sanitized configuration backup** -> `/srv/workspaces/backups/cloudflare/managed` (`0700` dirs, `0600` files, atomic durable writes; daily covered on workstation only via `/srv/workspaces` T7 + Drive backups):
   - Zone metadata (`/zones/{zoneId}`), DNSSEC (`/zones/{zoneId}/dnssec`), DNS records (`/zones/{zoneId}/dns_records?per_page=500`), Access apps + policies (`/accounts/{accountId}/access/apps?per_page=100`), reusable Access policies (`/accounts/{accountId}/access/policies?per_page=100`), Access groups (`/accounts/{accountId}/access/groups?per_page=100`), Tunnel metadata + ingress configs (`/accounts/{accountId}/cfd_tunnel`, `/cfd_tunnel/{id}/configurations`), edge TLS cert metadata, public RDAP metadata, and `st cloudflare status` grant metadata.
   - Strict field allowlisting + defense-in-depth secret stripping (no API tokens, OAuth tokens, client secrets, or tunnel secrets).
   - Writes `latest.json` (only on complete required fetch), `state.json` (per-scope last-good cache & active alert state), and `history/YYYY-MM-DD.json` (plus `history/YYYY-MM-DD-<hash8>.json` on config change within a day; no auto-pruning).
2. **Unexpected public web hosts & Access coverage drift** (DNS + Access apps + Tunnel ingress):
   - The hardened zone has 27 DNS records. The 23 proxied CNAMEs serve 20 private HTTP hosts behind Access, two Fleet TCP peers and one public Pages site. One apex verification TXT and three no-mail protections (null MX, SPF TXT and DMARC TXT) account for the other four records.
   - The 15 Access apps have 19 policy links. They include 13 self-hosted apps covering the 20 web hosts, WARP enrollment and the app launcher. The launcher and PVE share the same owner-only allow policy. There are no Bypass policies.
   - Critical drift on: any routing DNS record (`A`, `AAAA`, `CNAME`) or non-TCP tunnel ingress hostname without a matching Access app outside the explicit non-Access allowlist; any unexpected/unproxied routing DNS (`A`, `AAAA`, `CNAME`); DNSSEC not active; zone paused/non-active.
   - Back up non-routing records such as `TXT`, `MX`, `CAA`, `SRV` and `NS` without raising public-host alerts. Sanitized TXT values stay in the private snapshots. Omit them from the state cache, logs, Status, notices and CLI output, including rollback diffs.
   - Powered-off host invariant: never inspect origin HTTP reachability or infer exposure/failure from `tunnel.status` (`down`/`inactive`) or `connections === 0`.
3. **Access Bypass & broad policy drift** (Access apps + reusable policies + groups):
   - All 26 reusable policies remain. The shared service policy was detached from seven apps (`aico`, `app`, `browser`, `neri`, `bb`, `mf` and `port`). An unknown app ID or an unapproved policy link on a baseline app triggers a critical alert. Removing links stays quiet as long as the app retains a policy.
   - Critical drift on: any `bypass` policy, any Access app with 0 policies, any broad rule (`everyone`, `email_domain`, `any_valid_service_token`, broad IP CIDR like `0.0.0.0/0` or `::/0`, `geo`), any unapproved email address or unapproved service token UUID added to a policy/group.
4. **Edge TLS certificate expiry** (direct read-only TLS SNI handshake to Cloudflare edge on configured hostnames; works even when origin host is powered off):
   - For split DNS, the guard uses public DNS over HTTPS, validates the global IP and sends the original hostname as SNI. `host-steward` still monitors the local Caddy certificate.
   - Warn <= 21 days (Status only), Critical + FCM (`interrupt: 'security'`) <= 14 days.
5. **Domain registrar expiry & transfer lock** (public Google Registry RDAP `https://pubapi.registry.google/rdap/domain/summitflow.dev`):
   - Warn <= 60 days (Status only), Critical + FCM (`interrupt: 'security'`) <= 30 days or if `client transfer prohibited` disappears.
6. **PVE origin TLS**
   - The protected tunnel snapshot includes the HTTPS ingress for `pve.summitflow.dev` with `caPool` set to `/etc/pve/pve-root-ca.pem`, `originServerName` set to `davion-gem` and `noTLSVerify` set to `false`. The rollback comparison detects changes to each setting.
   - A missing route, a change away from HTTPS, disabled verification, or a missing or changed CA pool or server name triggers a critical alert. The check reads tunnel configuration without contacting PVE.
7. **Verified rollback**:
   - `aico backups cloudflare verify-rollback [--snapshot PATH]` validates snapshot integrity (schema, SHA-256, zero secrets, complete baseline sections) and computes a non-mutating deterministic rollback plan/diff without touching Cloudflare.

### Inactive checks (blocked by saved OAuth scopes; not expanded)
- Access service token expiry (`/access/service_tokens` -> 403 `access-service-token.read`)
- User/Account API token expiry (`/user/tokens` -> 403 unsupported by OAuth; `/accounts/{id}/tokens` -> 403 `account-api-tokens.write`)
- Zone SSL/TLS settings & Certificate Packs API (`/settings/*`, `/ssl/*` -> 403 `zone-settings.read`, `ssl-and-certificates.read`)
- Pages projects API (`/pages/projects` -> 403 `page.read`)
- Workers routes API (`/workers/routes` -> 403 `workers-routes.read`)
- Zero Trust organization / global require-Access settings (`/access/organizations` -> 403)
- Cloudflare Registrar auto-renew flag (`/registrar/domains` -> 403)
- SeeYouSunday account (not in saved grant; no onboarded zones/Pages/Workers)

## Integration points (reuse existing mechanisms)
- Config/baseline data: `packages/ops/data/cloudflare-guard.json`
- Implementation: `packages/ops/src/cloudflare-guard.ts` (+ unit/integration tests `packages/ops/src/cloudflare-guard.test.ts`), wired into existing `aico backups cloudflare <run|status|verify-rollback>` (`packages/ops/src/backups.ts`)
- Scheduler: `cloudflare-guard` job in `packages/jobs/data/jobs.json` (`home: "davion-sidarli"`, `every_min: 360`, running `["../../web-server/scripts/aico", "backups", "cloudflare", "run", "--scheduled"]`)
- Status rows: `davion-sidarli/cloudflare-backup` (`kind: 'backup'`, `project: 'aico'`) and `davion-sidarli/cloudflare-drift` (`kind: 'check'`, `project: 'aico'`) via `@aico/status` `postStatusRows`
- Alerts: existing one-door `POST /api/notices` and `POST /api/notices/resolve` (`source: 'aico'`, `key: 'cloudflare-drift:...'`, `interrupt: 'security'`) + named `cloudflare-drift` rule in `packages/notify/src/types.ts` (renders automatically in Settings > Notifications with zero new UI)
- Partial/unavailable fetches preserve `latest.json` and per-scope last-good state and emit zero false drift alerts. Normal operation stays completely quiet.
- The `cloudflare` parent and its managed backup directories use mode `0700`. Files use `0600`.
- An unavailable grant, zone list, zone, DNSSEC, DNS, Access or tunnel configuration read marks the backup row failed. Status handles sustained backup failures through its existing 26-hour `data-risk` rule. If only edge TLS or RDAP is unavailable, the backup row shows a warning. Partial reads leave existing drift alerts open.
