#!/usr/bin/env bash
# scripts/sign/sign-macos-bun.sh — sign one macOS binary of the release (Phase 9 slice 7a).
#
#   sign-macos-bun.sh <binary> <identifier>   a Bun-compiled executable (nimbus, nimbus-gateway)
#   sign-macos-bun.sh --dylib <file>          a dylib (vec0.dylib, libsqlite3.dylib)
#
# With the Developer ID secrets (APPLE_CERT_P12_BASE64, APPLE_TEAM_ID, APPLE_DEVELOPER_ID_APP):
# Developer ID, hardened runtime, secure timestamp; executables also get macos-bun.entitlements and
# keep their identifier, so the keychain's designated requirement (team + identifier) stays the
# same across releases. Without them, exactly what the release did before: an executable is
# re-signed ad hoc (bun's own signature is invalid once the payload is embedded), a dylib is left
# alone. Notarization happens on the container (.pkg, .dmg), never here.
set -euo pipefail

usage() { echo "usage: $0 <binary> <identifier> | $0 --dylib <file>" >&2; exit 1; }

DYLIB=no
if [[ "${1:-}" == "--dylib" ]]; then
  DYLIB=yes
  TARGET="${2:-}"
  ID=""
  [[ -n "$TARGET" ]] || usage
else
  TARGET="${1:-}"
  ID="${2:-}"
  [[ -n "$TARGET" && -n "$ID" ]] || usage
fi
[[ -f "$TARGET" ]] || { echo "sign-macos-bun: no such file: $TARGET" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/sign/macos-keychain.sh
source "$HERE/macos-keychain.sh"

macos_refuse_partial
if ! macos_signing_ready; then
  if [[ "$DYLIB" == yes ]]; then
    echo "signing skipped: no Developer ID secrets; $TARGET left as built"
  else
    "$CODESIGN" --force -s - --identifier "$ID" "$TARGET"
    echo "signed ad hoc: $TARGET ($ID)"
  fi
  exit 0
fi

trap macos_keychain_cleanup EXIT
macos_keychain_setup
if [[ "$DYLIB" == yes ]]; then
  "$CODESIGN" --force --timestamp --options runtime --sign "${APPLE_DEVELOPER_ID_APP:?}" "$TARGET"
else
  "$CODESIGN" --force --timestamp --options runtime --entitlements "$HERE/macos-bun.entitlements" \
    --identifier "$ID" --sign "${APPLE_DEVELOPER_ID_APP:?}" "$TARGET"
fi
echo "signed with Developer ID: $TARGET${ID:+ ($ID)}"
