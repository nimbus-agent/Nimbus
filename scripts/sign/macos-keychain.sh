#!/usr/bin/env bash
# scripts/sign/macos-keychain.sh — sourced by the macOS signers (Phase 9 slice 7a). Defines
# functions only and installs no trap: each caller runs `macos_keychain_cleanup` from its own trap.
#
#   macos_signing_ready      0 when APPLE_CERT_P12_BASE64 and APPLE_TEAM_ID are set (sign), else 1
#   macos_notary_ready       0 when APPLE_NOTARY_ID and APPLE_NOTARY_PASSWORD are set
#   macos_refuse_partial     exits 1 when only one of APPLE_CERT_P12_BASE64 / APPLE_TEAM_ID is set
#   macos_keychain_setup     imports the .p12 into a temp keychain first on the user search list
#   macos_keychain_cleanup   deletes that keychain and its temp directory (safe to call twice)
#   macos_notarize <file>    notarytool submit --wait; fails unless the status is Accepted
#
# CODESIGN (default `codesign`) is a test seam: the tests put a stub there.

CODESIGN="${CODESIGN:-codesign}"
SIGNING_KC_DIR=""
SIGNING_KC=""

macos_signing_ready() {
  [[ -n "${APPLE_CERT_P12_BASE64:-}" && -n "${APPLE_TEAM_ID:-}" ]]
}

# Half a signing identity is a misconfiguration, never "unsigned on purpose": fail, don't skip.
macos_refuse_partial() {
  if ! macos_signing_ready && [[ -n "${APPLE_CERT_P12_BASE64:-}${APPLE_TEAM_ID:-}" ]]; then
    echo "::error::APPLE_CERT_P12_BASE64 and APPLE_TEAM_ID must be set together; only one is" >&2
    exit 1
  fi
}

macos_notary_ready() {
  [[ -n "${APPLE_NOTARY_ID:-}" && -n "${APPLE_NOTARY_PASSWORD:-}" ]]
}

macos_keychain_setup() {
  local pw kc existing=()
  SIGNING_KC_DIR="$(mktemp -d)"
  SIGNING_KC="$SIGNING_KC_DIR/nimbus-signing.keychain-db"
  pw="$(uuidgen)"
  security create-keychain -p "$pw" "$SIGNING_KC"
  security set-keychain-settings -lut 21600 "$SIGNING_KC"
  security unlock-keychain -p "$pw" "$SIGNING_KC"
  printf '%s' "$APPLE_CERT_P12_BASE64" | base64 --decode >"$SIGNING_KC_DIR/cert.p12"
  security import "$SIGNING_KC_DIR/cert.p12" -k "$SIGNING_KC" -P "${APPLE_CERT_PASSWORD:-}" \
    -T /usr/bin/codesign -T /usr/bin/productsign
  rm -f "$SIGNING_KC_DIR/cert.p12"
  security set-key-partition-list -S apple-tool:,apple: -k "$pw" "$SIGNING_KC" >/dev/null
  # Prepend ours WITHOUT clobbering the existing list: `list-keychains -s` takes each keychain as
  # a separate argument.
  while IFS= read -r kc; do
    kc="$(printf '%s' "$kc" | sed -E 's/^[[:space:]]*"?//; s/"?[[:space:]]*$//')"
    [[ -n "$kc" ]] && existing+=("$kc")
  done < <(security list-keychains -d user)
  # ${a[@]+...}: macOS's bash 3.2 calls an empty array unbound under set -u.
  security list-keychains -d user -s "$SIGNING_KC" ${existing[@]+"${existing[@]}"}
}

macos_keychain_cleanup() {
  if [[ -n "$SIGNING_KC" ]]; then
    security delete-keychain "$SIGNING_KC" >/dev/null 2>&1 || true
  fi
  if [[ -n "$SIGNING_KC_DIR" ]]; then
    rm -rf "$SIGNING_KC_DIR"
  fi
  SIGNING_KC=""
  SIGNING_KC_DIR=""
}

# notarytool can exit 0 for a submission Apple rejected, so the JSON status decides.
macos_notarize() {
  local file="$1" out id status
  out="$(xcrun notarytool submit "$file" --apple-id "$APPLE_NOTARY_ID" \
    --password "$APPLE_NOTARY_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    --output-format json --wait --timeout 30m)" || {
    echo "::error::notarytool submit failed for $file: $out" >&2
    return 1
  }
  id="$(jq -r '.id // empty' <<<"$out" 2>/dev/null || true)"
  status="$(jq -r '.status // empty' <<<"$out" 2>/dev/null || true)"
  if [[ "$status" != "Accepted" ]]; then
    echo "::error::notarization of $file ended as '${status:-unknown}' (submission ${id:-?})" >&2
    if [[ -n "$id" ]]; then
      xcrun notarytool log "$id" --apple-id "$APPLE_NOTARY_ID" \
        --password "$APPLE_NOTARY_PASSWORD" --team-id "$APPLE_TEAM_ID" >&2 || true
    fi
    return 1
  fi
  echo "notarized: $file (submission $id)"
}
