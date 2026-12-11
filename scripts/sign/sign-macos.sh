#!/usr/bin/env bash
# scripts/sign/sign-macos.sh — codesign a file or .dmg / productsign a .pkg, then notarize + staple.
# No cert secrets -> warn + exit 0 (unsigned). Half a signing identity, or a cert without the notary
# secrets, fails: a signed, un-notarized .pkg or .dmg is blocked by Gatekeeper.
# Required secrets when signing:
#   APPLE_CERT_P12_BASE64, APPLE_CERT_PASSWORD, APPLE_TEAM_ID,
#   APPLE_DEVELOPER_ID_APP, APPLE_DEVELOPER_ID_INSTALLER,
#   APPLE_NOTARY_ID, APPLE_NOTARY_PASSWORD   (notarytool Apple-ID creds)
# A .pkg's payload must already be Developer-ID-signed with hardened runtime (sign-macos-bun.sh),
# or Apple's notary service rejects it. Notarization fails the script unless Apple ACCEPTS it, and
# stapling a .pkg or .dmg must succeed (Phase 9 slice 7a).
set -euo pipefail

TARGET="${1:-}"
if [[ -z "$TARGET" ]]; then echo "usage: $0 <path>" >&2; exit 1; fi

# shellcheck source=scripts/sign/macos-keychain.sh
source "$(dirname "${BASH_SOURCE[0]}")/macos-keychain.sh"

macos_refuse_partial
if ! macos_signing_ready; then
  echo "signing skipped: APPLE_CERT_P12_BASE64 / APPLE_TEAM_ID not set"
  exit 0
fi

# A signed .pkg or .dmg that Apple has not notarized is blocked by Gatekeeper: never produce one.
if ! macos_notary_ready; then
  echo "::error::the Developer ID certificate is set but APPLE_NOTARY_ID / APPLE_NOTARY_PASSWORD are not: refusing to sign without notarizing" >&2
  exit 1
fi

trap macos_keychain_cleanup EXIT
macos_keychain_setup

case "$TARGET" in
  *.pkg)
    SIGNED="${TARGET%.pkg}-signed.pkg"
    productsign --sign "${APPLE_DEVELOPER_ID_INSTALLER:?}" "$TARGET" "$SIGNED"
    mv "$SIGNED" "$TARGET"
    ;;
  *.dmg)
    # A disk image is not a Mach-O: no hardened runtime.
    "$CODESIGN" --force --timestamp --sign "${APPLE_DEVELOPER_ID_APP:?}" "$TARGET"
    ;;
  *)
    "$CODESIGN" --force --timestamp --options runtime \
      --sign "${APPLE_DEVELOPER_ID_APP:?}" "$TARGET"
    ;;
esac

macos_notarize "$TARGET"
case "$TARGET" in
  *.pkg | *.dmg) xcrun stapler staple "$TARGET" ;;
  *) echo "stapler: a bare binary cannot hold a ticket; Gatekeeper checks it online" ;;
esac

echo "signed: $TARGET"
