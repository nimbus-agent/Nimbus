# CI / Release Secrets

This page is the canonical inventory of every GitHub Actions secret the Nimbus
workflows consume: what each one is for, which workflow reads it, whether it is
required, and exactly how to mint and store it.

**Most secrets on this page live at repository scope**, under **repo
Settings → Secrets and variables → Actions**. `RELEASE_BOT_*`, `CLA_BOT_*` and `SONAR_TOKEN` are
organization secrets, and the `release`
[deployment environment](https://docs.github.com/actions/deployment/targeting-different-environments/using-environments-for-deployment)
holds only `TAURI_SIGNING_PRIVATE_KEY` and its password.

> **Do not move a secret onto the `release` environment without first checking
> the table below.** An environment secret is invisible to any job that does not
> declare `environment: release`, and it fails *silently* — the expression
> resolves to the empty string rather than erroring. Moving `GPG_SIGNING_SUBKEY`
> today would not break the environment-scoped `publish-release` job; it would
> break `publish-linux-repo.yml`, which signs the apt/yum repository and does
> not declare the environment.

These jobs declare `environment: release`: `release.yml`'s `build-gateway`, `build-cli`,
`build-pkg`, `publish-release` and `update-manifest`, `release-desktop.yml`'s `build-desktop` and
`publish-desktop`, `desktop-macos-signing-check.yml`'s `signing-check` and `secret-health.yml`'s `check`. The environment carries a
**deployment branch policy** admitting only `main` (for the `secret-health` cron)
and `v*` tags (for `release.yml`), so a workflow added on a feature branch cannot
deploy to it.

Which secrets could move to environment scope as the workflows stand:

| Secret | Blocked by (job with no `environment: release`) |
| --- | --- |
| `SECRET_AUDITOR_CLIENT_ID` | — read only by `secret-health:check`; **safe to move** |
| `SECRET_AUDITOR_PRIVATE_KEY` | — read only by `secret-health:check`; **safe to move** |
| `GPG_SIGNING_SUBKEY`, `GPG_PASSPHRASE` | `publish-linux-repo` (every other reader runs in `release`) |
| `UPDATER_SIGNING_KEY` | — both readers (`release:build-gateway`, `release:publish-release`) run in `release` |
| `WINGET_PAT` | `publish-package-managers:winget`, `publish-desktop-channels:winget` |
| `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD` | `release:build-msi` |
| `APPLE_*` (7) | `release:build-gateway`, `release:build-cli`, `release:build-pkg`, `release-desktop:build-desktop`, `desktop-macos-signing-check` (all in `release` since Phase 9 slice 7a) |
| `RELEASE_BOT_CLIENT_ID`, `RELEASE_BOT_PRIVATE_KEY` | `release-please`, `publish-package-managers`, `collect-changelog`, `publish-desktop-channels:cask`, `publish-linux-repo`, `org-drift-sweep` (see the note below) |

Everything not listed (`SONAR_TOKEN`, `BENCHER_API_KEY`, `NIMBUS_CHECKS_TOKEN`,
`CLA_BOT_*`, `SCORECARD_TOKEN`) is a CI secret with no release role and does
not belong on that environment.

> **Token hygiene.** The release/publish path now authenticates as the
> **Nimbus Release Bot** GitHub App for everything it can (see below) — App
> installation tokens are minted fresh per job and expire in 1 hour, so there
> is no 90-day clock to watch. `WINGET_PAT` is the one remaining human-owned
> classic PAT (it must fork an external repo the App cannot reach); prefer the
> **shortest practical expiry** and the **narrowest scope** for it and for any
> future token added here.

---

## Quick reference

| Secret | Required for | Type | Used by |
| --- | --- | --- | --- |
| `RELEASE_BOT_CLIENT_ID` | Minting Nimbus Release Bot tokens | GitHub App client ID | `release.yml`, `release-please.yml`, `publish-package-managers.yml`, `collect-changelog.yml`, `publish-linux-repo.yml`, `secret-health.yml`, `release-desktop.yml`, `publish-desktop-channels.yml`, `org-drift-sweep.yml` |
| `RELEASE_BOT_PRIVATE_KEY` | Minting Nimbus Release Bot tokens | GitHub App private key (PEM) | `release.yml`, `release-please.yml`, `publish-package-managers.yml`, `collect-changelog.yml`, `publish-linux-repo.yml`, `secret-health.yml`, `release-desktop.yml`, `publish-desktop-channels.yml`, `org-drift-sweep.yml` |
| `GPG_SIGNING_SUBKEY` | Signing Linux artifacts + `SHA256SUMS` | ASCII-armored GPG private subkey | `release.yml`, `release-desktop.yml`, `publish-linux-repo.yml` |
| `GPG_PASSPHRASE` | Unlocking the GPG subkey | String | `release.yml`, `release-desktop.yml`, `publish-linux-repo.yml` |
| `UPDATER_SIGNING_KEY` | Signing the auto-updater manifest | Ed25519 private key | `release.yml` |
| `TAURI_SIGNING_PRIVATE_KEY` (`release` environment) | Signing the desktop app's updater artifacts (Phase 9 slice 4a) | minisign private key file contents (`tauri signer generate`) | `release-desktop.yml` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (`release` environment) | Unlocking that key | String | `release-desktop.yml` |
| `WINDOWS_CERT_PFX_BASE64` | Windows code-signing the `.msi` | base64 of a `.pfx` | `release.yml` |
| `WINDOWS_CERT_PASSWORD` | `.pfx` password | String | `release.yml` |
| `APPLE_CERT_P12_BASE64` | macOS signing: binaries, `.pkg`, desktop app and `.dmg` | base64 of a `.p12` | `release.yml`, `release-desktop.yml` |
| `APPLE_CERT_PASSWORD` | `.p12` password | String | `release.yml`, `release-desktop.yml` |
| `APPLE_TEAM_ID` | macOS signing identity | Apple Team ID | `release.yml`, `release-desktop.yml` |
| `APPLE_DEVELOPER_ID_APP` | macOS app signing identity | Cert common-name | `release.yml`, `release-desktop.yml` |
| `APPLE_DEVELOPER_ID_INSTALLER` | macOS installer signing identity | Cert common-name | `release.yml` |
| `APPLE_NOTARY_ID` | Apple notarization | Apple ID e-mail | `release.yml`, `release-desktop.yml` |
| `APPLE_NOTARY_PASSWORD` | Apple notarization | App-specific password | `release.yml`, `release-desktop.yml` |
| `WINGET_PAT` | winget submission PR | **Classic** PAT — `public_repo` + `workflow` scopes | `publish-package-managers.yml`, `publish-desktop-channels.yml` |
| `VSCE_PAT` | VS Code Marketplace publish | Azure DevOps PAT — Marketplace (Manage) | `nimbus-vscode`'s `publish.yml` |
| `OVSX_PAT` | Open VSX publish | Open VSX token | `nimbus-vscode`'s `publish.yml` |
| `SONAR_TOKEN` | SonarCloud quality gate (optional) | SonarCloud token | `ci.yml`, `_test-suite.yml`, `release.yml` |
| ~~`CODECOV_TOKEN`~~ | **Retired 2026-07-21** — uploads use OIDC | — | — |
| `SCORECARD_TOKEN` | OSSF Scorecard (optional) | Fine-grained PAT — read-only | none (commented out in `scorecard.yml`) |
| `NIMBUS_CHECKS_TOKEN` | Cross-workflow check runs (optional) | Fine-grained PAT — Checks: RW | `ci.yml`, `_test-suite.yml`, `secret-health.yml` |
| `SECRET_AUDITOR_CLIENT_ID` | Minting the read-only auditor App token | GitHub App client ID | `secret-health.yml` |
| `SECRET_AUDITOR_PRIVATE_KEY` | Minting the read-only auditor App token | GitHub App private key (PEM) | `secret-health.yml` |
| `CLA_BOT_CLIENT_ID` | Minting CLA Assistant App tokens | GitHub App client ID | `cla.yml` |
| `CLA_BOT_PRIVATE_KEY` | Minting CLA Assistant App tokens | GitHub App private key (PEM) | `cla.yml` |
| `BENCHER_API_KEY` | Benchmark upload (optional) | Bencher service token | `_perf.yml`, `_perf-reference.yml` |
| `GITHUB_TOKEN` | — | **Automatic**, no action needed | all |

`GITHUB_TOKEN` is injected by Actions automatically; it is never set by hand.
Several optional secrets fall back to `github.token` when unset
(`NIMBUS_CHECKS_TOKEN`) or simply skip their step (`SONAR_TOKEN`).

> **The machine-checked inventory lives in
> [`scripts/release/credential-registry.ts`](../scripts/release/credential-registry.ts).**
> That manifest is authoritative for anything checkable — expected state,
> ownership, rotation policy, and consuming workflows — and the weekly monitor
> hard-fails on any secret in the org that is missing from it. This page carries
> the narrative: what each credential is for and how to mint it. When they
> disagree, the manifest is right.
>
> Workstation credentials are out of CI's reach entirely; see
> [`credential-hygiene.md`](./credential-hygiene.md).

---

## Release & GitHub Release publishing (`release` environment)

### Nimbus Release Bot (GitHub App) — **required to ship a release**

An org-owned **GitHub App** ("Nimbus Release Bot", installed under
`nimbus-agent`) replaces the three release-scoped PATs this section used to
document (`RELEASE_PAT`, `RELEASE_PLEASE_PAT`, `PACKAGE_MANAGER_PAT`). Every
job that used to consume one of those PATs now runs a mint step first:

```yaml
- name: Mint release-bot token
  id: app-token
  uses: actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0
  with:
    client-id: ${{ secrets.RELEASE_BOT_CLIENT_ID }}
    private-key: ${{ secrets.RELEASE_BOT_PRIVATE_KEY }}
    owner: nimbus-agent
    repositories: <only the repos this job writes>
    permission-contents: write
    # permission-pull-requests: write   # release-please.yml only
    # permission-issues: write          # release-please.yml only — `autorelease:` label flips
    # permission-workflows: write       # release-please.yml only — see below
```

> **`workflows: write` is load-bearing for tagging, which is not obvious.**
> GitHub refuses to let a GitHub App create a ref pointing at a commit whose
> `.github/workflows/**` differs from the default branch unless the App holds
> `Workflows: write` — it counts as the App "creating or updating a workflow".
> A release tag always points at the release PR's merge commit, which falls
> behind `main` as soon as any later PR touches a workflow file, so this fires
> on exactly the releases we care about. REST reports it only as an opaque
> `403 Resource not accessible by integration`; the response header
> `X-Accepted-Github-Permissions: contents=write; contents=write,workflows=write`
> is what names the real requirement. Note the App permission is **Workflows**
> ("Update GitHub Action workflow files"), *not* **Actions** ("Workflows,
> workflow runs and artifacts") — the two are easy to confuse in the App UI.
>
> The `secret-health.yml` probe therefore mints with the **superset** of every
> permission a real consumer requests. A permission the probe omits is one it
> cannot detect being revoked — the probe would stay green while releases break.

and uses `${{ steps.app-token.outputs.token }}` in place of the retired PAT.
Each minted token is an **installation access token**: scoped to exactly the
repos + permissions the `with:` block requests, and it expires in **1 hour**
— there is no 90-day expiry clock to track, unlike a PAT.

- **Two secrets**, both stored as **organization secrets**, not
  scoped to the `release` environment (`release-please.yml` and
  `publish-package-managers.yml`/`publish-linux-repo.yml` mint a token
  without declaring `environment: release`, so an environment-scoped secret
  would be invisible to them). `create-github-app-token`'s `repositories:`
  input mints tokens for any *other* installed repo too, so no
  per-repo duplicate secrets are needed:
  - `RELEASE_BOT_CLIENT_ID` — the App's client ID (`Iv23li…`). This value is
    **not sensitive** — it is readable from the public `GET /apps/{slug}` —
    and is held as a secret only for symmetry with the other App inputs and to
    keep it out of workflow diffs.
  - `RELEASE_BOT_PRIVATE_KEY` — the App's private key, PEM, generated once
    from the App's settings page. This one *is* sensitive.
- **Installed on selected repositories** (`nimbus-agent` org, *Only select
  repositories*): `Nimbus`, `homebrew-tap`, `scoop-bucket`, `linux-repo` and the satellite repos
  the workflows mint for. A token mint fails for any repo outside the selection.
- **Permissions:** `Contents`, `Pull requests`, `Issues` and `Workflows`: read and write;
  `Administration`, organization `Members` and organization `Administration`: read. No webhook.
- **Who mints it:** `release-please.yml` (contents + pull-requests: write on
  `Nimbus`, replacing the old `RELEASE_PLEASE_PAT` `token:` input),
  `release.yml` (contents: write on `Nimbus`, replacing `RELEASE_PAT` in the
  `Create GitHub Release` step), `publish-package-managers.yml` (contents:
  write on `homebrew-tap` + `scoop-bucket`, replacing `PACKAGE_MANAGER_PAT`
  for the brew/scoop pushes — **`WINGET_PAT` is untouched**, see below), and
  `publish-linux-repo.yml` (contents: write on `linux-repo`, replacing
  `PACKAGE_MANAGER_PAT` for the apt/yum repo + Pages push).
  `secret-health.yml` also mints a token (scoped to all four repos) purely as
  a weekly health probe — see
  [Release-health monitor](#release-health-monitor) below.

> **Rotation:** an App private key doesn't expire on a schedule the way a PAT
> does, but if it's ever compromised or you want to rotate it proactively:
> generate a **new** private key from the App's settings page
> (<https://github.com/organizations/nimbus-agent/settings/apps> → Nimbus
> Release Bot → Generate a private key), replace the
> **`RELEASE_BOT_PRIVATE_KEY`** organization secret with the new PEM, then revoke the
> old key from the same page. No `RELEASE_BOT_CLIENT_ID` change is needed — the
> client ID is stable across key rotations.

### `GPG_SIGNING_SUBKEY` + `GPG_PASSPHRASE` — required for Linux signing

Signs the Linux installers and the aggregate `SHA256SUMS`. The public half lives
at `docs/release/SIGNING-KEY.asc`; details in
[`docs/release/signing-keys.md`](./release/signing-keys.md).

- `GPG_SIGNING_SUBKEY`: the **ASCII-armored private subkey**, exported with
  `gpg --armor --export-secret-subkeys <KEYID>!`. Paste the full
  `-----BEGIN PGP PRIVATE KEY BLOCK-----` … block. This export does not contain
  the primary key's private half, which is kept offline
  ([`signing-keys.md`](./release/signing-keys.md#release-signing-key)).
- `GPG_PASSPHRASE`: the passphrase that unlocks that subkey.

### `UPDATER_SIGNING_KEY` — required for the auto-updater

Ed25519 private key used by `scripts/sign-ed25519.ts` to sign release artifacts
and the update manifest the desktop/headless updater verifies. Generate with the
repo's keygen helper and paste the private-key body.

### `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — the desktop updater key

The first secrets set in the `release` **environment** rather than the repository, read only by
`release-desktop.yml`'s **Sign the updater artifact** step. Every installed desktop app pins the
matching public key, so this key is never rotated on a calendar and must be backed up offline. The
procedure, and what losing or leaking it means, is [`release/desktop-updater-key.md`](./release/desktop-updater-key.md).
`scripts/release/credential-registry.ts` lists them as `optional` repository-scope entries: its monitor
lists repository secrets, where these are legitimately absent; the sign step fails the build without them.

### Windows code-signing — `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`

`WINDOWS_CERT_PFX_BASE64` is the code-signing certificate exported as a `.pfx`
and base64-encoded (`base64 -w0 cert.pfx`); `WINDOWS_CERT_PASSWORD` is its
export password. Consumed by `scripts/sign/sign-windows.ps1`.

### macOS code-signing & notarization — `APPLE_*`

Seven `release`-environment secrets feed every macOS signing step (Phase 9 slice 7a: the headless binaries and dylibs, the `.pkg`, the desktop app and its `.dmg`; setup and what changes for users: [`release/signing-keys.md` § macOS Developer ID](./release/signing-keys.md#macos-developer-id)):

- `APPLE_CERT_P12_BASE64` — Developer ID certs exported as a `.p12`, base64-encoded.
- `APPLE_CERT_PASSWORD` — the `.p12` export password.
- `APPLE_TEAM_ID` — your 10-character Apple Developer Team ID.
- `APPLE_DEVELOPER_ID_APP` — `Developer ID Application: … (TEAMID)` common name.
- `APPLE_DEVELOPER_ID_INSTALLER` — `Developer ID Installer: … (TEAMID)` common name.
- `APPLE_NOTARY_ID` — the Apple ID e-mail used for notarization.
- `APPLE_NOTARY_PASSWORD` — an **app-specific password** for that Apple ID
  (<https://account.apple.com> → Sign-In and Security → App-Specific Passwords).

---

## Package-manager channels (`publish-package-managers.yml`)

### Nix flake release PR — Nimbus Release Bot

`publish-package-managers.yml`'s `nix` job (Phase 9 slice 7c-2) mints a token scoped to the
`Nimbus` repository only (`Contents` and `Pull requests: write`), creates `release-bot/nix-<ver>`
from `main`, writes `nix/release.json` there with a signed `createCommitOnBranch` commit, opens a PR
and sets auto-merge. It runs only for the latest stable release, after `verify-sums-gpg.sh` checked
`SHA256SUMS.asc` against the committed key and the flake built and ran with the new file. No new
secret.

### Homebrew tap + Scoop bucket — Nimbus Release Bot

Publishes the updated formula/manifest to `nimbus-agent/homebrew-tap` and
`nimbus-agent/scoop-bucket`. Both repos are installed targets of the Nimbus
Release Bot App (see above); the job mints a token scoped to both with
`Contents: Read and write` and uses it in place of the retired
`PACKAGE_MANAGER_PAT`.

Those two commits are created through the GraphQL `createCommitOnBranch`
mutation (`scripts/release/signed-commit.ts`), **not** `git push`. A commit
pushed with an App installation token is unsigned
(`verification.verified = false`) — indistinguishable from one an attacker
holding a leaked token would produce, on the exact repos `brew install` and
`scoop install` read. `createCommitOnBranch` has GitHub build and sign the
commit server-side, so it lands **Verified**, which is the prerequisite for
adding `required_signatures` to those two repos' rulesets.

The publish **asserts** that rather than assuming it: the mutation selects the
created commit's `signature { isValid state wasSignedByGitHub }`, and the step
fails (non-zero, with an `::error::` annotation) unless GitHub answers
`isValid: true` + `state: VALID`. A null signature — what GitHub returns for an
unsigned commit — is a failure, not a shrug. So "the last publish was green"
means "the last publish produced a Verified commit", which is exactly the
precondition `required_signatures` needs. **Do not enable
`required_signatures` on these two rulesets until a real release has run this
step green**; the assertion proves the mechanism, but only an actual publish
proves it against the live API.

`publish-linux-repo.yml`'s Git mode deliberately still uses `git push`: the mutation
carries the whole commit as one base64 request body, which cannot fit a
`.deb` + `.rpm` publish. **Do not add `required_signatures` to the
`linux-repo` ruleset** while Git mode can run — it would break the next apt/yum publish.

### linux-repo deploy

`publish-linux-repo.yml` has two modes, chosen by the `Nimbus` repo variable
`NIMBUS_LINUX_REPO_DEPLOY`. Unset or `git` commits the packages to `linux-repo` and its legacy
Pages build serves them. `actions` builds the tree from release assets, attaches it as `site.tar`
to a `site-<version>-<run>-<attempt>` prerelease on `linux-repo`, and sends a `deploy-site`
`repository_dispatch`. `linux-repo`'s own `deploy-site.yml` then serves it with a custom Actions
deploy, and the publish job reads the served `site-id.txt` until it names that release. A version
would not do: the switch itself and any re-publish find it already served. Both modes publish
the same URLs and the same signed metadata, so users with the repo configured notice neither.

`actions` mode needs no new credential: release create, release delete and `dispatches` are all
under the `Contents: write` the Release Bot already has, and `deploy-site.yml` uses only its own
`GITHUB_TOKEN`. Anyone who can write to `linux-repo` can deploy the site in either mode. The last
three `site-*` releases are kept. `README.md`, `LICENSE` and `.nojekyll` are served only in Git mode.

In `actions` mode `linux-repo`'s `main` does not move on a release, so to see what users get, read
the site rather than the branch: `audit:release-staleness` reads the served `Packages` index, which
is right in both modes.

The job runs `linux-repo-config.ts` from the released tag's tree, so `actions` mode works only for a
tag that already contains `--stage-yum-rpms`. An older tag fails at that step, loudly, before
anything is handed off. To serve an older tree, use the rollback below rather than re-publishing.

**To switch to `actions`**, with no release running, once the latest release contains that flag:

1. Add `deploy-site.yml` to `linux-repo`'s `main`. `github-pages` already allows `main`.
2. `gh workflow disable publish-linux-repo.yml --repo nimbus-agent/Nimbus`
3. `gh api -X PUT repos/nimbus-agent/linux-repo/pages -f build_type=workflow`. The old site stays
   up until the first deploy.
4. `gh variable set NIMBUS_LINUX_REPO_DEPLOY --repo nimbus-agent/Nimbus --body actions`
5. `gh workflow enable publish-linux-repo.yml --repo nimbus-agent/Nimbus`
6. `gh workflow run publish-linux-repo.yml --repo nimbus-agent/Nimbus -f tag_name=<latest tag>`

**To roll back to an earlier tree** while staying in `actions` mode:
`gh workflow run deploy-site.yml --repo nimbus-agent/linux-repo -f site_tag=<site tag>`.

**To go back to `git`:**

1. `gh variable delete NIMBUS_LINUX_REPO_DEPLOY --repo nimbus-agent/Nimbus`
2. `gh api -X PUT repos/nimbus-agent/linux-repo/pages -f build_type=legacy -f 'source[branch]=main' -f 'source[path]=/'`
3. `gh api -X POST repos/nimbus-agent/linux-repo/pages/builds`. **Switching alone does not rebuild:**
   measured on a scratch repo, the Actions content stayed live until this call, then the branch's
   content returned in about 30 s. No request failed at any point.
4. `gh workflow run publish-linux-repo.yml --repo nimbus-agent/Nimbus -f tag_name=<latest tag>`.
   The branch holds only what Git mode last pushed, and an RPM or `.deb` over 100 MiB will fail here.

### `WINGET_PAT` — winget submission — **stays a classic PAT, on purpose**

`wingetcreate` must **fork `microsoft/winget-pkgs`** (owned by Microsoft, not
`nimbus-agent`), push to that fork, and open a cross-repo PR against it. A
GitHub App installed on the `nimbus-agent` org can only mint tokens for repos
*inside* that org's installation — it has no way to authenticate against an
external org's repo or fork it. So this one credential cannot be migrated to
the App and remains a **classic** PAT with the **`public_repo`** *and*
**`workflow`** scopes (<https://github.com/settings/tokens/new>). This is a
deliberate, documented exception, not an oversight.

**What GitHub actually issues.** Ticking `workflow` in the classic-PAT UI pulls
in the whole `repo` group, so `public_repo` + `workflow` is **not an obtainable
combination** — every real `WINGET_PAT` reports `repo, workflow`. That is the
narrowest shape available for this job, not an over-selection, and
`check-secret-health.ts` accepts it (`repo` subsumes `public_repo`). It does
mean the token grants full control of every private repo its owner can reach,
for a job that only ever touches public ones. The scope can't be narrowed; the
only lever is **whose account it is** — a dedicated machine account reaches
nothing private of yours. See the options discussion below.

**Both scopes are load-bearing.** Before submitting, `wingetcreate` syncs its
fork of `winget-pkgs` with upstream, and GitHub refuses any token-attributed
write that creates or updates files under `.github/workflows/` unless the token
carries `workflow`. `winget-pkgs` commits workflow files regularly, so a
`public_repo`-only PAT probes healthy and publishes fine — right up until the
first upstream workflow commit, after which **every** release fails with
`wingetcreate`'s opaque

```text
The forked repository could not be synced with the upstream commits. Sync your fork manually and try again.
```

**Check a candidate token before storing it** — `pwsh
scripts/release/check-winget-pat.ps1` (prompts for the token without echoing it,
reads `$env:WINGET_PAT` if set). It reports the granted scopes, names the missing
one, and compares the submission fork against upstream; `-Sync` additionally
performs the fork sync, which is both the operation that fails without `workflow`
and the manual remediation after it has failed. Read-only otherwise.

That is precisely what happened on 2026-08-04: upstream added
`.github/workflows/missing-dependency-assist.lock.yml` hours after the v1.19.1
publish, and the winget manifest then sat at 1.19.1 through v1.26.0 while
brew/scoop stayed current. `check-secret-health.ts` now requires **both**
scopes, so a partial grant reports `insufficient` instead of `ok`.

---

### Desktop cask + desktop winget (`publish-desktop-channels.yml`)

Phase 9 slice 7c-1. No new secret. The `cask` job mints a Release Bot token scoped to
`homebrew-tap` alone (`Contents: Read and write`) and commits `Casks/nimbus-desktop.rb`. The
`winget` job submits `NimbusAgent.NimbusDesktop` with the same `WINGET_PAT` as the headless
package, after the same fork sync (`scripts/release/winget-sync-fork.ps1`), so a PAT missing the
`workflow` scope fails both jobs with the same message.

## VS Code extension (`publish.yml` in `nimbus-vscode`, `release` environment)

- `VSCE_PAT` — Azure DevOps Personal Access Token for the `nimbus-agent`
  publisher with the **Marketplace → Manage** scope
  (<https://dev.azure.com> → User settings → Personal access tokens).
- `OVSX_PAT` — Open VSX Registry token for the `nimbus-agent` namespace
  (<https://open-vsx.org/user-settings/tokens>).

Neither touches the GitHub repo.

---

## npm packages

`@nimbus-dev/sdk` and `@nimbus-dev/client` are no longer published from this
monorepo — both were extracted to their own standalone repos
([nimbus-agent/nimbus-sdk](https://github.com/nimbus-agent/nimbus-sdk),
[nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client))
and each publishes to npm via release-please + an OIDC trusted publisher —
no `NPM_TOKEN` involved, here or there.

### npm provenance verification

Both `@nimbus-dev/sdk` and `@nimbus-dev/client` publish via OIDC trusted
publishing and carry two attestations: the npm publish attestation and a
SLSA provenance predicate naming the source repo, workflow, and commit.

Publishing access on both packages is set to **require two-factor
authentication and disallow tokens**, so no automation or token-based publish
is possible — CI's only path to publish is OIDC, and a leaked token cannot
publish either. This does **not** mean only OIDC can publish, full stop: an
interactive maintainer authenticating with a One-Time Password can still
publish by hand from their own machine — the setting removes token-based
publishing, not human publishing. `NPM_TOKEN` was revoked and deleted on
2026-07-19; the weekly secret-health run asserts it stays absent.

Verify a published version yourself:

```bash
# `npm audit signatures` audits the tree it runs in, so install the package
# under test into a clean directory first — running it inside a checkout would
# audit that project's dependencies instead of the published tarball.
tmp="$(mktemp -d)" && cd "$tmp" && npm init -y >/dev/null
npm install @nimbus-dev/sdk@1.3.0 --no-audit --no-fund
npm audit signatures                       # registry signature verification

curl -s "https://registry.npmjs.org/-/npm/v1/attestations/@nimbus-dev/sdk@1.3.0" \
  | jq -r '.attestations[].predicateType'  # expect both predicates
```

This gate is live in both satellite release workflows as of 2026-07-20
(`nimbus-sdk` [#12](https://github.com/nimbus-agent/nimbus-sdk/pull/12),
`nimbus-client` [#5](https://github.com/nimbus-agent/nimbus-client/pull/5)): a
pre-publish preflight asserts OIDC is available and npm meets the 11.5.1 floor,
and two post-publish steps fail the release if the published tarball's registry
signature does not verify, or if provenance is missing or names the wrong
source. Both packages have published releases
since then.

### Publish PATs that cannot yet be retired

| Secret | Repo | Owner | Notes |
| --- | --- | --- | --- |
| `VSCE_PAT` | `nimbus-vscode` | @AsafGolombek | Azure DevOps PAT, **org-scoped to `asafgolombek`** (confirmed in the ADO portal 2026-07-22, nimbus-vscode#34) — the 2026-12-01 *global*-PAT decommission does **not** apply, and no Entra/OIDC migration is needed. ⚠️ The binding date is the token's **own expiry, 2027-12-20** (regenerated 2026-12-20; previously 2026-12-15): publishing breaks then unless it is regenerated, which is routine because it is org-scoped. Stored as a **repository** secret — the `release` environment holds none. Marketplace trusted publishing is unshipped (microsoft/vsmarketplace#1422). |
| `OVSX_PAT` | `nimbus-vscode` | @AsafGolombek | Open VSX token. **Retireable once open-vsx.org upgrades** (re-checked 2026-09-12): Trusted Publishing landed in server v1.2.0 (eclipse-openvsx/openvsx#1534, COMPLETED 2026-08-21) and in `ovsx` CLI v1.2.0, and `https://open-vsx.org/api/version` reports `v1.5.0-ef.1` on 2026-12-28, so the trigger has fired. Migration steps: `docs/credential-hygiene.md`. Rotation on the 180-day age policy until then. |

Both are probed weekly for liveness by `nimbus-vscode`'s own `secret-health.yml`
([PR #35](https://github.com/nimbus-agent/nimbus-vscode/pull/35), merged
2026-07-20), which runs Mondays 09:00 UTC and files a labelled issue when either
PAT reports `dead` (rotate it) or `not-configured` (provision it — do not rotate
a credential that does not exist). The secrets stay in `nimbus-vscode`; copying
them here to centralise monitoring would spread credentials to save a workflow
file.

---

## CI quality, coverage & supply-chain (mostly optional)

- `SONAR_TOKEN` — SonarCloud analysis token. When unset the SonarQube step is
  silently skipped. Generate under your SonarCloud account → Security.
- **`CODECOV_TOKEN` — retired 2026-07-21, do not re-add.** Codecov uploads
  authenticate via **OIDC** (`use_oidc: true` in `_test-suite.yml`, with
  `id-token: write` granted by the calling workflow). The old `token:` input was
  inert: `_test-suite.yml` is a reusable workflow, and GitHub passes only the
  secrets named in its `secrets:` contract — which lists `SONAR_TOKEN` alone — so
  `secrets.CODECOV_TOKEN` resolved to an empty string there and never reached the
  action. Fork PRs use Codecov's tokenless path and are likewise unaffected.
- `SCORECARD_TOKEN` — read-only fine-grained PAT for the OSSF Scorecard workflow to read
  branch-protection metadata; its `repo_token` line is commented out today.
- `NIMBUS_CHECKS_TOKEN` — optional fine-grained PAT with **Checks: Read and
  write**, so one workflow can publish check runs attributed to another. Falls
  back to `github.token` when unset.

---

## Verifying after a change

After rotating or adding a secret, re-run the affected workflow from the Actions
tab (**Re-run failed jobs** for a failed release). For the release path
specifically:

- The **`Mint release-bot token`** step itself is the guard for
  `RELEASE_BOT_CLIENT_ID` / `RELEASE_BOT_PRIVATE_KEY` — it fails fast if either
  secret is missing, the App isn't installed on the target repo, or the
  requested permission exceeds what the App grants, so there's no separate
  "Require …" step to check.
- The **`Require WINGET_PAT`** guard step still fails fast with an actionable
  message when that secret is missing, so a green guard step confirms the
  PAT is at least present (it does not prove the token is unexpired — a
  valid-but-expired token still passes the guard and fails later at the
  API call).
- The **`Sync the winget-pkgs fork with upstream`** step that follows it does
  reach the API, so it *is* an authentication check: a revoked/expired PAT and
  a fork the token may not sync both fail there, each with a message naming
  the cause. A missing fork is deliberately **not** a failure — the first-ever
  submission has none yet.

---

## Release-health monitor

Two independent mechanisms watch the release pipeline's credential and asset
health so a broken release doesn't sit undiscovered until the next tag push:

### `secret-health.yml` — proactive credential/cert audit

Runs on a **weekly cron** (`0 9 * * 1`, Mondays 09:00 UTC) and is also
`workflow_dispatch`-able with a `threshold_days` input (default `21`) that
controls how far ahead of expiry a certificate is flagged. It checks:

- **Nimbus Release Bot App-health check**: the workflow itself mints an App
  token (`Mint release-bot token (health probe)` step, `continue-on-error:
  true`) scoped to **all four** installed repos (`Nimbus`, `homebrew-tap`,
  `scoop-bucket`, `linux-repo`) with write on `Contents`, `Pull requests`,
  `Issues` and `Workflows` — a superset of what the individual
  release jobs request, so a downgrade of any of them on any repo is
  caught. Its outcome is passed to the script as `APP_MINT_STATUS`,
  which classifies anything other than a clean mint (`failure`, `skipped`, or
  unset) as `dead` so a missing secret, an uninstalled App, or a downgraded
  permission all alert. This deliberately reuses `actions/create-github-app-token`
  rather than reimplementing RS256 JWT signing in the script, and it
  dogfoods the exact mint path the release pipeline depends on.
- **Three remaining PATs**: `WINGET_PAT`, `NIMBUS_CHECKS_TOKEN` (falls back to
  `github.token` when unset), and `SCORECARD_TOKEN` (unset — the Scorecard
  job falls back to `github.token`) — each probed live against the GitHub API
  for basic validity/permissions.
- **Three certificate/signing-credential pairs**: the GPG signing subkey
  (`GPG_SIGNING_SUBKEY` + `GPG_PASSPHRASE`), the Windows code-signing cert
  (`WINDOWS_CERT_PFX_BASE64` + `WINDOWS_CERT_PASSWORD`), and the Apple
  Developer ID cert (`APPLE_CERT_P12_BASE64` + `APPLE_CERT_PASSWORD`) —
  decoded and checked for upcoming expiry against `threshold_days`.
- **Two npm provenance probes**: `@nimbus-dev/sdk` and `@nimbus-dev/client`,
  each resolved to its latest published version and checked via the
  `verify-npm-provenance` composite action in monitor mode — confirming the
  publish attestation + SLSA provenance predicate are present and name the
  expected source repo/workflow. A version-resolution failure for either
  package degrades that package's row to `indeterminate` rather than aborting
  the job or blanking the other package's probe (see the `versions` step
  comment in the workflow).
- **The `NPM_TOKEN` absence guard**: asserts the secret name stays absent (revoked
  and deleted 2026-07-19) — a listed name is `present`,
  a hard failure, since publishing is meant to be OIDC-only.

> **Caveat — a green probe is not the same as "the real job will work."** A
> live probe only proves the credential authenticates and has *some*
> permission; the App-health check narrows this gap by minting with the same
> repo set + permissions the release jobs use, but it still doesn't run the
> actual publish steps. Treat a green run as "not yet broken," not as a
> release dry-run.

Findings are filed as a single, de-duped **`release-health`** GitHub issue
(opened or updated in place per run, not re-created every week) — see
`scripts/release/open-health-issue.ts`.

#### Two failures that must never be confused: *rejected* vs *dated*

A credential can be in trouble in two unrelated ways, and the remedy, the
urgency, and the evidence differ:

| | **Rejected** | **Dated** |
| --- | --- | --- |
| statuses | `dead`, `insufficient`, `expired`, `missing-provenance`, `source-mismatch` | `deadline-approaching`, `deadline-critical`, `expiring`, `stale` |
| evidence | a **live probe** came back bad, just now | a **date** in `scripts/release/credential-registry.ts` |
| is anything broken? | yes, already | not yet |
| exits non-zero? | always | only `deadline-critical` / `expired` |

The issue body is therefore **sectioned, not one flat table**: a
`## ❌ BROKEN` section, a `## 🟡 SCHEDULED` section, and a collapsed
`## ✅ Healthy` section, with a headline count above all three. This is not
cosmetic. A `deadline-approaching` row keeps the `release-health` issue open for
up to 76 consecutive days; in a flat 45-row table a credential that died
overnight would arrive as one more row among forty-five, one word different in
the status column. Under sections it appears beneath a heading that was empty,
and an approaching expiry can never appear there. The run's GitHub Actions
annotations carry the same split: `::warning::` for dated rows, `::error::` for
rejected ones.

**Escalation.** A hard deadline enters the body as `deadline-approaching` at
`HARD_DEADLINE_LEAD_DAYS` (90) — a warning, the job stays green — and becomes
`deadline-critical`, a hard failure, at `HARD_DEADLINE_CRITICAL_DAYS` (**14**).
14 days is two weekly cron runs, so one lost or evicted scheduled run still
leaves an alarm while the credential is alive; 7 would leave only one, and 21
would buy a third run at the price of a third week of standing red.

**Responding to an alert** — the fix depends on which kind of row fired,
"rotate" is only correct for the first:

- **A `dead`/`insufficient`/`expiring`/`expired` PAT or cert row** (App-health,
  the three PATs, the three cert pairs): rotate the flagged secret using the
  per-secret runbook earlier in this document, confirm the new value is
  stored under the correct scope (repo secret vs. the `release` environment).
- **A `deadline-approaching` row**: nothing is broken and nothing authenticates
  any worse than last week. Schedule the replacement — the row names the date
  and the day it escalates. **Do not** treat it as a rotation emergency, and do
  not silence it; it is the only lead time this monitor can give for a credential
  whose expiry the API does not expose.
- **A `deadline-critical` row**: the same credential, now inside the replacement
  window. Replace it this week; the job is red until the registry entry's
  `hardDeadline` is updated to the new expiry.
- **A `missing-provenance` or `source-mismatch` provenance row**: this is not
  a credential problem, so there is nothing to rotate. Either unpublish the
  affected version within npm's 72-hour unpublish window, or once that window
  has passed, deprecate it (`npm deprecate <pkg>@<version> "<reason>"`) and
  publish a corrected version with OIDC provenance intact.
- **An `NPM_TOKEN=present` row**: someone re-created the secret. Delete it
  (repo Settings → Secrets and variables → Actions) — do not rotate it;
  publishing is meant to be OIDC-only and the secret should not exist at all.

Then close the `release-health` issue (or just re-run `secret-health.yml` via
`workflow_dispatch` — a clean run auto-resolves it on the next scheduled
pass).

### `release.yml` — reactive asset gate + failure alert

Two additional checks live directly in the release pipeline, both wired in
`.github/workflows/release.yml`:

- **Asset-verify step** (`Verify release assets are complete`, in
  `publish-release`, immediately after `Create GitHub Release`): runs
  `scripts/release/verify-release-assets.ts` against the just-published
  GitHub Release to confirm every expected artifact (binaries, installers,
  archives, SBOM, `SHA256SUMS` + signature) actually landed. This step reads
  the release via `github.token`, so `publish-release` stays `contents: read`
  — no elevated permission is added for the check itself.
- **`alert-on-failure` job**: a separate top-level job that `needs` the build
  - publish jobs and runs only `if: failure()` (never `always()` — a fully
  green release must not open an issue). On trigger it files/updates the same
  de-duped `release-health` issue via `scripts/release/open-health-issue.ts`,
  linking back to the failed run.

Local dry-run aliases: `bun run release:verify-assets` and
`bun run release:secret-health` (see `package.json`) let you exercise either
script by hand with the right env vars set locally, without waiting for the
scheduled/tag-triggered workflow.

---

## GitHub App setup + migration runbook

The four release/publish workflows and the secret-health monitor already
contain the mint steps and reference `RELEASE_BOT_CLIENT_ID` /
`RELEASE_BOT_PRIVATE_KEY` — that part ships in code. What code **cannot** do
is create the App itself or grant it org-admin-gated access; the following
steps are **human-only**, done once, by someone with `nimbus-agent`
org-admin rights:

1. **Create the App.** `nimbus-agent` org → Settings → Developer settings →
   GitHub Apps → New GitHub App. Name it **Nimbus Release Bot**.
2. **Set permissions:** `Contents`, `Pull requests`, `Issues` and `Workflows` read and write;
   `Administration`, organization `Members` and organization `Administration` read. Set **no**
   webhook.
3. **Install the App** on `nimbus-agent`, *Only select repositories* →
   `Nimbus`, `homebrew-tap`, `scoop-bucket`, `linux-repo`, which the release/publish
   pipeline writes to, plus the satellite repos the org drift sweep reads.
4. **Generate a private key** from the App's settings page, then add it and
   the client ID as two **organization secrets** visible to `Nimbus` (not
   environment-scoped — see the note above):
   - `RELEASE_BOT_CLIENT_ID`
   - `RELEASE_BOT_PRIVATE_KEY` (the full PEM block)
5. **Allow-list the mint action.** `Nimbus` requires SHA-pinned third-party
   actions, so add
   `actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e`
   (`v3.5.0`) to the org's (or repo's) allowed-actions list, or the mint step
   fails closed with an "action not allowed" error before ever reaching the
   App.
6. **Grant the App push access on protected branches, if any.**
   `homebrew-tap`, `scoop-bucket`, and `linux-repo` all receive direct
   commits from the publish workflows (not PRs). If any of those repos'
   default branches has branch protection that requires PRs or restricts
   which actors can push, add the Nimbus Release Bot App to that branch's
   bypass/allowlist. `Nimbus` itself needs no change here — release-please
   opens a PR and `release.yml` only pushes a tag, neither of which is a
   protected-branch commit.
7. **Confirm Actions are enabled** on all four target repos so that an
   App-token-pushed tag actually triggers `release.yml`. This matters because
   App-minted tokens (unlike the default `github.token`) *do* trigger
   downstream workflow runs on push — that's part of why the App is used for
   release-please in the first place — but it only works if Actions isn't
   disabled on the receiving repo. Validate this live on the first real
   release after cutover.
8. **After the first green release, delete the three retired PAT secrets** —
   `RELEASE_PAT`, `RELEASE_PLEASE_PAT`, `PACKAGE_MANAGER_PAT`. Do this only
   once a full release has gone out end-to-end on the App wiring; keeping the
   PATs around until then is a deliberate break-glass window — if the App
   wiring has a problem, reverting the wiring PR falls back to a pipeline
   that still has working PATs, with no secret to re-create under time
   pressure.

**Optional, deferred:** setting the publish jobs' git author identity to the
bot (`<app-id>+<app-slug>[bot]@users.noreply.github.com`) is cosmetic —
commits pushed with an App token show as **Unverified** either way (the same
as today's PAT-pushed commits), and the App's slug isn't known until step 1
is done. Not required for the migration to be complete.
