# Hosting an extension registry

A Nimbus extension registry is a folder of signed static files (see [architecture.md](./architecture.md#extension-marketplace--tauri-ui)). This page covers the one hosting shape Nimbus automates: a **public GitHub repository** whose CI validates publish pull requests and signs the index. The first registry, `nimbus-agent/extensions`, is the worked example. For offline or self-hosted registries, `nimbus registry maintain init|add|remove` in [cli-reference.md](./cli-reference.md#nimbus-registry-maintain-initaddremoverevoke-keytakedownset-report-urlset-liveness-key) is all you need.

## What you get

- `main` holds sources: `extensions/<id>/<version>/{manifest.json,package.tgz,publish-request.json}`, publishers' signed key statements under `statements/<statement id>.json` (a `key.rotate` or `key.revoke` sent with `nimbus extension publish --statement`; the sign run admits them into the index, and one never leaves it once signed), maintainers' block requests under `trust-requests/<name>.json` (an unsigned `key.revoke` or `extension.takedown` written by `nimbus registry maintain revoke-key|takedown --github <clone>`; the sign run signs it with the root key, once), the rules in `nimbus-registry.json`, and three workflows. It never holds a signed `index.json`. The first sign run also sets the index's `reportUrl` to this repository's issue form, where `nimbus extension report` sends users.
- `gh-pages` holds the published site: the signed `index.json` and the files it references. Only the sign workflow writes it.
- **Registry check** runs on every pull request to `main` with a read-only token and no secrets. It starts the server of any new version that is not a starter pack, to list its tools, and runs the version's eval suites when it has `evals/` (see [Eval scores](#eval-scores)). It is a reviewer aid.
- **Registry liveness** runs every Monday (and by hand). Its `check` job holds no secret and runs extension code; its `sign` job holds only the liveness key, runs no extension code, and writes only `liveness.json` to `gh-pages` (see [Liveness checks](#liveness-checks)). A registry whose index names no liveness key publishes no checks.
- **Registry sign** runs after a merge (or by hand): a `score` job with no secrets does the same two runs for the unsigned versions, then the `sign` job runs behind the `registry-signing` environment's required reviewers, with the root key. It is the security boundary.

## Owner steps

Step 1 prints these steps (numbered there from "Make sure the repository is public") with your folder and key paths filled in; replace `<owner>/<repo>` in them with your repository. Below, `nimbus-agent/extensions` is the example.

1. **Scaffold.** `nimbus registry maintain init ./extensions --github`. This writes the repository folder (with `registry-liveness.yml` beside the check and sign workflows), a sibling `./extensions-site` for `gh-pages`, and a root key at `~/.nimbus/registry-key`. The site folder holds the signed empty `index.json`, a copy of `nimbus-registry.json`, an empty `.nojekyll` (so GitHub Pages' Jekyll does not drop paths that start with `_` or `.`) and a `.gitattributes` of `* -text` (so git never rewrites the line endings of signed bytes); every sign run builds on the previous site tree and keeps both. It also generates a second key, the liveness key, at `~/.nimbus/registry-liveness-key` (`--liveness-key <path>` changes it), writes its public half into the signed index as `livenessKey`, and writes `registry-liveness.yml`, the third workflow. It prints both fingerprints and the steps below with your paths filled in; it never prints either key. Nothing is pushed. The workflows reference the registry action pinned to the commit your CLI was built from; a development build needs `--action-ref <40-hex>`.
2. **Make the repository public.** The check job and the sign workflow's score job fetch `gh-pages` and `main` without credentials; in a private repository the score job fails, and a failed score job skips every sign run.
3. **Push the site.** Push `./extensions-site` as the `gh-pages` branch of `nimbus-agent/extensions`. Do not push `main` yet.
4. **Create the `registry-signing` environment** (Settings, Environments) and add **required reviewers**. Under **Deployment branches and tags**, choose **Selected branches** and allow only `main` (or your `--default-branch`). The sign workflow can also be started by hand (`workflow_dispatch`) from any branch, and that branch's own copy of the workflow would then be the one offered the key; the branch rule stops that run at the environment, without depending on the reviewer spotting a changed workflow.
5. **Store the root key as a secret of that environment.** The `--env` flag matters: a repository-level secret is not gated by the reviewers.

   ```bash
   gh secret set NIMBUS_REGISTRY_ROOT_KEY --env registry-signing --repo nimbus-agent/extensions < '/home/me/.nimbus/registry-key'
   ```

   ```powershell
   Get-Content -Raw 'C:\Users\me\.nimbus\registry-key' | gh secret set NIMBUS_REGISTRY_ROOT_KEY --env registry-signing --repo nimbus-agent/extensions
   ```

   On Windows the CLI sets no ACL on the key file; it inherits its folder's permissions. Keep it under your user profile and never on a shared or synced path.
6. **Serve `gh-pages` with GitHub Pages** (Settings, Pages, branch `gh-pages`). Clients add the registry at the Pages URL with `nimbus registry add`.
7. **Protect `gh-pages` against force-push and deletion**, without requiring pull requests, reviews or status checks, so the sign workflow's `GITHUB_TOKEN` push still lands.
8. **Create the `registry-liveness` environment** with no required reviewers, and under **Deployment branches and tags** allow only `main` (or your `--default-branch`). It has no reviewers because a leaked liveness key can only publish false dated check lines: it cannot sign the index, and the client treats the lines as evidence only (I51). Store the liveness key (by default `~/.nimbus/registry-liveness-key`, written by step 1) as a secret of that environment:

   ```bash
   gh secret set NIMBUS_REGISTRY_LIVENESS_KEY --env registry-liveness --repo nimbus-agent/extensions < '/home/me/.nimbus/registry-liveness-key'
   ```

   ```powershell
   Get-Content -Raw 'C:\Users\me\.nimbus\registry-liveness-key' | gh secret set NIMBUS_REGISTRY_LIVENESS_KEY --env registry-liveness --repo nimbus-agent/extensions
   ```

   The liveness key file must stay outside both registry folders and must not be the root key file; `init` refuses either.
9. **Only now push `main`.** Push `./extensions` as `main`. The push starts the first **Registry sign** run, which needs the environment and its secret: pushed before steps 4 and 5, that run fails, and GitHub creates `registry-signing` itself, with no required reviewers.
10. **Protect `main`:** require pull requests. If you used `--default-branch`, push and protect that branch instead; all three workflows follow it. If the repository was empty when you pushed `gh-pages` in step 3, GitHub made `gh-pages` its default branch: set the default branch back to `main` (Settings, General) so pull requests and forks target it.

## Approving a signing run

After a merge, the **Registry sign** run waits in the `registry-signing` environment. A reviewer opens the run and checks:

- the workflow file it runs is the one expected. A publish pull request can edit the sign workflow file (`registry-sign.yml`), and the required approval is what stops a changed copy from using the key;
- the versions it will add are the ones that were reviewed and merged.

Then they approve. The run re-validates every unsigned version, skips and names any that fail (fix the directory and a later run signs it), signs the rest at `sequence + 1` and pushes `gh-pages`. Each skipped version also gets a `::warning::` annotation and a line in the run summary. The run refuses outright, signing and pushing nothing, if the `gh-pages` index does not verify against its own root key, if the `root-key` secret is not that index's root key, if `main` has no `nimbus-registry.json` or its copy loosens the one `gh-pages` last used (`requirePublisherNamespace` true to false), or if an already-signed version's `manifest.json` or `package.tgz` changed or was deleted on `main`. Runs are serialised (`concurrency: registry-sign`).

**Build provenance (optional).** For a version whose manifest declares `repository` (`owner/repo`), the sign run also runs `gh attestation verify` over the package and, when a SLSA build-provenance attestation from that repository verifies, records it in the version entry (repository, commit, workflow, runner); clients then show "Provenance verified by <registry>". A failure is a warning and the version is signed anyway. The sign workflow `init --github` writes passes `github-token: ${{ github.token }}` for this. The check workflow passes no token: it runs extension code (below), so provenance is left to the sign run. Since 2026-11-18 the sign run also publishes that attestation's Sigstore bundle as `extensions/<id>/<version>/provenance.json` on `gh-pages`, pinned by `provenance.bundle` and `provenance.bundleSha256` in the signed entry, and a Nimbus client re-verifies it offline at install time against the Sigstore roots baked into its release; the result changes only the provenance line of the approval. Versions signed before then have no bundle and read as before. Like every signed file, never edit `provenance.json` by hand: a changed file no longer matches the index and reads "not re-verified".

## Eval scores

A version whose package holds `evals/` gets a quality score, measured by the registry and signed into the index; clients show `quality N/100 (measured by <registry>)`. Extension code runs only in jobs that hold no secret:

- the sign workflow's **`score` job** starts the server of every unsigned version that is not a starter pack and runs the eval suites of those with `evals/`, in the platform sandbox (bubblewrap, no network; on a release that carries no sandbox helper the job log shows `sandbox: degraded mode (no per-host network gating)`, which is harmless: evals run with no network, so per-host gating never applies) with the `nimbus-gateway-linux-x64` of the pinned Nimbus release, checked against that release's `SHA256SUMS`. It has a read-only token, no environment and no persisted credentials, and uploads `scores.json` as the `registry-scores` artifact;
- the **`sign` job** needs `score`, downloads that artifact into the runner's temp directory (`${{ runner.temp }}/registry-scores`, never the checkout: the score job controls the artifact, and extracted into the workspace it could write into `.git/` of the job that holds the root key) and reads `scores.json` from there as untrusted input: each entry must match its version's id, version and package digest. A version with `evals/` and no valid score is not signed (the next sign run scores it again; see below); a version without `evals/` is signed with no score, though it may carry a baseline (below);
- the **check job** runs the pull request's version the same way and shows its score (or the error) and its baseline in the summary. Nothing is signed there.

**The score job's time budget.** One score run has 14 minutes for all its role runs, inside the job's 20-minute timeout. Each run gets the role's own 12-minute deadline or what is left of the budget, whichever is shorter; when the budget set the shorter deadline, a timeout says so (`ERR_EVAL_TIMEOUT`, "did not finish within N minutes (the score job's remaining time budget; the cap is 12 minutes)"), so a slow but legitimate suite is not blamed for time earlier versions used. Once under a minute is left, every further version with `evals/` gets an `ERR_EVAL_BUDGET` entry without running and is not signed by that run. So suites that hang, even on purpose, cannot turn the score job red.

**A version whose eval failed comes back on every run, and spends budget each time.** `sign` never signs a version whose eval errored (a timeout, a crash, `ERR_EVAL_BUDGET`), so it stays unsigned on `main`, and every sign run scores it again: the next run means the next push to the default branch, or a `workflow_dispatch`. Nothing is remembered between runs. A suite that hangs therefore spends 12 of the 14 budget minutes on every run, and later versions get `ERR_EVAL_BUDGET` or a shortened deadline on every run too, until the version scores or its directory is removed from `main`. The score job's summary lists the versions it could not score, and each gets a warning annotation with this remedy. The check job scores one version and keeps the 12-minute deadline.

**A red score job skips the whole sign run, trust requests included.** `sign` needs `score`, so when the score job fails for an infrastructure reason (the apt install, the sandbox probe, the release download), the sign job does not run at all: no version is signed, and no takedown or key revocation in `trust-requests/` or `statements/` is published either. The fix is to re-run the workflow (Actions, the failed run, **Re-run all jobs**) once the cause has cleared.

**A recorded suite is an ordinary suite.** An author can generate expectations with `nimbus eval --package <dir> --record <inputs.json>` (see [the CLI reference](./cli-reference.md)); the file it writes is committed with the package like any hand-written suite, and the score job runs and scores it the same way. The registry does not know how a suite was made. It is the publisher's test, recorded offline with no credentials and no network, so it says what the package answered then, not that the service behind it still answers the same.

**The baseline.** Beside the score, the score job starts each version's server, up to twice, under the same sandbox (no network, no write, no credential) with `__nimbus-eval --baseline`, lists its tool definitions and checks each one structurally. The result is signed into the version entry's `baseline`, and clients show it as its own `Baseline:` line naming your registry (see [the CLI reference](./cli-reference.md)). It is a stated fact about what happened when your job checked, never a score and never a reason to refuse a publish.

- **What it checks.** A tool name of 1 to 128 characters with no whitespace or control character, and an `inputSchema` that is an object with `type: "object"`, `properties` absent or an object whose values are objects or booleans, and `required` absent or an array of strings. The schema is not compiled. A pass means the server started and every tool the listing kept had a well-formed definition. It says nothing about what the tools do, and because it runs with no network it says nothing about the service the extension talks to.
- **Which versions.** Every version that is not a starter pack, with or without `evals/`. A starter pack never runs and has no baseline.
- **Two attempts.** A listing that fails or times out is tried once more from a fresh stage before it is recorded, and the role has its own 3-minute deadline inside the run's budget. A version that gets no baseline (the budget was spent, the sandbox refused, or the MCP client failed on the runner) is signed without one, with a warning, and reads `no baseline check published` for good. One merged package with a hanging suite can spend the budget, and a later version signed in that run then has no baseline.
- **A failed baseline is displayed and signed into that version.** Versions are immutable, so a failure is not retried on the next sign run. A run where no child could start at all (a runner whose sandbox cannot start children) would record `no-listing` on a good version too. The job summary prints a line saying to check the sandbox setup whenever a baseline reads `no-listing`, so read it before you trust one.
- **Stated limits.** Mastra drops a tool with an empty name before the check sees it. A tool with no `inputSchema` makes the whole listing fail, and so does the client's own parsing of a non-array `required` or a `type` other than `"object"`, so each of those reads as `no-listing`. A duplicate name is invisible: the client keeps only the last tool of that name, so the check sees only the tools the listing kept.
- **A gateway older than the release that added `--baseline`.** The role exits 2 on the flag. The score job records a warning naming the version and writes only the suite result (nothing for a version without a suite), and the run stays green. Clients of an older Nimbus show no `Baseline:` line at all, and a baseline reaches owners only from the next version your registry signs with a release that has it; versions already signed stay as they are.

`scores.json` is `{ "<id>@<version>": entry }`. An entry is one of these shapes and no other:

```json
{ "packageSha256": "<hex>", "quality": { "scorer": 1, "score": 71, "cases": 7, "passed": 5, "rubrics": { } } }
{ "packageSha256": "<hex>", "error": { "code": "ERR_EVAL_TIMEOUT", "message": "..." } }
{ "packageSha256": "<hex>", "baseline": { "scorer": 1, "passed": true, "tools": 5 } }
{ "packageSha256": "<hex>", "baseline": { "scorer": 1, "passed": false, "tools": 0, "failure": "no-listing" } }
```

A version with `evals/` takes `quality` or `error`, and may add `baseline` beside either. A version without `evals/` takes the `baseline` entry alone. `failure` is one of `no-listing`, `listing-timeout` and `invalid-tool`, never text from the extension. A malformed `baseline`, or a baseline-only entry that is not exactly `packageSha256` and `baseline`, is ignored with a warning and the version is signed without it, even beside a valid `quality`.

**A registry that publishes with `maintain add`.** Pull requests are not the only way in: `nimbus registry maintain add <dir> <package> --scores <scores.json>` signs the same fields from a file (see `registry maintain add` in [the CLI reference](./cli-reference.md)). The action's `score-package` mode makes that file for one package. Work in this order:

1. If your flow signs the package, sign the stage first (`nimbus extension sign <dir>`). The publisher signature is part of the hashed bytes.
2. In a job that runs no extension code, pack it once: `nimbus extension pack <dir> --out package.tgz`. It prints the path and the SHA-256. Hand that file on as an artifact.
3. In a job with no secrets, run the action with `mode: score-package`, `package` set to that `.tgz` and `nimbus-gateway` set to the absolute path of a gateway executable. It refuses `root-key` and `github-token`. Hand `scores.json` on as an artifact.
4. In the keyed job, run `nimbus registry maintain add <registry> package.tgz --scores scores.json` over the same file.

**A directory cannot be scored.** `score-package` runs under the runner's Node and `maintain add` under Bun, and the two gzip the same tree into different bytes, so a directory packed on each side never hashes alike. The action refuses a directory and names `nimbus extension pack`. The keyed job never signs a file made by the job that ran extension code: the package comes from the job that packed it. An entry whose hash differs from the file is not used: `maintain add` refuses it for a package with `evals/`, and ignores a baseline-only one with a notice. `score-package` does not validate the package against your index; `maintain add` does that afterwards. A starter pack gets an empty `scores.json`.

**A `score-package` job needs the sandbox setup.** This mode has no generated workflow, so copy the two steps the generated `score` job runs before the action, `Set up the sandbox` and `Download the Nimbus gateway` (`gatewaySetupSteps` in `packages/cli/src/commands/registry-templates/workflows.ts`; a scratch `init --github` run writes them with your pins). The first ends in a bubblewrap probe that fails the job. On stock Ubuntu 24.04 no sandboxed child starts without the `sysctl` line, so without it a package with no suite would be signed `no-listing` for good on a green job. The job summary says to check this whenever a baseline reads `no-listing`.

The generated check and score jobs set up the sandbox with `sudo`: install `bubblewrap` and set `kernel.apparmor_restrict_unprivileged_userns=0`, then probe bubblewrap as the runner user. On GitHub-hosted runners each job gets a fresh VM, so the change ends with the job. **On a self-hosted runner, do not lift the user-namespace restriction**: the sysctl changes the whole machine, for every later job and user on it. Run these jobs on GitHub-hosted runners, or on a dedicated, ephemeral self-hosted runner that already allows unprivileged user namespaces, and remove the `sysctl` lines.

**Adopting it in an existing registry.** Do not re-run `init --github` in your registry folder: it refuses there without `--force` because its files exist, and with `--force` it overwrites the root key file (by default `~/.nimbus/registry-key`, the key your registry is signed with) along with the workflows. Either run it into a scratch folder with a throwaway key (`nimbus registry maintain init ./scratch --github --key ./scratch-key --site ./scratch-site --default-branch <yours>`) and copy only its two workflow files, `registry-check.yml` and `registry-sign.yml` (under `.github/workflows/`), over yours, then delete the scratch folders and key; or apply the change by hand:

- `registry-sign.yml`: add a `score` job before `sign` (checkout with `persist-credentials: false`, job-level `permissions: contents: read`, the two setup steps, the action with `mode: score`, `default-branch` and `nimbus-gateway: ${{ github.workspace }}/nimbus-gateway-linux-x64`, then `actions/upload-artifact` of `scores.json` with `if-no-files-found: error`); in `sign`, add `needs: score`, an `actions/download-artifact` step for `registry-scores` with `path: ${{ runner.temp }}/registry-scores` before the action (never without `path`, which extracts into the checkout), and `scores: ${{ runner.temp }}/registry-scores/scores.json` under the action's `with:`;
- `registry-check.yml`: add the two setup steps before the action, replace `github-token: ${{ github.token }}` with `nimbus-gateway: ${{ github.workspace }}/nimbus-gateway-linux-x64` (the action refuses both together), and raise `timeout-minutes` to 20.

Take the exact steps and pins from a scratch `init --github` run. A registry that does not adopt this keeps working as before: without the `scores` input, sign records no quality.

**Adding liveness checks to an existing registry.** Two parts, in this order:

1. Name a liveness key in the index. In your registry folder's signing checkout, run `nimbus registry maintain set-liveness-key <dir> --generate` (the key goes to `~/.nimbus/registry-liveness-key`, or the `--liveness-key <path>` you give; `--force` overwrites an existing file) or `nimbus registry maintain set-liveness-key <dir> <public key>` when you hold the key elsewhere. It re-signs the index at `sequence + 1` with your root key (`--key <root key file>`, default `~/.nimbus/registry-key`). It refuses a public key equal to the root key, and a key file inside `<dir>` or equal to the root key file. It needs the registry's root key file on the machine where you run it. A GitHub registry's root key normally lives only in its CI, so run the command in your `gh-pages` site checkout with `--key <root key file>` (as for `set-report-url`) and push that branch by hand; without a local copy of the root key you cannot opt in. Push the new site to `gh-pages` as you do for any index change. A new `livenessKey` replaces clients' floor for that registry.
2. Copy `registry-liveness.yml` from a scratch `init --github` run into `.github/workflows/` (same scratch-folder method as above), create the `registry-liveness` environment and store the secret as in step 8 of the owner steps.

Until both are done the registry publishes no checks, and clients show `no checks published`.

## Liveness checks

A registry can publish a second signed file, `liveness.json`, beside `index.json`. It records what the registry's own scheduled checks observed about each published version. The client reads it only to show a dated `Checked:` line. A registry made with `nimbus registry maintain init --github` has the producer: the **Registry liveness** workflow. The official `nimbus-mcp-servers` registry has the same workflow since 2026-11-03 ([nimbus-mcp-servers#63](https://github.com/nimbus-agent/nimbus-mcp-servers/pull/63)), and its `check` and `sign` jobs are skipped until the registry's owner finishes a one-time setup: a liveness key, its environment and secret, the repository variables `OFFICIAL_REGISTRY_ENABLED` (`true`) and `NIMBUS_REGISTRY_LIVENESS_PUBLIC_KEY` (the public key), and a re-signed index naming the key. Until then no live registry publishes the file.

The index names the key. An optional signed index field `livenessKey` (the same base64 form as other keys) holds the public key that signs `liveness.json`. It is a separate, low-privilege key from the root key, so the scheduled job that signs checks never holds the key that signs the index. An index without `livenessKey` publishes no checks.

**The workflow.** It runs on a weekly schedule (Mondays, 05:23 UTC) and by hand. Two jobs:

- `check` holds no secret, no environment and a read-only token. It runs the action's `liveness-check` mode, which refuses `root-key`, `github-token` and `liveness-key`. It reads the verified `gh-pages` index, takes the newest stable version of each extension, and writes an untrusted results file as an artifact.
- `sign` needs `check`, runs in the `registry-liveness` environment, holds only the liveness key, and runs `liveness-sign`. It reads the results file as untrusted input, signs and commits only `liveness.json` to `gh-pages`. It never touches `index.json` and runs no extension code.

Only the `check` job downloads a gateway: the latest Nimbus release, resolved when the job runs and checked against that release's `SHA256SUMS`. The `sign` job downloads nothing and takes the version from the `check` job's output; the file records that release in `nimbusVersion`. Both jobs run the registry action at the commit the workflow pins. If the index names no liveness key, the `check` job runs no extension code, writes an empty results file and says so in a notice; the `sign` job then fails, which is the signal to run `set-liveness-key`.

**What the `check` job checks, per extension (the runner ran each check; nothing is run on your machine or on a client):**

- The package: its SHA-256 must equal the index's `packageSha256`. A package whose bytes differ gets no entry.
- The declared hosts: each distinct host and port in the manifest. The job looks the name up (5 seconds). If any answer is a private, loopback, link-local or reserved address, the host counts as not answering and the job makes no contact with it. Otherwise it opens a TCP connection to the address it resolved (5 seconds). On ports 443, 465, 636, 853, 993, 995 and 8443 it then does a TLS handshake and verifies the certificate for the declared name. On a TLS port it reads the server's certificate during the handshake; it never sends application data and never reads an application reply. A host answering means the runner reached it; it says nothing about the service's API.
- The suites and the baseline: the same two `__nimbus-eval` role runs the score job makes, in the same sandbox (no network, no write, no credential; I49). A package with no `evals/` records the baseline only. A starter pack runs nothing.

**Bounds.** At most 500 distinct host and port pairs for the whole run, 8 at a time: one allowance shared by every package, taken in id order. A package whose distinct hosts do not all fit in what remains gets no `hosts` (logged), never a count cut short, so a package declaring more than 500 hosts gets none. One 45 minute budget for the whole run, inside a 60 minute job. A package reached with the budget spent gets no entry and reads `no checks published for this version`. A timeout under a deadline the budget shortened is never recorded as a failure. The `sign` job refuses a results file whose envelope is wrong (size, UTF-8, JSON, exact keys, format, or a `nimbusVersion` other than the one it was told), drops each entry whose `checkedAt` is more than 24 hours old or more than 5 minutes ahead, drops any entry that is not for the index's newest stable version of an extension it lists, and re-parses every entry with the format's own parser. It publishes nothing, with a warning, when no entry survives. It refuses, committing nothing, when the index names no liveness key, when the secret is not that key, or when it equals the root key (compared as canonical bytes). It makes up to 3 non-forced push attempts, each from a fresh fetch of `gh-pages`. The check job runs the latest release's eval role under the action version your workflows pin; the two are not updated together, so a later release that changes the role's reply could make an older pinned action read every reply as an error and sign `tests could not be run (run failed)` until the pin is updated. That risk is accepted.

The file is JSON, at most 4 MiB:

- `format`: `1`.
- `livenessKey`: the key that signed it; it must equal the index's `livenessKey`.
- `sequence`: a whole number that never goes down.
- `generatedAt`, `nimbusVersion`: when it was made and the Nimbus release the checks ran with.
- `extensions`: an object keyed `"<id>@<version>"`. Each entry has `checkedAt` and any of `hosts` (`{ declared, answered }`), `tests` (`{ cases, passed }`, or `{ failure }` with `run-failed`, `run-timeout` or `sandbox-unavailable`) and `baseline` (the same record the score job signs).
- `signature`: Ed25519 over the canonical JSON of the document without `signature`.

What a client does with it:

- It fetches the file only after the pinned index verifies, and only for `nimbus extension info --registry/--remote` and a registry install approval. It does not fetch it on a plain `info`, on search, on update checks or at startup.
- The fetch is an egress-ledger row (method `registry.liveness`), is refused under an air gap, and has its own 10 second deadline.
- A floor in the V80 table `registry_liveness_state` refuses a lower sequence, and different content at the sequence already accepted. The floor is per machine: with no floor row (a first read, one after `nimbus registry remove` and a re-add, or a new machine) any validly signed older file is accepted, shown with its own date, and reads `stale` after 14 days. A new `livenessKey` in a verified index replaces the floor. `nimbus registry remove` deletes it.
- Any failure shows `no checks available` and blocks nothing: no install, update or spawn depends on this file (invariant I51 in [SECURITY-INVARIANTS.md](./SECURITY-INVARIANTS.md#i51--a-registrys-liveness-and-baseline-evidence-is-shown-never-acted-on)).
- A check dated more than 14 days before it is read shows `stale`.

Each line names the registry that measured it. The checking job's runner produced the observation, not Nimbus and not the client. A host answering, or a test passing, on the registry's runner does not prove the service's API is unchanged. The exact texts are under `extension info` in [cli-reference.md](./cli-reference.md).

## Bounds, stated plainly

- **A force-push to `gh-pages` breaks the registry for clients that already saw it.** After a force-push rolls `gh-pages` back, the next sign publishes a different index at a sequence number that was already used. Since the trust layer (2026-10-26), a client that accepted the original index at that sequence refuses the new one with `ERR_REGISTRY_EQUIVOCATION` (it stores a hash of the index it accepted at each sequence). The fix is another sign: the index after that has a sequence no client has seen. A client that never saw the original cannot tell the difference. Protecting `gh-pages` (step 7) is still the way to avoid this, and it is yours to keep; the sign workflow does not check it.
- **The registry repository must be public**, because the check job and the score job fetch without credentials. Private registries are not supported: in a private repository the score job fails, and a failed score job skips every sign run, trust requests included.
- The check job is not a boundary: a pull request can change it. Only the approval on the sign job protects the key.
- GitHub is the only forge supported.
- `nimbus extension publish` always opens its pull request from a fork (`gh repo fork --remote --remote-name fork`, run inside the clone) and never pushes to the registry directly, even when you could. `gh` cannot fork a repository you own personally, so the owner of a registry under a personal account cannot publish through the automated path; run `nimbus extension publish <dir> --registry-repo <owner>/<repo> --no-pr` instead, which commits the `publish/<id>/<version>` branch in a kept clone and prints the commands to finish by hand (`gh repo fork`, `git push fork <branch>`, `gh pr create`). As the owner, skip the fork: `git push origin <branch>` from that clone, then run the printed `gh pr create` with your own account as the `--head` owner. The fork path is untested against live GitHub.
