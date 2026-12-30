# Phase 20 — Enterprise

<a id="phase-12--enterprise"></a>

<a id="phase-12-enterprise"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 12)*

**Goal:** Make Nimbus deployable and auditable at institutional scale. Everything in this phase ships in the open core (owner ruling OR-ECO-7, 2026-11-12; until then this sentence tied the phase to a commercial licence tier). Paid support and an SLA are a service the maintainers may offer, not a feature.

**Dependency note:** The Phase 10 dependency is narrowed to **standing approvals only**. Docker, Helm, SAML SSO, audit log shipping, and SCIM provisioning do not require the autonomous agent or LoRA fine-tuning to be complete. The SRE loop stretch items are independent of enterprise deployment.

## Dependencies

- Phase 6 Team (Enterprise builds on the team collaboration foundation)
- Phase 4 tamper-evident audit log (required for compliance export)
- Phase 10 standing approvals (required for unattended enterprise workflows)
- Phase 3.5 telemetry infrastructure (audit log shipping uses the same batched-transmission pipeline)

## Deployment & Operations

- → *Docker image* and *Helm chart* moved to [Phase 19](./phase-19-the-platform-layer.md#phase-19--the-platform-layer) on 2026-11-26: the team server ships them, and Phase 20 builds on them.
- [ ] **Air-gapped bundle** — single tarball with all binaries, local LLM model weights, and dependency assets; no outbound internet access required *(Built on by [Phase 19](./phase-19-the-platform-layer.md#team-server).)*
- [ ] **"Clean room" AI deployment mode** — named deployment topology where sensitive compliance / HR data is processed exclusively on an air-gapped node within the enterprise, never hitting the broader LAN or any cloud endpoint; builds on the air-gapped bundle + data residency controls but elevates the configuration to a first-class topology that auditors can certify; unblocks AI adoption for the highest-regulation data classifications
- [ ] **High availability** — active/passive Gateway clustering; leader election via SQLite WAL + advisory lock; failover in under 30 seconds
- [ ] **Managed update channel** — enterprise updates on a dedicated channel with 2-week delay vs. main; allows internal QA before rollout
- [ ] **Remote vector store adapters** — pluggable `VectorStore` interface with Qdrant, Weaviate, and Pinecone backends; `sqlite-vec` remains the default (local-first principle); remote backend enabled only via explicit `[index.vector_store]` config block — never on by default; suitable for enterprise deployments with centralised vector infrastructure or index sizes exceeding local storage thresholds; resolves the Phase 3 deferral (remote stores were incompatible with local-first for individual users; self-hosted enterprise deployments clear the privacy boundary)

## Centralized Policy & Compliance

- [ ] **Policy-as-code** — `nimbus.policy.toml` extended for enterprise: per-user role assignments, connector allowlists, data classification labels, mandatory audit log shipping, HITL threshold overrides per user group
- [ ] **Data Loss Prevention (DLP) Gate** — pre-dispatch scanner that flags PII, secrets, or "Internal Only" content before it is sent to remote LLMs or exported
- [ ] **Audit log shipping** — `audit_log` rows streamed (append-only, tamper-evident) to SIEM targets (Splunk, Elastic, Datadog Logs), S3/GCS/Azure Blob, or a mounted file path; fire-and-forget with local retention as fallback
- [ ] **Compliance posture tooling** — `nimbus compliance check` reports: credential storage status, audit log integrity, plaintext credential scan result, connector scope minimization status; structured JSON output suitable for auditors
- [ ] **Provable-locality export (M7)** — auditor-grade, Ed25519-signed export of the Phase 12 egress ledger + audit-chain head, scheduled and pushed to an external append-only sink (the same SIEM targets as audit log shipping) so the local chain is externally anchored; bounds the same-UID local-rewrite window. Completes the North-Star **M7 (Provable Locality)** capability.
- [ ] **Legal Hold & Discovery** — compliance mode to "freeze" index state or export an immutable subset of the audit log for legal discovery
- [ ] **Data residency controls** — per-connector restriction to a named geographic boundary; Gateway enforces at ingest; non-compliant items flagged and excluded from the index
- [ ] **Formal security audit** — third-party penetration test of Gateway, IPC surface, Vault, and extension sandbox; published report; responsible disclosure programme and bug bounty

## GRC Platforms (Compliance Automation)

Connectors for the GRC tools enterprises already use to evidence SOC 2 / ISO 27001 / HIPAA / PCI-DSS controls. Read-only ingestion of control state into the local index; the Phase 20 `nimbus compliance check` output is consumable by these platforms via standard auditor formats.

- [ ] **Drata** — control state, evidence requests, framework mappings, monitoring tests; `compliance_control` + `evidence_request` item types; read-only; `drata.evidence.attach` HITL
- [ ] **Vanta** — controls, monitors, employee onboarding/offboarding state, vendor reviews; `compliance_control` item type; read-only; `vanta.task.complete` HITL
- [ ] **Secureframe** — control library, framework progress, evidence collection, vendor risk; read-only; `secureframe.evidence.upload` HITL
- [ ] **Tugboat Logic / OneTrust GRC (read-only)** — controls, risks, audit logs; read-only
- [ ] **Automated compliance-evidence attachments** — agent maps locally-indexed Jira tickets, PRs, deploy logs, and audit-log entries to specific auditor evidence requests in the connected GRC platform (Drata / Vanta / Secureframe); produces a one-click evidence package per request; turns audit preparation from a weeks-long manual task into an export

## Identity & Governance

- [ ] **Enterprise SSO** — SAML 2.0 and OIDC *(Phase 6 shipped OIDC device-code; SAML is not built)*; tokens in enterprise Vault, not browser cookies; session binding to machine identity
- [ ] **SCIM 2.0 provisioning** — automated user lifecycle driven by IdP; deprovisioned users' Vault entries and shared namespaces revoked within one sync cycle *(Phase 6 shipped the SCIM 2.0 Users endpoint, and deprovisioning revokes the user's namespace grants; it removes no Vault entry)*
- [ ] **Knowledge Isolation (Project Boundaries)** — strict index partitioning to ensure context from one client/project never bleeds into another
- [ ] **Privileged access management** — named admin users can view (not export) any team member's connector health and audit log; cannot view index content or credentials
- [ ] **Cross-gateway audit identity subject** *(re-homed from Phase 6 Slice 7 Wave 7b, 2026-10-10)* — record the operator's IdP subject on a federated invoke's audit row. `federation/invoke-gate.ts` already threads an optional `resolveIdentitySubject?` into all three invoke paths, and only tests supply it; no production caller does, so federated invoke audit rows carry no identity subject today.

## Admin Console (Enterprise)

- [ ] **Org-wide dashboard** — Gateway health per member, index item counts by service, watcher fire rate, HITL queue depth, audit log freshness
- [ ] **Policy editor** — GUI for `nimbus.policy.toml` with validation and diff preview before applying
- [ ] **Credential rotation assistant** — identifies connectors with credentials older than a configurable threshold; guides admin through coordinated re-auth with minimal downtime

## SLA & Support

- [ ] **Priority support tier** — dedicated CSM, 4h response SLA for P1 issues, private Slack channel
- [ ] **Deployment assistance** — official runbooks for Docker/Kubernetes/air-gapped deployments; reference architecture for common enterprise stacks
- [ ] **DPA and legal templates** — Data Processing Agreement, sub-processor list, GDPR Article 28 documentation for enterprise procurement

## Acceptance Criteria

- The Helm chart deploys a functional Gateway cluster on Kubernetes with persistent storage and NetworkPolicy in under 15 minutes from a clean cluster
- `nimbus compliance check` produces a machine-readable JSON report passing a reference auditor schema without manual intervention
- Audit log shipping to a Splunk HEC endpoint is verified end-to-end in CI against a mock HEC target; no audit row is lost in a Gateway restart scenario
- Deprovisioning a user via SCIM removes their shared namespace access within one sync cycle and writes a signed record to the org audit log
