# Phase 11 — Compliance Receipts

<a id="phase-125--compliance-receipts"></a>

<a id="phase-125-compliance-receipts"></a>

<a id="phase-12--compliance-receipts"></a>

<a id="phase-12-compliance-receipts"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 12 until 2026-11-30, and Phase 12.5 before 2026-11-26)*

**Deferred until users ask for it (owner ruling 2026-12-13).** The bundle is groundwork so people can get Nimbus adopted at work later; no user needs it today, so Phase 12 is built first and this phase opens when that demand arrives. Two findings from the 2026-12-13 look, for whoever opens it: the bundle cannot be signed with the gateway's *release* key, which exists only in the release pipeline, so a bundle made on the user's machine can only be signed with a key that machine holds (as `nimbus prove` signs with the Vault's share keypair), and the memo must say a verifier learns integrity and origin-install, not that Nimbus vouches for it; and `nimbus data delete --subject`, which the DSR's deletion plan relies on, does not exist yet, so the DSR is a project of its own.

**Goal:** Give an individual engineer the artifacts they need to unblock their own organization's security review **without a sales motion.** This phase explicitly does not target procurement, audit firms, or sales — it targets the engineer who has Nimbus installed and now needs to satisfy their CISO before it can be used at work. The deliverable is *receipts* — a structured bundle of evidence that maps to a framework's controls — not third-party attestation, not a BAA, not a vertical starter pack. Cloud agents cannot produce this artifact for the user's specific deployment because they don't know what's installed locally; Nimbus can.

> **Composes with Phase 12 (Security Engineering):** the bundle assembles evidence; it is the *assembler*, not the source. The evidence the SOC2 pilot needs has already shipped (the audit chain in Phase 4, the egress ledger in S1, signed extensions with their provenance in Phase 9.5 and S4), which is why this phase moved ahead of Phase 12 on 2026-11-30 (owner ruling). Phase 12's supply-chain connectors describe the user's own software, not Nimbus's build; when they land, a later bundle can include them.
>
> **Composes with the S — Standards track:** the egress-ledger section of every bundle is rendered in the EAF reference-impl format from the [§ S — Standards (cross-phase)](./standards.md#s--standards-cross-phase) track. Bundles that include EAF can be independently verified by any third party with the EAF verifier CLI.
>
> **Composes with the M7 North-Star (Provable Locality):** M7 *is* the egress-ledger primitive; Phase 11 is the **product surface** that turns it into a self-service compliance artifact.

## Dependencies

- Phase 4 tamper-evident BLAKE3-chained audit log
- Phase 4 tamper-evident audit chain — shipped
- The egress ledger (M7 substrate, `I29`) — shipped in S1
- Signed extensions and their provenance (`I16`, `I44`, offline re-verification) — shipped in Phase 9.5 and S4
- S — Standards track: EAF reference implementation + verifier CLI — not built; built inside this phase
- *Not a dependency any more (2026-11-30):* Phase 13's model-weight integrity and model-policy registry, which only the EU AI Act framework needed; that framework moved to [Phase 13 § Wave 4](./phase-13-ai-engineering-loop.md#phase-13--ai-engineering-loop)

## Compliance Bundle

- [ ] **`nimbus compliance bundle --framework <name> [--output <path>]`** — produces a `.zip` containing:
  - **Cover memo** (Markdown + PDF render) explaining what this bundle is, what it isn't (not third-party attestation), and how to use it in a security review.
  - **Control mapping spreadsheet** (XLSX + CSV) — one row per control in the framework, listing: control ID, control name, evidence file path, evidence type (config / audit extract / signed log / configuration snapshot / N/A), and a one-sentence summary of *how* this Nimbus deployment satisfies the control. N/A rows are explicit about why the control doesn't apply.
  - **Audit-log extract** — the BLAKE3-chained audit log for the configured window (default last 90 days), exported in the existing `nimbus audit export` format with the chain-verification proof.
  - **Egress attestation** — the M7 egress ledger for the same window, rendered as a signed EAF artifact (reference-impl format).
  - **Configuration snapshot** — `nimbus.toml` (secret values redacted), connector list with health states, vault key inventory (key *names* only, not values), installed extensions with signed manifests + publisher fingerprints, sandbox manifests per connector (I15 evidence).
  - **Cryptographic attestation** — the bundle itself is signed with the gateway's release Ed25519 key. The included `verify.sh` script (POSIX) and `verify.ps1` (Windows) verify the bundle against the published gateway pubkey.
- [ ] **Frameworks in v1** — `soc2` (CC6 + CC7), `iso27001` (Annex A controls), `gdpr` (Articles 5, 25, 30, 32), `hipaa` (technical safeguards only — administrative + physical safeguards explicitly out of scope), `nist-csf` (Identify + Protect + Detect functions). *(`eu-ai-act` (Article 13 transparency report) moved to [Phase 13](./phase-13-ai-engineering-loop.md#phase-13--ai-engineering-loop) on 2026-11-30, owner ruling.)*
- [ ] **SOC2 pilot first** — ship `--framework soc2-pilot` as the first dogfood target. Pilots against the maintainer's own SOC2 controls; iterates against three independent security teams' feedback before opening the rest of the frameworks. The other frameworks are template work once the SOC2 evidence-collection plumbing is right.
- [ ] **What's explicitly NOT in scope** — third-party attestation, BAA contracts, vertical starter packs (legal / healthcare / finance specific tooling), penetration test reports, formal risk assessments. These are sales-motion artifacts; Phase 11 is receipts only.

## Data Subject Request (GDPR Article 15 + Article 22)

- [ ] **`nimbus dsr <subject-identifier> [--output <path>]`** — produces a per-subject artifact answering "what does this agent know about person X" + how to delete it.
  - **Subject identifier** — email, GitHub login, Slack handle, or any handle the people graph resolves; the command runs `resolvePerson` first and dumps the resolved identity graph as part of the artifact.
  - **Output bundle** — JSON + PDF render of: every indexed `item` referencing the subject (across all connectors), every `person` row + cross-service handles, every `audit_log` row mentioning the subject, every relationship-graph edge incident to the subject's nodes, and a per-row "source of record" pointer to the originating connector.
  - **Deletion plan** — second half of the artifact is a Markdown checklist of what `nimbus data delete --service <name> --subject <identifier>` would do per connector, with dry-run row counts. **Does not execute** without explicit `--execute` + HITL approval; the artifact alone is read-only.
- [ ] **Article 22 (right to explanation) extension** — when a DSR is run for a subject who has been the target of an HITL-approved action by a Nimbus agent, the artifact additionally includes the M3 replay trace for that action (reasoning + evidence + decision path). Composes with the M3 North-Star.

## Doc & Sample Artifacts

- [ ] **`docs/compliance/`** — one Markdown file per supported framework, explaining the control-to-evidence mapping in narrative form. Used by engineers prepping their security review to anticipate questions.
- [ ] **Sample bundle per framework** — pre-rendered example bundle (with synthetic data) committed under `docs/compliance/samples/`. Lets a prospective adopter see the artifact shape before installing Nimbus.
- [ ] **Reviewer's quickstart** — `docs/compliance/reviewer-quickstart.md`, a one-page guide for a security team reviewing a bundle: what the chain-verification proof means, what EAF guarantees vs doesn't guarantee, what's signed vs unsigned, how to cross-check against a fresh `nimbus diag` snapshot.

## Acceptance Criteria

- `nimbus compliance bundle --framework soc2-pilot --output ./bundle.zip` produces a self-verifying zip whose `verify.sh` succeeds offline against the published gateway pubkey on a fresh machine with no Nimbus installed.
- The SOC2 pilot bundle is reviewed by three independent engineers' security teams; each confirms the bundle unblocks (or would unblock, in a sandboxed review) Nimbus adoption inside their org without any further questions Nimbus could not have anticipated.
- `nimbus dsr <test-subject>` against a seeded test corpus produces a JSON artifact whose contents round-trip cleanly through the matching `nimbus data delete --service ... --subject ... --dry-run` and report identical row counts (i.e., the DSR view is the same view the deletion plan would act on — no drift).
- Every framework in v1 has at least one rendered sample bundle under `docs/compliance/samples/` and a narrative doc under `docs/compliance/`.
- An end-to-end privacy contract: the bundle never contains a vault value or a credential body; only key names, manifest hashes, and signed manifest contents. Verified by a `bun run audit:compliance-payload-safety` gate analogous to the existing telemetry payload-safety gate.
