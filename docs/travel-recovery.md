# Recover Aico from a laptop or a temporary VPS

Use this when you are away and the primary machine becomes unreachable. Keep a downloaded copy with the current project recovery notes on an encrypted device. A link on the failed server will be unavailable.

## First five minutes

1. Try the normal Aico address from a second network. Check the actual machine in **New session**, then open a fresh shell and check `hostname`, `pwd`, `git status -sb` and `git log -1 --oneline`. A login page or an old transcript alone proves little. A live process stays on the machine running it.
2. If the standby answers, check the project files separately. The [working copy on a peer](recovery.md#get-a-repos-latest-work-back-from-the-other-full-machine) can recover unpublished code. It skips ignored databases, secrets and private inputs. If just one office system failed, preserve the local backup disks. A surviving collaborator can continue work in their own checkout with their own access.
3. If the whole office is down, try the encrypted local checkout, GitHub and the existing hosted sites. Work on a recovery branch. Leave the website, DNS, email and authentication alone. A hosting outage, an office outage and a stolen machine call for different responses. In a suspected compromise, isolate the affected access and choose a known-clean recovery point.
4. Record the last healthy time in UTC, the active branch and revision, pending work, last known database and records versions, and who is coordinating. Treat an unreachable machine as a possible active writer. Until you can rule that out, keep the rescue copy isolated from schedules, publishing, records writes and approvals.

## What must be available outside the office

- An encrypted laptop or trusted Linux recovery environment. Keep this guide, [recovery.md](recovery.md), a trusted Aico checkout including `packages/ops` and `packages/fleet/data`, and the project-specific runbook there. Preserve the commit IDs of tested checkouts. Keep an independent copy of work that has not reached GitHub.
- Independent sign-in to the source host, password manager, backup storage, DNS provider and any emergency host. Verify recovery factors away from the primary desktop. A key inside the backup it opens is unusable. Store the restic password and Drive access separately from the runbook. Keep credentials out of Git, chat, screenshots and command arguments.
- A dated recovery record for each project. Include the source revision, database snapshot and journals, private input versions, uploads, current restrictions, expected checks and maximum tolerable data loss. Identify who may decrypt or act as coordinator. A collaborator login alone does not confer those rights.

## Recover the data on a trusted device

Use a clean, private Linux environment with Python 3.12+, restic, rclone, Git, SQLite, rsync and enough encrypted space. Run from the Aico checkout. The default recovery configuration uses an existing `/srv/scratch`. On a fresh recovery machine create it privately for the recovery user. On a shared host use a fresh private child directory. The destination of each restore must be new.

Keep the offline recovery files in a private directory owned by the current user, each a regular file with mode 0600. Use the saved repository and filenames from the backup configuration. The example uses the workstation Drive layout. Run these Bash commands on the trusted recovery device, never on a rented host with the owner's backup credentials.

```bash
umask 077
private="$HOME/.recovery"
store=(--repository rclone:summitflow-drive:SummitFlow-Restic
       --password-file "$private/restic-drive.password"
       --rclone-config "$private/summitflow-drive.conf")
tool=(python3 packages/ops/scripts/recovery.py recover)
"${tool[@]}" snapshots "${store[@]}" --source workspaces
"${tool[@]}" snapshots "${store[@]}" --source aico-davion-sidarli
```

Check `diagnosis.ok` in **each** result. Select full snapshot IDs by capture time, allowing for an older filesystem snapshot inside a newer upload. Use the matching data generation for the code. Avoid blindly combining the latest files from different days. The tool checks repository metadata and verifies the bytes restored. Allow time for the repository check.

```bash
read -r -p 'Workspace snapshot ID (64 hex digits) ' WORK_ID
read -r -p 'Aico database snapshot ID (64 hex digits) ' STATE_ID
read -r -p 'Exact absolute project folder in the snapshot ' PROJECT_PATH
stage=$(mktemp -d /srv/scratch/travel-XXXXXXXX)
"${tool[@]}" restore "${store[@]}" --snapshot "$WORK_ID" \
  --path "${PROJECT_PATH:?}" --to "${stage:?}/project"
"${tool[@]}" restore "${store[@]}" --snapshot "$STATE_ID" \
  --path /home/kasadis/.local/state/aico-snapshot --to "${stage:?}/state"
```

Look under `$stage/project$PROJECT_PATH` and `$stage/state/home/kasadis/.local/state/aico-snapshot`. These restores preserve absolute paths below the destination. Require a successful exit, `ok: true` and the expected files. If an item is missing, check the capture date, source tag, alternate permitted snapshots and project-specific backups. Keep failed attempts separate. Never repair or prune the original repository.

Copy each recovered SQLite database with its matching WAL and other sidecars into a separate private test directory. Close writers before validation. For every expected database, use its actual filename.

```bash
read -r -p 'Path to a recovered database copy ' DB
test -s "$DB" && sqlite3 -readonly "$DB" 'PRAGMA integrity_check; PRAGMA foreign_key_check;'
```

Require one `ok` and zero foreign-key errors. Check schema, row counts, freshness, attachments, last accepted changes and withdrawals against the recovery record. Run the project's offline comparison. A passing integrity check cannot detect an old or incomplete business state. Leave the originals untouched. Put verified work on durable encrypted storage before relying on it. Scratch may be discarded.

**Missing authoritative data?** Continue code review and independent research. Hold any operation that depends on missing state. Creating a new empty ledger, reusing a stale acceptance or importing a preview as the master can silently undo later decisions.

## Start a private rescue workspace only if needed

Use the laptop first if suitable. For a VPS, confirm price and authorization at the time of the incident. A starting size for a single Aico host is 4 x86-64 vCPUs, 16 GiB RAM and 100 GiB disk, adjusted for the actual working set. Check quotas, transfer, IP, retained disks, snapshots, minimum term and how to cancel. Set a stop date and a cleanup reminder. Keep the authoritative private data on an approved recovery device.

Use a fresh single-user Ubuntu 24.04 LTS host with a named non-root account and key-based SSH restricted to your device or a provider's protected console. Verify the SSH host fingerprint through the provider. No other user should be able to reach loopback. Do not expose port 3002, a preview port, databases or terminal sockets. Use a different host identity from either office machine.

On that **new, unmanaged Linux host only**, install Git, curl, CA certificates, build-essential, tmux, Python 3, rsync and Node 24 with npm. Make Node available in the systemd unit PATH. Use a real login with a user manager, systemd 254+, cgroup v2 and user lingering. Follow [INSTALL.md](INSTALL.md) for additional requirements. For a managed machine use its normal deployment path.

Use a clean checkout of a trusted published revision. If GitHub is unavailable, use the offline option below. Never send a working home folder, private project data, backup keys, fleet identity or provider profiles to the VPS.

```bash
mkdir -p "$HOME/recovery-projects"
cd "$HOME/recovery-projects"
git clone --single-branch --branch main https://github.com/elias-leslie/aico.git
cd aico
git log -1 --oneline
node --version
npm --version
systemctl --user is-system-running
scripts/install.sh --dry-run
```

**Offline option.** If the laptop has a verified Aico checkout and the entire history of its local `main` branch is approved for the rescue host, transfer just that branch instead of cloning from GitHub. From the laptop's Aico checkout, check the revision and use a fresh private directory. This excludes uncommitted and ignored files. Stop if the remote directory already exists.

```bash
read -r -p 'Verified rescue SSH destination (user@host) ' RESCUE
git log -1 --oneline refs/heads/main
out=$(mktemp -d)
git bundle create "${out:?}/aico.bundle" refs/heads/main
git bundle verify "$out/aico.bundle"
ssh -o ForwardAgent=no "${RESCUE:?}" 'mkdir -m 700 "$HOME/aico-incoming"' &&
  scp -o ForwardAgent=no "$out/aico.bundle" "$RESCUE:aico-incoming/"
```

On the rescue machine use `git clone --single-branch --branch main "$HOME/aico-incoming/aico.bundle" "$HOME/recovery-projects/aico"` in place of the network clone. Compare the complete `git rev-parse HEAD` there with `git rev-parse refs/heads/main` on the laptop. Continue with the same prerequisite checks and dry run.

Check the revision against the known good one. If the source host lags, use the matching tested checkout or keep the new workspace empty. Inspect the dry run. The installer's `--start` also enables the jobs service. For an isolated rescue start only the terminal and web services.

```bash
scripts/install.sh
export PATH="$HOME/.local/bin:$PATH"
systemctl --user enable --now tether@default.service aico-web.service
systemctl --user is-active tether@default.service aico-web.service
systemctl --user show aico-jobs.service --property=ActiveState
curl --fail --silent --show-error http://127.0.0.1:3002/health
```

Expect two active services, `ActiveState=inactive` for jobs and healthy web and Tether. Stop and investigate if jobs are active. Check `ss -ltn` for a loopback-only web listener. On the laptop, with local port 3002 free, use [OpenSSH local forwarding](https://man.openbsd.org/ssh#L).

```bash
read -r -p 'Verified rescue SSH destination (user@host) ' RESCUE
ssh -NT -o ExitOnForwardFailure=yes -o ForwardAgent=no \
  -L 127.0.0.1:3002:127.0.0.1:3002 "${RESCUE:?}"
```

Keep that connection open. Visit `http://127.0.0.1:3002` on the laptop. On a laptop running Aico directly, skip forwarding. If the local port is occupied, do not stop a working service or weaken Aico's Host and Origin checks.

For a project approved for this machine, obtain only its clean source with project-scoped access. On the rescue machine register the checkout. Run each command only after confirming the previous one succeeded.

```bash
read -r -p 'Existing project ID ' PROJECT
read -r -p 'Absolute path to the clean checkout ' ROOT
git -C "${ROOT:?}" status -sb
git -C "$ROOT" log -1 --oneline
"$HOME/.local/bin/aico" projects register "${PROJECT:?}" --root "$ROOT"
"$HOME/.local/bin/aico" projects show "$PROJECT"
```

Open a new shell in Aico, verify the checkout and reconnect after closing the browser. Install only the requested agent tools. Each person signs into their own provider account manually. An empty installation has no previous Team history, trusted device, phone approval, collaborator rights or guaranteed agent-browser support. Use it for isolated work until separately restored and tested.

## If shared access must return

Keep the private tunnel above for one user. A fresh Aico without a user directory assumes a single owner. **Never route collaborators to that configuration.** For an authorized shared recovery, restore and validate the owner and collaborator mappings, project limits and signer history first. Check the actual user directory at `~/.config/aico/users.json` or `AICO_USERS_CONFIG`. A clean host requires its own approved enrollment. Use [remote access](remote-access.md) for host and origin rules.

Keep the normal hostname behind Access. Record its old routing. Use a dedicated outbound tunnel for a controlled cutover. [Cloudflare replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/) can receive traffic while both connectors are running. Do not join an independent database to the existing tunnel. Fence the old writer and automatic standby first. If that cannot be confirmed, stay private. A browser route and a phone route have different policy and authentication requirements.

Before directing real work there, verify signed-out denial, owner and collaborator separation, a disposable terminal and reconnect, a permitted Join followed by revocation, signed record replay and attachments, and a separate approval test. Use disposable data. Check that only one host can run each scheduled job. A rescue server cannot automatically wake a remote laptop, inherit personal browser logins or continue a lost running agent.

## Return and close

1. Freeze rescue writes. Preserve a verified encrypted copy, recovery branch, unsent records, decisions and uploads. Record the final revisions. Keep the original office copies intact.
2. Compare both sides before merging. Reconcile later edits, holds, opt-outs and conflicts. Prove the intended office host passes the same access, data and shell checks. Hand scheduling and the protected address back exactly once. Observe the first successful backup.
3. After verifying the return, remove temporary access and connectors. With authority to dispose of the temporary resources, release the instance, disks, snapshots and reserved IPs. Confirm cancellation and the final bill. Preserve the recovery record and review the data-loss window.
