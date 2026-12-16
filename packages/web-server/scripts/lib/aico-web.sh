#!/usr/bin/env bash
# Run a command of the Aico web server CLI bundle (packages/web-server/dist/aico-web-cli.mjs):
# tsession, tclaude, tcodex, tnotes, status, memory, prompt, models, context, usage. The bundle is
# rebuilt first when it is missing or older than its sources, so a fresh checkout works
# without a deploy.
# Node resolution order: $AICO_NODE, /usr/local/bin/node, /usr/bin/node, PATH.

set -euo pipefail

AICO_WEB_LIB_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
AICO_REPO_ROOT="$(cd "$AICO_WEB_LIB_DIR/../../../.." && pwd)"
AICO_WEB_SERVER="$AICO_REPO_ROOT/packages/web-server"
# The lightweight CLI commands run from their own small bundle (no server, no agent harness to load);
# caretaker runs from its separate bundle so @earendil-works/pi-coding-agent stays off hot CLI paths.
AICO_WEB_BUNDLE="$AICO_WEB_SERVER/dist/aico-web-cli.mjs"
AICO_CARETAKER_BUNDLE="$AICO_WEB_SERVER/dist/aico-caretaker.mjs"

aico_web_node() {
  local candidate
  for candidate in "${AICO_NODE:-}" /usr/local/bin/node /usr/bin/node "$(command -v node 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  echo "aico-web: Node.js >= 22.13 not found; set AICO_NODE" >&2
  return 127
}

aico_web_stale() {
  [ ! -r "$AICO_WEB_BUNDLE" ] && return 0
  [ ! -r "$AICO_CARETAKER_BUNDLE" ] && return 0
  [ -n "$(find "$AICO_WEB_SERVER/src" "$AICO_WEB_SERVER/data" \
    "$AICO_REPO_ROOT/packages/tether-client/src" "$AICO_REPO_ROOT/packages/notes/src" \
    "$AICO_REPO_ROOT/packages/shared/src" "$AICO_REPO_ROOT/packages/ui-kit/src" \
    "$AICO_REPO_ROOT/packages/store/src" "$AICO_REPO_ROOT/packages/status/src" "$AICO_REPO_ROOT/packages/notify/src" \
    "$AICO_REPO_ROOT/packages/context/src" "$AICO_REPO_ROOT/packages/context/data" \
    "$AICO_REPO_ROOT/packages/fleet/src" "$AICO_REPO_ROOT/packages/fleet/data" \
    "$AICO_REPO_ROOT/packages/usage/src" "$AICO_REPO_ROOT/packages/usage/data" \
    "$AICO_REPO_ROOT/packages/tasks/src" \
    "$AICO_REPO_ROOT/packages/agent/src" "$AICO_REPO_ROOT/packages/agent/data" \
    "$AICO_REPO_ROOT/packages/video/src" "$AICO_REPO_ROOT/packages/video/data" \
    "$AICO_REPO_ROOT/packages/ops/src" "$AICO_REPO_ROOT/packages/ops/data" \
    \( -name '*.ts' -o -name '*.json' \) \
    \( -newer "$AICO_WEB_BUNDLE" -o -newer "$AICO_CARETAKER_BUNDLE" \) -print -quit 2>/dev/null)" ]
}

aico_web_build() {
  local node="$1"
  mkdir -p "$AICO_WEB_SERVER/dist"
  (
    flock 9
    aico_web_stale || exit 0
    PATH="$(dirname "$node"):$PATH" npm --prefix "$AICO_WEB_SERVER" run --silent build >&2
  ) 9>"$AICO_WEB_SERVER/dist/.build.lock"
}

exec_aico_web_bundle() {
  local bundle="$1" node
  shift
  node="$(aico_web_node)"
  if aico_web_stale; then
    aico_web_build "$node" || {
      echo "aico-web: could not build $bundle (run npm ci in $AICO_REPO_ROOT)" >&2
      exit 127
    }
  fi
  # node:sqlite still announces itself as experimental on every run.
  exec "$node" --disable-warning=ExperimentalWarning "$bundle" "$@"
}

exec_aico_web() {
  exec_aico_web_bundle "$AICO_WEB_BUNDLE" "$@"
}

exec_aico_caretaker() {
  exec_aico_web_bundle "$AICO_CARETAKER_BUNDLE" "$@"
}
