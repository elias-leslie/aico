#!/usr/bin/env bash
# This uses the existing VM, its Tether owner approval and the signed-in tab.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ $(uname -s) == Darwin && $EUID != 0 ]] || { echo "Use the Mac account that runs this Lima guest." >&2; exit 1; }
export PATH="/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
shasum -a 256 -c SHA256SUMS >/dev/null
vm=$(node setup-assist-fleet.mjs guest)
guest=(limactl shell --workdir / "$vm" -- bash -ec)
phase() {
  "${guest[@]}" 'cd "$HOME/workspaces/handoffs/aico-fleet"; exec bash setup-assist-fleet-guest.sh "$@"' bash "$1" "$vm"
}
case ${1:-} in
  prepare)
    COPYFILE_DISABLE=1 tar -cf - fleet.json manager.json setup-assist-fleet-guest.sh setup-assist-fleet.mjs setup-assist-route.mjs |
      "${guest[@]}" '
        set -eu
        umask 077
        d="$HOME/workspaces/handoffs/aico-fleet"
        mkdir -p "$d"
        [[ ! -L $d && -O $d && $(stat -c %a "$d") == 700 ]]
        cd "$d"
        tar -xf - --no-same-owner --no-same-permissions
        export PATH="$HOME/.local/bin:$PATH"
        test "$(node setup-assist-fleet.mjs guest)" = "$(hostname -s)"
      '
    phase prepare
    echo 'Hunt can review the management request in local Aico under Needs you. Keep this window open and click Connect on the signed-in Setup Assist page.'
    exec node setup-assist.mjs start --hub "$(cat hub-url)" --project "$(node -p 'require("./fleet.json").project')"
    ;;
  finish)
    phase approve
    if ! "${guest[@]}" 'sudo -n test -s /etc/cloudflared/aico-fleet-token'; then
      node setup-assist-fleet.mjs forward
    fi
    phase activate
    echo 'Ask the hub owner to confirm the VM is connected. The Setup Assist helper can now be stopped.'
    ;;
  *) echo 'Use prepare or finish.' >&2; exit 1 ;;
esac
