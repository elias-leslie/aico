#!/bin/bash
# Install only the menu app. The guest can stay powered off throughout.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

usage='Usage: bash install-menu.sh --guest collab-NAME [--web-url http://127.0.0.1:3002] [--preview-url http://127.0.0.1:3040] [--check]
       bash install-menu.sh --guest collab-NAME --refresh [--check]'
die() { printf '%s\n' "$*" >&2; exit 1; }
origin() {
  [[ $1 =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})/?$ ]] && (( BASH_REMATCH[1] <= 65535 ))
}
guest=
web=http://127.0.0.1:3002
preview=http://127.0.0.1:3040
check=no
refresh=no
custom_urls=no
while (( $# )); do
  case $1 in
    --guest) [[ $# -ge 2 && -z $guest ]] || die "$usage"; guest=$2; shift 2 ;;
    --web-url) [[ $# -ge 2 ]] || die "$usage"; web=$2; custom_urls=yes; shift 2 ;;
    --preview-url) [[ $# -ge 2 ]] || die "$usage"; preview=$2; custom_urls=yes; shift 2 ;;
    --refresh) refresh=yes; shift ;;
    --check) check=yes; shift ;;
    --help|-h) printf '%s\n' "$usage"; exit 0 ;;
    *) die "$usage" ;;
  esac
done
[[ $guest =~ ^collab-[a-z0-9][a-z0-9-]{0,27}$ ]] || die "$usage"
[[ $refresh != yes || $custom_urls != yes ]] || die 'Refresh keeps the installed local URLs. Remove --web-url and --preview-url.'
[[ $(uname -s) == Darwin && $EUID != 0 ]] || die 'Run this as your regular user on the Mac.'

label=dev.summitflow.aico.vm-menu
domain=gui/$EUID
app="$HOME/Applications/Aico VM.app"
exe="$app/Contents/MacOS/AicoMenu"
info="$app/Contents/Info.plist"
agent="$HOME/Library/LaunchAgents/$label.plist"
read_key() { /usr/bin/plutil -extract "$2" raw -o - "$1"; }
loaded() { launchctl print "$domain/$label" >/dev/null 2>&1; }

for dir in "$HOME/Applications" "$HOME/Library" "$HOME/Library/LaunchAgents"; do
  [[ ! -L $dir && ( ! -e $dir || ( -d $dir && -O $dir ) ) ]] ||
    die "Expected a regular folder owned by you at $dir."
done
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && -O $app && ! -L $app/Contents && -f $info && ! -L $info &&
     $(read_key "$info" CFBundleIdentifier) == "$label" &&
     $(read_key "$info" CFBundleExecutable) == AicoMenu ]] ||
    die 'Another item already uses the Aico VM.app name. It was left alone.'
fi
if [[ -e $agent || -L $agent ]]; then
  [[ -f $agent && ! -L $agent && -O $agent &&
     $(read_key "$agent" Label) == "$label" &&
     $(read_key "$agent" ProgramArguments.0) == "$exe" ]] ||
    die 'Another login item already uses the Aico VM label. It was left alone.'
elif loaded; then
  die 'Another loaded login item already uses the Aico VM label.'
fi

if [[ $refresh == yes ]]; then
  [[ -x $exe && $(read_key "$info" AicoGuestName) == "$guest" ]] ||
    die "No Aico VM menu is installed for $guest. Use the install command with the guest’s local ports."
  /usr/bin/codesign --verify --strict "$app"
  lima=$(read_key "$info" AicoLimaPath)
  web=$(read_key "$info" AicoWebURL)
  preview=$(read_key "$info" AicoPreviewURL)
  # Version 1 always used the default Lima directory in its login item.
  lima_home=$(read_key "$info" AicoLimaHome 2>/dev/null) || lima_home="$HOME/.lima"
else
  lima=$(type -P limactl) || die 'Lima is missing on this Mac.'
  lima_home="${LIMA_HOME:-$HOME/.lima}"
fi
if ! origin "$web" || ! origin "$preview"; then
  die 'Use local HTTP addresses on 127.0.0.1 with valid ports.'
fi
[[ $lima == /*/limactl && -x $lima ]] || die 'Lima needs an absolute executable path.'
lima_home=$(CDPATH= cd -- "$lima_home" && pwd -P) || die 'Could not find the Lima instance directory.'
export LIMA_HOME="$lima_home"
guests=$("$lima" list -q) || die 'Could not list Lima guests.'
grep -Fxq -- "$guest" <<< "$guests" || die "Lima has no existing guest named $guest."

if [[ $check == yes ]]; then
  [[ -x $exe && -f $agent && $(read_key "$agent" RunAtLoad) == true &&
     $(read_key "$info" LSUIElement) == true &&
     $(read_key "$info" AicoGuestName) == "$guest" &&
     $(read_key "$info" AicoWebURL) == "${web%/}" &&
     $(read_key "$info" AicoPreviewURL) == "${preview%/}" &&
     $(read_key "$info" AicoLimaHome) == "$lima_home" &&
     $(read_key "$info" AicoLimaPath) == "$lima" ]] ||
    die 'The Aico VM app or login item is missing or has different settings.'
  /usr/bin/codesign --verify --strict "$app"
  loaded || die 'The Aico VM login item is not registered in this login session.'
  status=$("$exe" --status) || die 'The menu could not read the guest state.'
  printf 'Aico VM verified. %s is %s. The menu starts at login.\n' "$guest" "$status"
  exit 0
fi

source_dir=$(cd "$(dirname "$0")" && pwd -P)
[[ -f $source_dir/AicoMenu.swift ]] || die 'Keep AicoMenu.swift beside this installer.'
mkdir -p "$HOME/Applications" "$HOME/Library/LaunchAgents"
work=$(mktemp -d "$HOME/Applications/.aico-menu.XXXXXXXX")
next="$work/Aico VM.app"
plist="$next/Contents/Info.plist"
job="$work/$label.plist"
restore=no
was_loaded=no
finish() {
  if [[ $restore == yes ]]; then
    if [[ ! -e $job ]]; then mv "$agent" "$job"; fi
    if [[ ! -e $next ]]; then mv "$app" "$next"; fi
    if [[ -e $work/old.app ]]; then mv "$work/old.app" "$app"; fi
    if [[ -e $work/old.plist ]]; then mv "$work/old.plist" "$agent"; fi
    if [[ $was_loaded == yes ]]; then launchctl bootstrap "$domain" "$agent"; fi
  fi
  rm -rf -- "$work"
}
trap finish EXIT
mkdir -p "$next/Contents/MacOS"
MACOSX_DEPLOYMENT_TARGET=13.0 /usr/bin/xcrun swiftc -parse-as-library -O -framework AppKit "$source_dir/AicoMenu.swift" -o "$next/Contents/MacOS/AicoMenu"
/usr/bin/plutil -create xml1 "$plist"
field() { /usr/bin/plutil -insert "$1" -string "$2" "$plist"; }
field CFBundleIdentifier "$label"
field CFBundleName 'Aico VM'
field CFBundleExecutable AicoMenu
field CFBundlePackageType APPL
field CFBundleVersion 2
field CFBundleShortVersionString 1.1
field LSMinimumSystemVersion 13.0
field AicoGuestName "$guest"
field AicoWebURL "${web%/}"
field AicoPreviewURL "${preview%/}"
field AicoLimaPath "$lima"
field AicoLimaHome "$lima_home"
/usr/bin/plutil -insert LSUIElement -bool true "$plist"
/usr/bin/codesign --force --sign - "$next"
/usr/bin/codesign --verify --strict "$next"
"$next/Contents/MacOS/AicoMenu" --status >/dev/null || die 'Could not verify Lima status. The existing app was left alone.'

/usr/bin/plutil -create xml1 "$job"
/usr/bin/plutil -insert Label -string "$label" "$job"
/usr/bin/plutil -insert ProgramArguments -json '[]' "$job"
/usr/bin/plutil -insert ProgramArguments.0 -string "$exe" "$job"
/usr/bin/plutil -insert RunAtLoad -bool true "$job"
/usr/bin/plutil -lint "$job" >/dev/null

# Keep both prior files recoverable until launchd accepts the new registration.
if loaded; then
  launchctl bootout "$domain" "$agent"
  was_loaded=yes
fi
restore=yes
if [[ -e $app ]]; then mv "$app" "$work/old.app"; fi
if [[ -e $agent ]]; then mv "$agent" "$work/old.plist"; fi
mv "$next" "$app"
mv "$job" "$agent"
launchctl bootstrap "$domain" "$agent"
restore=no
printf 'Installed Aico VM for %s. The menu starts at login. Guest power is unchanged.\n' "$guest"
