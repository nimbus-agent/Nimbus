# Signing Key Lifecycle

The desktop app's own updater key (minisign, Phase 9 slice 4a) has its own page: [`desktop-updater-key.md`](./desktop-updater-key.md).

Operational runbooks for the two signing keys Nimbus depends on: the **updater signing key** (Ed25519, gates auto-update) and the **release signing key** (GPG, signs release artifacts). The security *model* and reporting policy live in [`../SECURITY.md`](../SECURITY.md); this file is the maintainer-facing procedure for rotation and compromise response. The full inventory of every CI/release secret (PATs, signing certs, publish tokens) and how to mint each one is in [`../ci-secrets.md`](../ci-secrets.md).

---

## Updater Signing Key Lifecycle

Nimbus auto-updates are gated on an **Ed25519 signature**. The verifier accepts one over a canonical JSON envelope of `{ version, target, sha256 }` (see `packages/gateway/src/updater/signature-verifier.ts:verifyManifestEnvelope`) or over the binary's SHA-256 alone, and releases today are signed the second way (`scripts/sign-ed25519.ts`). An envelope signature binds the version and target; the SHA-256 one does not, so a legitimately signed binary replayed into a fresh manifest under another version still verifies. Removing the SHA-256 path needs releases to sign the envelope first.

Update binaries are downloaded only over HTTPS (with an `http://127.0.0.1` test escape that is disabled in production). The download is hard-capped at 500 MiB (`MAX_DOWNLOAD_BYTES`) — any Content-Length above the cap is rejected before the body is read, and a streaming accumulator aborts mid-download if the running total exceeds the cap. Every `applyUpdate` attempt that passes the installer check records its phases (`system.update.start` / `system.update.verified` / `system.update.installed` / `system.update.failed`) as BLAKE3-chained `audit_log` rows via `recordUpdateEvent` (wired in production by `updater/update-audit.ts`), so `nimbus audit verify` shows install history. No platform installer ships yet, so today every apply is refused with `ERR_UPDATER_INSTALL_UNSUPPORTED` before any download — and writes no row, since nothing was attempted.

The public key is embedded in the binary at build time (`packages/gateway/src/updater/public-key.ts`); the private key lives only in the `UPDATER_SIGNING_KEY` repository secret and is never present on a developer machine.

### Rotation procedure

Plan a rotation at least once every 12 months, and immediately on any of these triggers:

- A maintainer with secret-read access leaves the project.
- A CI run is suspected of having leaked the key (e.g., a workflow added an unintended `echo "$UPDATER_SIGNING_KEY"`).
- A new key algorithm becomes the default for the project.

**Steps (must all happen in the same release cycle):**

1. **Reset the embedded public key.** `scripts/generate-updater-keypair.ts` refuses to run if `packages/gateway/src/updater/public-key.ts` already contains a non-dev key (an intentional safety against accidental rotation). On a feature branch, replace the body of `UPDATER_PUBLIC_KEY_BASE64` with `"<DEV-PLACEHOLDER>"` so the script will run.
2. **Generate the new keypair** locally on an air-gapped or hardened workstation:

   ```bash
   bun scripts/generate-updater-keypair.ts
   ```

   The script prints the new public key (base64 + hex) to stdout and writes the new private key to a freshly-created temp file under `<tmpdir>/nimbus-updater-key-*/updater-private.b64` (mode `0600`).
3. **Update the embedded public key** in `packages/gateway/src/updater/public-key.ts` and `packages/cli/src/update/release-signature.ts` (and the test override `NIMBUS_DEV_UPDATER_PUBLIC_KEY` if used) using the printed base64 value. Land via PR.
4. **Cut a transitional release** that ships the new public key, signed with the **old** key (the updater trusts one key, so installs move to the new key by taking this release).
5. **Rotate the secret**: upload the temp-file private key to repository secret `UPDATER_SIGNING_KEY` (`gh secret set UPDATER_SIGNING_KEY < <path>`), then shred and delete the temp file immediately.
6. **Cut a second release** signed with the new key. Verify clients on N update successfully; a client older than N cannot verify it and must be updated by hand.
7. **Check that the old key is gone** from `public-key.ts` (step 3 replaced it). Document the rotation in this file's change history.

### Compromise response

If the active signing key is suspected to be compromised:

1. **Disable auto-update server-side** by setting the `latest.json` manifest's `version` to a pinned safe value.
2. Generate a new keypair and ship a transitional release within 24 hours. Notify users via the GitHub Security advisory channel.
3. Revoke the leaked key: the release of step 2 replaces it in `public-key.ts`, which holds one key.
4. Audit the GitHub Actions workflow run logs for the period the key was active — look for any step that read `UPDATER_SIGNING_KEY` outside `scripts/sign-ed25519.ts` and `scripts/release/sign-sha256sums.ts`.

**Long-term mitigation:** the project is tracking migration to **sigstore/cosign with GitHub OIDC** for keyless updater signing, eliminating the long-lived secret entirely. Tracked as Phase 5+ release-infra hardening.

---

## Release Signing Key

Nimbus release artifacts are distributed with a GPG-signed `SHA256SUMS.asc` integrity manifest (and per-artifact `.asc` sidecars on Linux). The release key has two parts:

| Part | Fingerprint | What it does | Where its private half is |
| --- | --- | --- | --- |
| Primary key | `5A20 457C CD8B 53FF AA94 5240 886A DA6B 487C AB6E` | Certifies the signing subkey; it signs no release | Offline, with the project owner: on no computer and in no GitHub secret |
| Signing subkey | `C4F3 31E9 1827 CF89 7C6C 47EF 1565 5465 4F4A 0639`, expires 2028-05-04 | Signs `SHA256SUMS.asc`, `SHA256SUMS-desktop.asc`, the `.asc` sidecars and the apt and yum metadata | The GitHub secret `GPG_SIGNING_SUBKEY` ([`../ci-secrets.md`](../ci-secrets.md)) |

The fingerprint to compare is the primary key's, published below. `gpg --verify` names the subkey in its line `using EDDSA key` and the primary key in `Primary key fingerprint:`. Because the primary key is offline, a stolen subkey can be revoked and replaced while the published fingerprint stays the same.

### v0.1.0 signing cut-line

`v0.1.0` ships with **Linux binaries GPG-signed** and **macOS + Windows binaries unsigned**. The integrity guarantee for non-Linux platforms therefore comes from the GPG-signed `SHA256SUMS.asc` manifest, **not** from platform-native code-signing — macOS users do not get a notarized `.pkg`, Windows users do not get an Authenticode-signed installer, and both platforms require a documented one-time bypass on first install ([`../install-macos-unsigned.md`](../install-macos-unsigned.md), [`../install-windows-unsigned.md`](../install-windows-unsigned.md)).

This is an explicit project decision, not a temporary regression: native code-signing requires recurring spend on an Apple Developer Program membership ($99/yr) and a Windows EV certificate (~$470–$840/yr including signing-service fees). Both are **deferred to a later point release** — *not* `v0.1.1` — gated on an explicit maintainer decision to fund the procurement once the product is stable enough to justify it. Until that decision is made, the GPG manifest remains the canonical integrity boundary on macOS and Windows.

Verifying a release on any platform follows the same `SHA256SUMS.asc` workflow described in [`../verify-release-integrity.md`](../verify-release-integrity.md); the platform OS may additionally raise a Gatekeeper / SmartScreen prompt, which the unsigned-install docs walk through.

**Project GPG fingerprint (v0.1.0 and later):**

```text
5A20 457C CD8B 53FF AA94 5240 886A DA6B 487C AB6E
```

**Cross-check this fingerprint against four sources** — if any two disagree, **do not install**; open a private security issue per "Reporting a Vulnerability" in [`../SECURITY.md`](../SECURITY.md):

1. This file (`docs/release/signing-keys.md`).
2. The repository landing page ([`../README.md`](../README.md), "Verifying what you downloaded" in the Quick Start section).
3. The public key ASCII-armored block at [`SIGNING-KEY.asc`](./SIGNING-KEY.asc).
4. Either keyserver — `keys.openpgp.org` or `keyserver.ubuntu.com`.

**To import the key from a keyserver:**

```bash
gpg --keyserver keys.openpgp.org --recv-keys 5A20457CCD8B53FFAA945240886ADA6B487CAB6E
# or
gpg --keyserver keyserver.ubuntu.com --recv-keys 5A20457CCD8B53FFAA945240886ADA6B487CAB6E
```

**First-time users:** the `nimbus-verify.sh` / `nimbus-verify.ps1` helper scripts print the fingerprint they imported before running `gpg --verify`. Match that printed value against this file, the README, and a keyserver lookup before allowing the script to touch your keyring. See [`../verify-release-integrity.md`](../verify-release-integrity.md) for the full walkthrough.

**Key rotation.** When the project replaces the primary key, the transition runs over two releases: one signed by the old key but carrying the new fingerprint in the scripts' `TRUSTED_FINGERPRINTS` array, and a subsequent release signed by the new key only. See [`../verify-release-integrity.md#key-rotation`](../verify-release-integrity.md#key-rotation) for the worked example.

Replacing only the signing subkey (before it expires on 2028-05-04, or at once if it leaks) keeps the fingerprint that people and scripts compare. It does change the public key, so the key is published again: on the keyservers, in [`SIGNING-KEY.asc`](./SIGNING-KEY.asc) and, by the next release, as the `gpg.key` of the apt and yum repository. Everybody who imported the key before has to import it again. The subkey's own fingerprint is named in the table above, in [`../verify-release-integrity.md`](../verify-release-integrity.md) and on the website page "Verify your download".

---

## macOS Developer ID

Phase 9 slice 7a. Without these secrets every macOS signer does what it did before: the headless
binaries are re-signed ad hoc and the desktop app ships unsigned. With them, every macOS binary,
the headless `.pkg`, the desktop `.app` and its `.dmg` are signed with Developer ID, notarized and
stapled (`scripts/sign/README.md`). All seven are secrets of the **`release` environment**, like
the desktop updater key, never repository secrets.

| Secret | What it holds |
| --- | --- |
| `APPLE_CERT_P12_BASE64` | One `.p12` holding BOTH the "Developer ID Application" and the "Developer ID Installer" certificates with their private keys, base64-encoded |
| `APPLE_CERT_PASSWORD` | The password the `.p12` was exported with |
| `APPLE_TEAM_ID` | The 10-character Team ID (Apple Developer account, Membership details) |
| `APPLE_DEVELOPER_ID_APP` | The codesign identity, exactly: `Developer ID Application: <Name> (<TEAMID>)` |
| `APPLE_DEVELOPER_ID_INSTALLER` | The productsign identity, exactly: `Developer ID Installer: <Name> (<TEAMID>)` |
| `APPLE_NOTARY_ID` | The Apple ID email that notarytool signs in with |
| `APPLE_NOTARY_PASSWORD` | An app-specific password for that Apple ID (account.apple.com, Sign-In and Security) |

### Setting them up

1. In the Apple Developer account, create a **Developer ID Application** and a **Developer ID
   Installer** certificate (Certificates, Identifiers & Profiles; only the Account Holder can create
   Developer ID certificates).
2. Install both in Keychain Access on a Mac, select the two certificates with their keys, and
   export them as one `.p12` with a strong password.
3. Set the secrets from a shell, reading the files so nothing lands in shell history:

   ```bash
   base64 -i developer-id.p12 | gh secret set APPLE_CERT_P12_BASE64 --env release --repo nimbus-agent/Nimbus
   gh secret set APPLE_CERT_PASSWORD --env release --repo nimbus-agent/Nimbus   # prompts
   gh secret set APPLE_TEAM_ID --env release --repo nimbus-agent/Nimbus
   gh secret set APPLE_DEVELOPER_ID_APP --env release --repo nimbus-agent/Nimbus
   gh secret set APPLE_DEVELOPER_ID_INSTALLER --env release --repo nimbus-agent/Nimbus
   gh secret set APPLE_NOTARY_ID --env release --repo nimbus-agent/Nimbus
   gh secret set APPLE_NOTARY_PASSWORD --env release --repo nimbus-agent/Nimbus
   ```

4. Run **Desktop macOS signing check** (`desktop-macos-signing-check.yml`, Actions, Run workflow on
   `main`). On both arches it signs, notarizes and staples the app, the `.dmg` and a headless
   `.pkg`, checks Gatekeeper accepts all three, and runs the signed CLI and gateway. Fix any failure
   before the next release tag: from then on a release depends on these secrets.
5. Delete the `.p12` from disk once the check passes.

### What changes for users

- The `.pkg`, the `.dmg` and the app open without a Gatekeeper warning; the release notes say so
  only when both macOS desktop legs notarized.
- **The first signed release costs macOS users their keychain items once more.** A keychain item is
  bound to the binary's designated requirement: ad hoc builds are matched by their exact hash, so
  every update lost them; Developer ID builds are matched by team and identifier, so from the first
  signed release on they survive every update. The Vault recovery (#2349) handles the one-time loss.
- No signing secrets at all leaves every macOS artifact unsigned (ad hoc binaries), as before.
  Any other partial set fails the job instead of shipping something half-signed:
  `APPLE_CERT_P12_BASE64` without `APPLE_TEAM_ID` (or the reverse) fails every macOS signing step;
  the certificate without `APPLE_NOTARY_ID` / `APPLE_NOTARY_PASSWORD` fails the desktop leg and the
  `.pkg` build (a signed, un-notarized app or package is blocked by Gatekeeper); and a notarization
  Apple rejects fails the job with Apple's log.

### Rotation

A Developer ID certificate lasts five years. Replace it before it expires: create the new
certificates, export a new `.p12`, set `APPLE_CERT_P12_BASE64` and `APPLE_CERT_PASSWORD`, run the
signing check. The designated requirement names the team and identifier, not the certificate, so a
renewed certificate keeps users' keychain items. A revoked certificate invalidates every release it
signed: in that case, revoke, re-issue and cut a new release at once.
