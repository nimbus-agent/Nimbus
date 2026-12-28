# Nimbus headless installers (Q2 §7.9)

## What this is

Ship the **CLI** (`nimbus`) and **Gateway** (`nimbus-gateway`) as siblings — the same layout produced by `bun run package:headless` and expected by `packages/cli/src/lib/resolve-gateway-launch.ts` (`NIMBUS_GATEWAY_EXECUTABLE` override optional).

| Platform | Mechanism | CI / release |
|----------|-----------|--------------|
| **Linux** | `.deb` + `.tar.gz` via `bun run package:installers:linux` | PR (Ubuntu) + tagged `release.yml` attaches artifacts under `dist/installers/` |
| **Windows** | `.msi` (`scripts/package-windows-installer.ps1`) in releases; NSIS script `installers/windows/nimbus-headless.nsi` by hand | Run locally or in a Windows runner: install [NSIS](https://nsis.sourceforge.io/), copy `nimbus.exe` + `nimbus-gateway.exe` next to the `.nsi`, then `makensis nimbus-headless.nsi` |
| **macOS** | `scripts/package-macos-installer.sh` in releases; `installers/macos/build-pkg.sh` locally (unsigned `pkg` for smoke) | Run on macOS after `package:headless`; codesign + notarization use Apple Developer ID secrets (see below) |

## Layout conventions

- **Windows:** the released `.msi` installs under `%LOCALAPPDATA%\Programs\Nimbus\`; the NSIS
  script uses `%ProgramFiles%\Nimbus\`.
- **Linux .deb:** `/usr/lib/nimbus/bin/{nimbus,nimbus-gateway}` + `/usr/local/bin` wrapper scripts.
- **Tarball:** extract and prepend `bin/` to `PATH`, or symlink into `/usr/local/bin`.
- **macOS .pkg:** the released one installs per user (`~/.local/nimbus/bin`, wrappers in
  `~/.local/bin`); `build-pkg.sh` uses `/usr/local/bin`.

## Signing & secrets (not in repo)

Configure in GitHub **Actions secrets** (see `.github/workflows/release.yml`):

- **Apple:** `APPLE_*` (see `docs/release/signing-keys.md`) for `codesign` + `notarytool`.
- **Windows:** `WINDOWS_CERT_PFX_BASE64` + `WINDOWS_CERT_PASSWORD` for `signtool`, or sign the NSIS output in a post-step.

Unsigned nightly or tag artifacts are acceptable until certificates are available.

## Commands

```bash
# After Linux/macOS compile outputs exist in dist/ (see release workflow):
bun run package:headless
bun run package:installers:linux -- --version 1.2.3
```

On macOS:

```bash
export NIMBUS_RELEASE_VERSION=1.2.3
bash installers/macos/build-pkg.sh dist/headless-bundle
```

## See also

- [`docs/roadmap.md`](../docs/roadmap.md) (the first-party connectors are compiled into the gateway binary, so the installers carry none)

## License

MIT
