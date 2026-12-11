#!/usr/bin/env bash
# scripts/ci/check-nix-flake.sh — build the flake in the current tree and run what it installs
# (Phase 9 slice 7c-2). nix-flake.yml runs it on each PR that touches the flake, and
# publish-package-managers.yml's `nix` job runs it before it opens the release-bot PR, so both
# prove the same things:
#   1. `nix flake check` and `nix build` pass with the committed lock file;
#   2. the CLI, built and through `nix run`, prints the version nix/release.json names (a Bun
#      binary whose appended program was damaged falls back to bare `bun` and prints Bun's);
#   3. the gateway starts, answers `nimbus status`, and stops.
# Reads GitHub through NIX_GITHUB_TOKEN when set (the anonymous API limit runners share 403s).
set -euo pipefail

if [[ -n "${NIX_GITHUB_TOKEN:-}" ]]; then
  export NIX_CONFIG="access-tokens = github.com=${NIX_GITHUB_TOKEN}"
fi
unset NIX_GITHUB_TOKEN

nix flake check --no-update-lock-file
nix build .#nimbus --no-update-lock-file --print-build-logs

want="$(jq -r .version nix/release.json)"
for got in "$(./result/bin/nimbus --version)" "$(nix run .#nimbus --no-update-lock-file -- --version)"; do
  echo "nimbus --version: $got"
  case "$got" in
    *"$want"*) ;;
    *) echo "::error::expected Nimbus $want, got: $got" >&2; exit 1 ;;
  esac
done
unset NIX_CONFIG

# `nimbus status` exits 0 with no gateway at all; only `--json`'s `running` says it answered.
ok=no
if ./result/bin/nimbus start --no-wizard; then
  for _ in $(seq 1 60); do
    if ./result/bin/nimbus status --json 2>/dev/null | jq -e '.running == true' >/dev/null; then
      ok=yes
      break
    fi
    sleep 2
  done
fi
./result/bin/nimbus status || true
./result/bin/nimbus stop || true
if [[ "$ok" != yes ]]; then
  echo "::error::the gateway never answered" >&2
  # The gateway's own log says why it stopped (Linux: XDG data dir; macOS: Application Support).
  find "$HOME/.local/share/nimbus" "$HOME/Library/Application Support/Nimbus" \
    -name 'gateway-*.log' 2>/dev/null | while read -r log; do
    echo "--- $log" >&2
    tail -n 60 "$log" >&2
  done
  exit 1
fi
