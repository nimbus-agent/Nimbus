# Desktop updater key

The desktop app (Phase 9) updates itself with `tauri-plugin-updater`. Every update artifact is signed
with the **desktop updater key**, a minisign key pair made by `tauri signer generate`. It is a third key,
separate from the gateway updater key (Ed25519, `UPDATER_SIGNING_KEY`, [`signing-keys.md`](./signing-keys.md)),
the release GPG key, and the OS code-signing certificates of slice 7.

## Where it lives

- **Public key:** `packages/ui/src-tauri/tauri.conf.json`, `plugins.updater.pubkey` (minisign key id
  `57D9C10D16D1369A`). Every installed app trusts exactly this key. `scripts/desktop/desktop-updater-config.test.ts`
  pins the id.
- **Private key and its password:** the `release` environment secrets `TAURI_SIGNING_PRIVATE_KEY` (the
  key file's contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, read only by the **Sign the updater
  artifact** step of `.github/workflows/release-desktop.yml`. The owner keeps the key file and its password
  offline as well. Neither is in the repository or on a CI runner's disk.

Set the secrets from the key file and password file (run by the owner; the values never pass through a
chat or a log):

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY --env release --repo nimbus-agent/Nimbus < nimbus-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release --repo nimbus-agent/Nimbus < password.txt
```

Until both are set, every desktop leg of `release-desktop.yml` fails at signing, by design: a desktop
release nothing can update from is worse than none. The headless release is not affected (decision 9);
re-run the desktop build with `workflow_dispatch` once the secrets exist.

## How a release is signed and checked

After the sign seams, the workflow signs each leg's updater artifact with
`tauri signer sign --app-version <version>` (never through `tauri build`, so the key never reaches the
frontend build): the `.AppImage`, the NSIS `-setup.exe`, and `Nimbus_<version>_<arch>.app.tar.gz` on macOS.
`scripts/desktop/verify-updater-signature.ts` then checks the signature against the public key in
`tauri.conf.json`, the global signature over the trusted comment, and that the trusted comment names the
release's version. The app enforces the same (`requireSignedVersion`).

## What is published

`release-desktop.yml`'s `publish-desktop` (slice 4b-1) attaches the signed updater files to each
stable release as `nimbus-desktop-linux-x86_64.AppImage`, `nimbus-desktop-windows-x64-setup.exe` and
`nimbus-desktop-macos-{arm64,x64}.app.tar.gz`, each with its `.sig`. It then uploads
`desktop-latest.json` last, after checking every `.sig` against the key the tag's `tauri.conf.json`
pins and the tag's version. `release.yml` first copies the previous release's manifest forward, so
the endpoint (the latest release's `desktop-latest.json`) never points at missing files.

## Losing it, or a compromise

- **Lost private key:** no new release can be installed by any existing app. Every install stays on its
  version until the owner installs a release signed with a new key by hand (the new key is pinned in that
  release). There is no recovery path inside the updater, which is why the offline copy matters.
- **Compromised private key:** whoever holds it can sign an update that every app installs, if they can
  also serve `desktop-latest.json` (it is fetched from this repository's latest release over TLS). Rotate:
  generate a new pair, pin the new public key, publish a release signed with the OLD key that carries the
  new public key (installs move to it through the normal update), then replace the secrets and revoke
  the old key by never signing with it again. Until the OS signing secrets are set, the OS signatures do not back this up.
