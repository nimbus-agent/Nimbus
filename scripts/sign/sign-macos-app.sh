#!/usr/bin/env bash
# scripts/sign/sign-macos-app.sh <Nimbus.app> — Developer ID sign the desktop app inside-out
# (Phase 9 slice 7a). Secret-gated like every signer: without APPLE_CERT_P12_BASE64 / APPLE_TEAM_ID
# it prints "signing skipped" and exits 0, changing nothing.
#
# Order: every Mach-O in the bundle except the main executable (the frameworks' dylibs, then the
# bundled `nimbus` and `nimbus-gateway` with the Bun entitlements and their identifiers, the same
# as the headless binaries so the keychain's designated requirement survives a takeover), then the
# bundle once, which signs the main executable and seals the bundle. `--deep` is never used to
# sign (Apple: it applies one set of options to everything); it is used only to verify.
set -euo pipefail

APP="${1:-}"
if [[ -z "$APP" ]]; then echo "usage: $0 <Nimbus.app>" >&2; exit 1; fi
[[ -d "$APP/Contents/MacOS" ]] || { echo "sign-macos-app: not an app bundle: $APP" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/sign/macos-keychain.sh
source "$HERE/macos-keychain.sh"

if ! macos_signing_ready; then
  echo "signing skipped: APPLE_CERT_P12_BASE64 / APPLE_TEAM_ID not set; $APP left as built"
  exit 0
fi

MAIN="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"
IDENTITY="${APPLE_DEVELOPER_ID_APP:?}"

trap macos_keychain_cleanup EXIT
macos_keychain_setup

sign_plain() { "$CODESIGN" --force --timestamp --options runtime --sign "$IDENTITY" "$1"; }
sign_bun() {
  "$CODESIGN" --force --timestamp --options runtime --entitlements "$HERE/macos-bun.entitlements" \
    --identifier "$2" --sign "$IDENTITY" "$1"
}

# 1. Every other Mach-O (the bundle holds no nested bundles, so their order does not matter).
# `file` is captured, not piped: under pipefail `grep -q` could SIGPIPE it and skip a binary.
while IFS= read -r -d '' f; do
  kind="$(file -b "$f")"
  case "$kind" in *Mach-O*) ;; *) continue ;; esac
  case "$f" in
    "$APP/Contents/MacOS/$MAIN") continue ;;
    "$APP/Contents/MacOS/nimbus") sign_bun "$f" dev.nimbus.cli ;;
    "$APP/Contents/MacOS/nimbus-gateway") sign_bun "$f" dev.nimbus.gateway ;;
    *) sign_plain "$f" ;;
  esac
  echo "signed: ${f#"$APP"/}"
done < <(find "$APP/Contents" -depth -type f -print0)

# 2. The bundle (signs the main executable and seals Contents).
sign_plain "$APP"
echo "signed: $APP"

"$CODESIGN" --verify --deep --strict --verbose=2 "$APP"
for f in "$APP/Contents/MacOS/nimbus" "$APP/Contents/MacOS/nimbus-gateway" "$APP/Contents/MacOS/$MAIN"; do
  info="$("$CODESIGN" -dvvv "$f" 2>&1)"
  grep -q '^Authority=Developer ID Application' <<<"$info" || { echo "$info" >&2; echo "::error::$f is not signed with Developer ID" >&2; exit 1; }
  grep -q 'flags=.*runtime' <<<"$info" || { echo "$info" >&2; echo "::error::$f has no hardened runtime" >&2; exit 1; }
done
echo "verified: $APP (Developer ID, hardened runtime)"
