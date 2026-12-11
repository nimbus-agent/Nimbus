#!/usr/bin/env bash
# scripts/release/verify-sums-gpg.sh — verify a release checksums file's detached GPG signature
# against the key COMMITTED in this repository, never one fetched with the release (Phase 9 slice
# 7c). A publisher that copies hashes out of SHA256SUMS into a package manager calls this first.
#
# Usage: verify-sums-gpg.sh <sums-file> <asc-file> [--key <armored-public-key>] [--fingerprint <fp>]
#   defaults: --key docs/release/SIGNING-KEY.asc, --fingerprint the pinned release primary key.
# Exit 0 only when gpg reports a good signature (VALIDSIG) whose PRIMARY key fingerprint is the
# pinned one; 1 otherwise; 2 on a usage error.
set -euo pipefail

PINNED_FINGERPRINT="5A20457CCD8B53FFAA945240886ADA6B487CAB6E"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SUMS="${1:-}"
ASC="${2:-}"
[[ -n "$SUMS" && -n "$ASC" ]] || { echo "usage: $0 <sums-file> <asc-file> [--key <file>] [--fingerprint <fp>]" >&2; exit 2; }
shift 2
KEY="$HERE/../../docs/release/SIGNING-KEY.asc"
FPR="$PINNED_FINGERPRINT"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --key) KEY="${2:?}" ;;
    --fingerprint) FPR="${2:?}" ;;
    *) echo "verify-sums-gpg: unknown option $1" >&2; exit 2 ;;
  esac
  shift 2
done
for f in "$SUMS" "$ASC" "$KEY"; do
  [[ -f "$f" ]] || { echo "verify-sums-gpg: no such file: $f" >&2; exit 2; }
done
command -v gpg >/dev/null || { echo "verify-sums-gpg: gpg is not installed" >&2; exit 2; }

home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
chmod 700 "$home"
gpg --homedir "$home" --batch --quiet --import "$KEY" 2>/dev/null
rc=0
status="$(gpg --homedir "$home" --batch --status-fd 1 --verify -- "$ASC" "$SUMS" 2>/dev/null)" || rc=$?
# gpg also prints VALIDSIG for a mathematically valid signature by an EXPIRED or REVOKED key (with
# EXPKEYSIG / REVKEYSIG instead of GOODSIG, and a non-zero exit): all three must hold.
# VALIDSIG <sig-key-fpr> <date> <ts> <expire> <ver> <res> <pk-algo> <hash> <class> <PRIMARY-fpr>
primary="$(awk '$1 == "[GNUPG:]" && $2 == "VALIDSIG" { print $12; exit }' <<<"$status")"
good="$(awk '$1 == "[GNUPG:]" && $2 == "GOODSIG" { print "yes"; exit }' <<<"$status")"
if [[ "$rc" -eq 0 && "$good" == yes && "$primary" == "$FPR" ]]; then
  echo "verify-sums-gpg: $SUMS is signed by $FPR"
  exit 0
fi
echo "::error::$SUMS: no good signature by $FPR (got: ${primary:-none})" >&2
exit 1
