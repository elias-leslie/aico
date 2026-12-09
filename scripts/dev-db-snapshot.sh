#!/usr/bin/env bash
# WAL-safe SQLite snapshot/restore helper for gitignored dev databases
# (e.g. seeyousunday.db) so manual audit edits are never lost.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  dev-db-snapshot.sh backup  <db-path> [snapshot-dir] [keep-count]
  dev-db-snapshot.sh list    <db-path> [snapshot-dir]
  dev-db-snapshot.sh restore <db-path> <snapshot-file>
EOF
  exit 2
}

[ $# -ge 2 ] || usage
cmd="$1"
db="$2"

default_dir() {
  printf '%s/.snapshots' "$(dirname "$1")"
}

case "$cmd" in
  backup)
    [ -f "$db" ] || { echo "Database not found: $db" >&2; exit 1; }
    snap_dir="${3:-$(default_dir "$db")}"
    keep="${4:-15}"
    mkdir -p "$snap_dir"
    base="$(basename "$db" .db)"
    stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    out="${snap_dir}/${base}-${stamp}.db"
    tmp="${out}.tmp.$$"
    if command -v sqlite3 >/dev/null 2>&1; then
      sqlite3 "$db" ".timeout 10000" ".backup '$tmp'"
    else
      python3 - "$db" "$tmp" <<'PY'
import sqlite3, sys
src = sqlite3.connect(sys.argv[1], timeout=10)
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
dst.close()
src.close()
PY
    fi
    chmod 600 "$tmp"
    mv "$tmp" "$out"
    # Prune oldest snapshots beyond keep count.
    mapfile -t existing < <(ls -1t "${snap_dir}/${base}-"*.db 2>/dev/null || true)
    if [ "${#existing[@]}" -gt "$keep" ]; then
      for old in "${existing[@]:$keep}"; do
        rm -f "$old"
      done
    fi
    echo "$out"
    ;;
  list)
    snap_dir="${3:-$(default_dir "$db")}"
    base="$(basename "$db" .db)"
    ls -1t "${snap_dir}/${base}-"*.db 2>/dev/null || true
    ;;
  restore)
    [ $# -ge 3 ] || usage
    snap="$3"
    [ -f "$snap" ] || { echo "Snapshot not found: $snap" >&2; exit 1; }
    mkdir -p "$(dirname "$db")"
    tmp="${db}.restore.$$"
    cp "$snap" "$tmp"
    chmod 600 "$tmp"
    rm -f "${db}-wal" "${db}-shm"
    mv "$tmp" "$db"
    echo "Restored $db from $snap"
    ;;
  *)
    usage
    ;;
esac
