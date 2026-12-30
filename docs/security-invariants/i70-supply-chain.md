# I70 — "signed" is a checked signature, and a package name leaves only by the owner's setting

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:**

- **(a)** `sbom_artifact.is_signed` is 1 only when the file's attestation verified on this machine, names exactly this file, was signed by a GitHub Actions workflow of the repository the owner listed in `[supply_chain] repos`, and carries an entry of the public Rekor log. The expected repository is the owner's own config, never the answer that is being checked, so nothing is trusted on first use. The table's own CHECK refuses any other row.
- **(b)** A package name goes to npm or PyPI only with `[supply_chain] registries = true`, after an egress row for that registry was appended in the same run, and never for a name in `private_packages`, a scope equal to a listed repository's owner, a package URL that names another registry, or a name or version outside the registry's own grammar.
- **(c)** The stored token goes to `api.github.com` alone, and only while the Vault says it is a github.com token: asked before a run and again after the token is read, and a Vault that could not answer counts as another host. No redirect is followed: the one place that may point elsewhere is GitHub's storage, whose address is checked against a fixed list and read without the token.
- **(d)** The brief (`nimbus supply-chain`) reads the stored tables alone and is served only to a `cli` or `ui` connection, to the session that asked. No model is ever given it. Rows of an earlier release are never shown as the current one's.

**Why:** an attestation proves only who signed what. One that verifies, but for another repository or another file, is exactly what an attacker would offer. And a list of the private packages a company uses is itself worth protecting: asking a public registry about a private name tells the world it exists.

**Wired at:** `packages/gateway/src/sigstore/verify-attestation.ts` (`verifyAttestation`, whose expected repository and predicate types are required arguments), `packages/gateway/src/supplychain/fetch.ts` (the only way out), `packages/gateway/src/supplychain/registry-step.ts` and `packages/gateway/src/supplychain/package-url.ts` (`registryQuestion`: what is never sent), `packages/gateway/src/supplychain/store.ts` (the only writer), `packages/gateway/src/index/supply-chain-v122-sql.ts` (the CHECK), `packages/gateway/src/platform/assemble/supply-chain-boot.ts` (the ledger row), `packages/gateway/src/ipc/agents-rpc/handlers-supply-chain.ts` (who the brief serves; it passes no synthesis runner).

**Static rule:** **D56** (see its section below).

**Anti-patterns:**

- Taking the expected repository from the bundle, the release or the API reply.
- Reading the builder or the runner from the statement alone: the workflow writes it. The certificate must agree.
- Reading a verified signature without a log entry as signed.
- Recording that a registry was asked after asking it, or asking when the row could not be written.
- Storing "unverified" when this build cannot verify at all: `canVerifySignatures` runs first, and a failure is a gap.

**Enforced by:** `packages/gateway/src/security-invariants/i70-supply-chain.test.ts`, with `packages/gateway/src/sigstore/verify-attestation.test.ts` (recorded real bundles, each also altered), `packages/gateway/src/ipc/agents-rpc.supply-chain.test.ts` and `packages/gateway/src/agents/_lib/supply-chain-brief.test.ts` (clause (d)), the sync's tests beside `packages/gateway/src/supplychain/sync.ts`, and `packages/gateway/test/integration/sigstore/compiled-verify.test.ts` (a compiled binary verifies a real bundle on each system).

**Stated bounds:**

- **Only what is handed over.** Rekor is not searched by hash, so a signature that GitHub, npm or PyPI does not serve is not seen.
- **A private repository's attestations** are signed by GitHub's own instance, which has no public log: verified, never signed.
- **A private package without a scope, and any private PyPI package, IS sent** when `registries = true` and `private_packages` does not list it: GitHub's data does not say which registry a package comes from. That is why the setting is off by default.
- **For npm and PyPI the publisher writes both the claim and the signature.** "Attested" means built where the package says it was.
- **The roots are the release's own.** After a rotation, new signatures read as unverified until a newer Nimbus, which asks again.

## D56 — the doors of the supply-chain evidence (Phase 12 Wave 4; tied to I70)

**Statement.** (`scripts/structure-audit/invariants/supply-chain.ts`, `checkSupplyChain`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`supply-chain-sigstore`.** `@sigstore/*` is imported only in `sigstore/verify-attestation.ts`.
- **`supply-chain-host`.** The npm and PyPI hosts and GitHub's two storage accounts are written only in `supplychain/fetch.ts`, and each request there says `redirect: "manual"` in its own options.
- **`supply-chain-network`.** Nothing else in `supplychain/`, and nothing in the brief, uses a network primitive.
- **`supply-chain-writer`.** The five tables are written only in `supplychain/store.ts`.
- **`supply-chain-erase`.** `index/item-store.ts` calls `eraseSupplyChainForService` when it deletes a service's items, which both owner erasures do (D24 rule `service-erasure`).
- **`supply-chain-brief`.** `agents/supply-chain.ts`, `agents/_lib/supply-chain-*.ts` and `agents/_lib/render/supply-chain.ts` import nothing from `connectors/`, `egress/`, `chatops/`, `federation/`, `share/` or the sync.
- **`supply-chain-pack`.** `config/pack-settable.ts` does not name `supply_chain`.

**Stated bounds.** A text scan: a host or a table name put together at run time evades it. The I70 tests prove what the checks decide. `supplychain/fetch.ts` is a rule anchor.
