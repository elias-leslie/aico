# Collab Aico — Collaborator Setup (UI Invite + Isolated VM)

## Quickest Way (Recommended): Use the Invite Link
1. Open the **invite link** shared by the hub owner (`https://aico.summitflow.dev/invite?id=...`) and sign in with Gmail — browser access to `/changes`, previews, and sessions is active immediately.
2. In **Connect your own machine**, pick your OS (**macOS**, **Linux**, or **Windows**), VM preference, device name, and domain option, then click **Generate setup instructions**.
3. Click **Download join bundle** and either paste the **Copy prompt for your agent** into your coding agent (Claude Code, Codex, Gemini, Antigravity, Cursor) or run:
   ```bash
   ./scripts/collab-join.sh --bundle ~/Downloads/aico-join-<device>.json
   ```
4. Paste the printed `aico-peer:...` pairing string back into the invite page so the hub owner can click **Approve & pair**.

## On-Demand Mac VM Control (Zero Idle RAM / Battery Burn)
- `collab-join.sh` automatically installs the lightweight `aico-lima-host` LaunchAgent (~15 MB idle RAM, 0% CPU) while leaving the Linux VM itself **on-demand** (not forced to boot on login).
- Bookmark **`http://127.0.0.1:7489`** (or use Chrome/Safari **Add to Dock**) for 1-click **Start VM**, **Stop VM (free RAM)**, **Restart**, **Take Snapshot**, and **Open Aico** — even when the VM is powered off.
- **Optional macOS menubar indicator:** install [SwiftBar](https://github.com/swiftbar/SwiftBar) (`brew install --cask swiftbar`) and symlink `~/.local/share/aico-lima-host/aico-vm.5s.sh` into your SwiftBar plugins folder for a `🟢 Aico VM` / `⚪ Aico Off` menubar toggle.

---

## Manual Reference (macOS Isolated Lima VM)

This sets up an isolated Ubuntu Linux VM on macOS (Apple Silicon) running your own independent Aico Hub + Tether + dev environment (`collab-<you>-<device>`, e.g. `collab-nate-mbp`).

**What stays isolated:**
- The VM has **zero access** to your macOS files (`mounts: []`) or personal SSH agent (`forwardAgent: false`).
- `aico-lima-host` only manages Lima VMs prefixed `collab-*` — no arbitrary macOS shell access.
- Your hub runs locally at `http://localhost:3002` (even completely offline) and over Cloudflare at `https://collab-<you>-<device>.summitflow.dev` when online.

---

## 1. Install Lima & cloudflared on macOS

```bash
brew install lima cloudflared node
```

## 2. Create Your Isolated Collab VM

Pick an owner-qualified name like `collab-nate-mbp`:

```bash
limactl start --name=collab-nate-mbp ./docs/collab/lima-collab.yaml
```

Set the VM hostname to match its fleet peer name:

```bash
limactl shell collab-nate-mbp -- sudo hostnamectl set-hostname collab-nate-mbp
```

Verify isolation & systemd inside the VM:

```bash
limactl shell collab-nate-mbp -- bash -c 'systemctl --user status --no-pager | head -n 5; ls /Users 2>&1 || true'
```

## 3. Optional: Enable Proxmox-Style Mac VM Manageability (`aico-lima-host`)

1. Copy `native/lima-host/{lima-host.mjs,server.mjs}` to `~/.local/share/aico-lima-host/`.
2. Generate a random Bearer token (mode `0600`):
   ```bash
   mkdir -p ~/.config/aico-lima-host && chmod 700 ~/.config/aico-lima-host
   openssl rand -hex 32 > ~/.config/aico-lima-host/token && chmod 600 ~/.config/aico-lima-host/token
   ```
3. Copy `native/lima-host/com.aico.lima-host.plist.example` to `~/Library/LaunchAgents/com.aico.lima-host.plist`, replace `REPLACE_USER` with your macOS username, and load it:
   ```bash
   launchctl load -w ~/Library/LaunchAgents/com.aico.lima-host.plist
   ```
4. Verify locally:
   ```bash
   curl -H "Authorization: Bearer $(cat ~/.config/aico-lima-host/token)" http://127.0.0.1:7489/guests
   ```

## 4. Enroll into WAN Fleet & Cloudflare Tunnel

1. Inside the VM, run `tether fleet identity` and share the printed public JSON + enrollment code with the other hub owner to pin your Ed25519 key in `/etc/aico/fleet-peers.json`.
2. Start the per-host Cloudflare Tunnel token inside the VM (exposing `collab-<you>-<device>.summitflow.dev`, your fleet TCP proxy, and your project preview routes).
3. Save your personal AI subscriptions (Claude, Codex, Antigravity, Gemini) **inside your VM only** — they stay local to your machine.
