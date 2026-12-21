# Fleet link (M11a)

The Tether daemon owns one TLS 1.3 connection per configured peer pair. The
machine with the lower short hostname dials by default. WAN peer hubs can set
an explicit dialing direction. Roles determine who can open each channel. Control
HTTP, event streams, terminal processes, uploads, notes sync and job leases use
that connection. SSH is a manual administration/rescue route, never a fallback.

Each machine generates an Ed25519 key in its Aico state directory, mode 0600.
Node's crypto and TLS implement all cryptography. OpenSSL only issues the
self-signed certificate wrapper: Node 22 can read X.509 certificates but has no
certificate issuance API. The certificate is not a CA or a trust root. Both ends
check its Ed25519 public key against the root-owned allowlist before accepting
application traffic. Hello/auth signatures bind the names and protocol version
to the TLS exporter, preventing a captured auth frame from being reused on a
new connection. See [Node TLS](https://nodejs.org/docs/latest-v22.x/api/tls.html)
and [Node crypto](https://nodejs.org/docs/latest-v22.x/api/crypto.html).

`contracts/fleet-frames.schema.json` defines hello, auth, control, event, sync and
terminal-view frames. Channel opens name a local service (control, sync, jobs),
carry a command argv (exec), or carry a loopback port (tcp, below). Proxies live under `$XDG_RUNTIME_DIR/aico/fleet`,
separate from legacy SSH sockets. Data frames carry bytes as base64. Terminal
commands preserve literal argv, stdout, stderr, stdin and exit status.

## Lent ports

A machine can lend ports on its loopback to a worker: `forwards` in that
worker's entry of the lending machine's `hosts.json` (for example the Neri
backend, 3017, to `neri-hunters`). A worker (`"mode": "worker"`) sends a
`forwards` channel to each linked peer on connect and every minute; the peer
answers `{"ports":[...]}`. The worker listens on `127.0.0.1:<port>` for each
and opens a `tcp` channel with that `port` per connection; the lender checks the
port against its current `hosts.json` before connecting to its own
`127.0.0.1:<port>`, and closes the channel otherwise. Both worker and full roles
may open `forwards` and `tcp`; nothing is lent by default. Older releases close
the link on these two targets, so update the lending machines first.

## Enrollment

Run `tether fleet identity ROLE` on the new machine. Its JSON contains only the
machine's public key, short hostname and enrollment code. Save that public JSON
on the approving machine, then run:

```sh
tether fleet enroll /path/to/public-enrollment.json
```

The existing Needs-you ask shows the machine and code. Compare it with the
new machine's display. Once the owner answers Approve, a root invocation of
`tether fleet approve PUBLIC_FILE ASK_ID ALLOWLIST` checks the exact answered
question and atomically adds that pin. Reject, an open ask, another code or a
replacement key is refused. The daemon never writes pins. Initial enrollment
uses the owner's administration route to distribute the approved public
allowlist to both machines. No existing credentials are copied.

The allowlist contains `pins` and the consumed `usedAskIds`. A pin includes
`name`, `publicKey` (base64 SPKI), `role` and any explicit guest management grant.
The file must be root-owned, with group and world writes disabled. Removing
a pin disconnects its live connection and prevents reconnect without restarting
the daemon. An unreadable or malformed allowlist fails closed.

## Managed Ubuntu guests

On the shared hub, use **New session → Runs on**, choose the Ubuntu VM, select an agent or Shell, then pick a project. Each session stays on the selected machine. The hub checks account, machine and project permissions. The guest provides its own project paths and installed tools. Signing into an agent is a separate action on that guest.

During enrollment, give each end only the other machine's public identity. Run `tether fleet identity collaborator` on the guest. On the hub, run `tether fleet identity collaborator --manage GUEST --until-revoked` with the guest’s exact hostname. For temporary access, use `--expires-at UNIX_MS` instead of `--until-revoked`. Enroll the guest on the hub as above. Verify who owns the hardware before choosing where to request the separate management grant.

* **VM on the hub owner's hardware.** Verify the VM in the owner's inventory. Use `tether fleet enroll MANAGER_FILE --stage-manager` on the guest. On the owner hub, run `tether fleet enroll MANAGER_FILE --hosted-guest GUEST`. The owner answers in their main Needs You. Through the existing administration connection, stage a root-owned copy of the guest's current allowlist. Run `tether fleet approve MANAGER_FILE ASK_ID STAGED_LIST --hosted-guest GUEST` as root on the hub using its owner socket. Check the VM identity and that the original list is unchanged before installing the resulting public list atomically on that VM. Keep its consumed approval IDs. Never forward the owner socket to the VM.
* **VM on a collaborator's hardware.** Use `tether fleet enroll MANAGER_FILE --prepare-manager` on the configured guest. The device owner reviews and can decline the grant there. Root applies an approved grant locally with `tether fleet approve`.

Both guest commands stage a receive-only route on a configured loopback listener and preserve sync peers. A fresh guest must load the route at Tether startup. Staging alone grants no control.

The hub dials the guest through its local TCP forwarder. Register the guest in the hub’s Tether host list with `peerHub: true`, its actual guest socket path and no power or forwarding commands. In both Fleet settings use `wan: true`, `peerHub: true`, `personal: false`, empty `databases` and `tools`, and omit `syncUsers`. Set `dial: true` on the hub and `dial: false` on the guest. The guest needs no reverse Tether host entry. Use a distinct identity for web replication. The shared launcher does not open a second site or forward browser credentials.

The hub receives command and terminal access as the VM user. This includes the user's files and signed-in tools across projects. It grants no reverse shell into the hub. Removing the manager pin or reaching expiry disconnects the link. Commands already started can continue. Repeat web pairing cannot silently replace a manager grant. Each serving hub requires its own approval.

Verify the machine with `st aico remote list`, `st aico remote status HOST` and `st aico remote exec HOST -- hostname -s`. Start a terminal with `st aico remote shell HOST --project PROJECT`. Ctrl+] detaches. Reattach using `--attach SESSION`. Use the same host name with `st aico remote agent` to place an agent. `st aico remote reboot HOST` checks for an idle, eligible VM and verifies that the boot ID changed. A stopped VM or sleeping Mac needs local power control.

## Configuration

`AICO_FLEET_CONFIG`, otherwise `~/.config/aico/fleet.json`, contains deployment
data. A missing file leaves a standalone machine. Required fields:

- `machine`: this machine's lower-cased short hostname.
- `stateDir`: its Aico state directory; `allowlist`: the public root-owned file.
- `listen`: `{ "address": "LAN-IP", "port": PORT }`.
- `peers`: `[{ "name": "peer-short-hostname", "endpoint": { "address": "LAN-IP", "port": PORT } }]`.
- `syncSocket`, optional `jobsSocket`, and `peerRoot`: local service paths;
  `peerRoot` is `$XDG_RUNTIME_DIR/aico/fleet`.
- `retryMinMs`, `retryMaxMs`, `deadMs`, `statusMs`, and `statusUrl`.

Listeners must name an existing local private IPv4 or loopback address. Public
addresses, wildcard binds, DNS names and IPv6 are refused. Peer addresses are
also literal private IPv4/loopback addresses. Declare live listeners with
host-steward (`aico declare`) before starting them. Managed WAN guests expose only a pinned Fleet transport
through their outbound tunnel to a loopback listener. The browser stays on the shared hub.

The `hosts.json` catalog still owns presentation, wake and placement metadata.
Only names present in the fleet configuration are federated. Use the actual
short hostname, not the old SSH alias. Old per-host link units are compatibility
units that start the daemon; they no longer start SSH. Unenrolled machines stay
unavailable until enrolled; the 14-host enrollment and signed updates are M11b.
Production automatic unsigned peer updates are disabled.

Reconnect uses jittered exponential backoff. Transport liveness uses socket
silence, without a ping/probe deadline. Status writes use the existing loopback
M1 endpoint. Each peer gets a machine link row with last/next seen; disconnected
rows become late, and the M1 machine rule marks that machine's rows unknown.

## Job leases

Each job may set `lease_host` (default: home) and `workers` (default: home only).
The configured holder alone stores the lease in its jobs.db. Portable jobs can
use the always-on container as holder while preferring the workstation for
execution. Jobs needing local hardware or files keep their home-only worker
list. All workers must have the same job definition.

Claim, renew, complete, read and run-now reach the configured holder through
`jobs.sock` over the fleet connection. The holder supplies its own clock, TTL,
schedule and eligible workers. A backup waits one lease period past the due
time. Claim increments the durable fence and changes the lease id; an old
holder's renew/result is refused after takeover. Work is not killed for taking
long. Jobs must remain idempotent: fencing rejects the stale result, not the
external side effect the old worker may already have made.

There is no lease fallback during a partition. If the sole authority is down,
workers cannot claim. To survive the home execution machine going off, put the
lease authority on another agreed machine. There is no leader election or
consensus. A runner restart preserves fences in the holder's jobs.db.

## Verification

`st check --quick --changed-only` exercises frame fixtures, real local TLS
connections, control/sync traffic in both directions, unknown/revoked keys,
reconnect, enrollment answer binding, and fenced takeover through two TLS
peers. The cross-machine drill is separate: stop the home runner mid-job,
observe the second machine complete under the next fence, then submit the old
result and observe refusal. Local TLS tests do not establish that live drill.

### Which computer a machine runs on

Features that copy data to a peer for safety (the repo copies, `aico wip`) skip a full peer that runs on this machine's own computer. A container shares this machine's kernel, which the feature reads over the link, so it needs no setting. For anything else (a VM beside this one), give this machine and that peer the same optional `hardware` label in `fleet.json` (`"hardware": "davion-gem"` at the top and in the peer's entry).

### Powered-off peers

On a full machine that holds a scoped Proxmox login, set `"proxmox": true` in
`fleet.json`. Fleet reads `/cluster/resources` from the Proxmox HTTP API
(`packages/fleet/src/proxmox.ts`: the token from Aico Logins, HTTPS pinned to
`~/.config/aico/pve-root-ca.pem`) while peers are disconnected, at most once per
`powerCacheMs` (default 60000) with a request timeout of `powerTimeoutMs` (default
10000). The same client serves the Projects and Machines pages (guest list, power,
autostart) and Tether placement (node, storage and VM readings). No root ssh or `pvesh`
is involved. Tokens live in Aico Logins: `proxmox-vm` for the workstation,
`proxmox-ct190` (user `aico@pve`, token `ct190`, granted to machine `aico`) for CT 190;
Proxmox ACLs limit it to audit at `/` and power plus autostart on the pools `summitflow`,
`summitflow-ops` and `summitflow-power`. Guest
names must match fleet machine names. An approved peer whose guest is reported
`stopped` is `off` and does not count as a late connection. A running guest with no link
still warns; a failed, missing or ambiguous power reading also keeps the warning.
A connected link takes precedence over a racing power reading. Worker machines
need no Proxmox setting.
