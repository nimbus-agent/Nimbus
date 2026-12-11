#!/usr/bin/env bash
# scripts/sign/sign-macos-desktop.sh --bundle <target/<triple>/release/bundle> --marker <file>
# Phase 9 slice 7a: the desktop leg's macOS signing, after the upgrade smoke and the Mach-O check.
#
#   no Developer ID secrets      "signing skipped", exit 0: the unsigned .app and .dmg as built
#   cert but no notary secrets   FAIL: a signed but un-notarized app is still blocked by Gatekeeper,
#                                and would be published as if it were not
#   all secrets                  sign Nimbus.app inside-out (sign-macos-app.sh); rebuild the .dmg
#                                from the signed app (Tauri's dmg holds the unsigned one); sign,
#                                notarize and staple the .dmg (sign-macos.sh), which notarizes the
#                                app inside it; staple Nimbus.app too, so the updater's
#                                .app.tar.gz (made from it in the next step) passes offline; check
#                                both with `stapler validate`; then write <marker>, which
#                                publish-desktop reads to choose the release notes' macOS text.
set -euo pipefail

BUNDLE="" MARKER=""
while [[ $# -gt 0 ]]; do
  [[ $# -ge 2 ]] || { echo "sign-macos-desktop: $1 needs a value" >&2; exit 2; }
  case "$1" in
    --bundle) BUNDLE="$2" ;;
    --marker) MARKER="$2" ;;
    *) echo "sign-macos-desktop: unknown option $1" >&2; exit 2 ;;
  esac
  shift 2
done
[[ -n "$BUNDLE" && -n "$MARKER" ]] || { echo "usage: $0 --bundle <dir> --marker <file>" >&2; exit 2; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/sign/macos-keychain.sh
source "$HERE/macos-keychain.sh"

macos_refuse_partial
if ! macos_signing_ready; then
  echo "signing skipped: APPLE_CERT_P12_BASE64 / APPLE_TEAM_ID not set; the desktop app stays unsigned"
  exit 0
fi
if ! macos_notary_ready; then
  echo "::error::the Developer ID certificate is set but APPLE_NOTARY_ID / APPLE_NOTARY_PASSWORD are not: refusing to publish a signed, un-notarized app" >&2
  exit 1
fi

shopt -s nullglob
APP="$BUNDLE/macos/Nimbus.app"
dmgs=("$BUNDLE"/dmg/*.dmg)
[[ -d "$APP" ]] || { echo "::error::no $APP" >&2; exit 1; }
[[ ${#dmgs[@]} -eq 1 ]] || { echo "::error::expected one .dmg under $BUNDLE/dmg, found ${#dmgs[@]}" >&2; exit 1; }
DMG="${dmgs[0]}"

bash "$HERE/sign-macos-app.sh" "$APP"

# The disk image, rebuilt from the signed app. Staged outside bundle/dmg so that folder still
# holds exactly one .dmg; ditto keeps the signature, symlinks and permissions.
SRC="$(mktemp -d)/dmg-src"
mkdir -p "$SRC"
ditto "$APP" "$SRC/Nimbus.app"
ln -s /Applications "$SRC/Applications"
rm -f "$DMG"
for attempt in 1 2 3; do
  # A macOS runner's Spotlight can hold the new image ("Resource busy"); try again.
  if hdiutil create -volname Nimbus -srcfolder "$SRC" -ov -format UDZO "$DMG"; then break; fi
  [[ $attempt -lt 3 ]] || { echo "::error::hdiutil create failed 3 times" >&2; exit 1; }
  sleep 10
done
rm -rf "$(dirname "$SRC")"

bash "$HERE/sign-macos.sh" "$DMG"
xcrun stapler staple "$APP"
xcrun stapler validate "$DMG"
xcrun stapler validate "$APP"
mkdir -p "$(dirname "$MARKER")"
printf 'notarized\n' >"$MARKER"
echo "signed, notarized and stapled: $APP and $DMG"
