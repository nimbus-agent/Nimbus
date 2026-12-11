#!/usr/bin/env bash
# scripts/ci/install-nix.sh — install a pinned Nix on a GitHub-hosted runner (Phase 9 slice 7c-2).
#
# The org allows only selected third-party actions, so no install-nix action: this runs the
# official multi-user installer for ONE Nix version, checked against its sha256 first. That
# installer carries the sha256 of every per-system Nix tarball it downloads, so pinning the script
# pins the whole install. Flakes are enabled, and Nix's bin directory is added to GITHUB_PATH.
set -euo pipefail

NIX_VERSION="2.36.0"
INSTALLER_SHA256="8388dfd4d3c3a0c2dc79f764d453eafcc244255f47c93c1958f4775af22f0353"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 "https://releases.nixos.org/nix/nix-${NIX_VERSION}/install" -o "$work/install"
if command -v sha256sum >/dev/null; then
  got="$(sha256sum "$work/install" | cut -d' ' -f1)"
else
  got="$(shasum -a 256 "$work/install" | cut -d' ' -f1)"
fi
if [ "$got" != "$INSTALLER_SHA256" ]; then
  echo "::error::the Nix ${NIX_VERSION} installer's sha256 is $got, not $INSTALLER_SHA256" >&2
  exit 1
fi

printf 'experimental-features = nix-command flakes\n' >"$work/nix.conf"
sh "$work/install" --daemon --yes --no-channel-add --nix-extra-conf-file "$work/nix.conf"

echo "/nix/var/nix/profiles/default/bin" >> "${GITHUB_PATH:-/dev/null}"
/nix/var/nix/profiles/default/bin/nix --version
