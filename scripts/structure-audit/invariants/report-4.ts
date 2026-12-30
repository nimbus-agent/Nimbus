// Reports the static rules, part 4 of 4: runs each check in the original order and prints its ::error lines.
// Moved verbatim out of run() in check-nimbus-invariants.ts.

import { CO_OWNED_ENTITY_TYPES } from "../../../packages/gateway/src/graph/relationship-graph.ts";
import type { FileEntry, Mode } from "./_shared.ts";
import { checkAccessReview } from "./access-review.ts";
import { checkClipFetchAppenderConfinement } from "./clip-fetch-egress.ts";
import { checkCostLineConfinement } from "./cost-line.ts";
import { checkDepsReadConfinement } from "./deps-read.ts";
import { checkEpisodicMemoryConfinement } from "./episodic-memory.ts";
import { checkFreeBusyConfinement } from "./free-busy.ts";
import { checkGithubSecretAlerts } from "./github-secret-alerts.ts";
import { checkHoneytokenSites } from "./honeytoken-sites.ts";
import { checkIacAwsCredentialConfinement } from "./iac-aws-credential.ts";
import { checkIacCostAppenderConfinement } from "./iac-cost-egress.ts";
import { checkIdentityEvents } from "./identity-events.ts";
import {
  checkBrokeredFetchLiteralConfinement,
  checkGeneratedManifestConfinement,
} from "./migration-capture-toolgen.ts";
import { checkPdfExtractRoleConfinement } from "./pdf-extract-role.ts";
import { checkProfilePaths } from "./profile-paths.ts";
import { checkRepoFileConfinement } from "./repo-file.ts";
import { checkSchemaHistoryConfinement } from "./schema-history.ts";
import { checkSealedVaultConfinement } from "./sealed-vault.ts";
import { checkServiceErasure } from "./service-erasure.ts";
import { checkShareEgressConfinement } from "./share-egress.ts";
import {
  checkFlatUpsertGraphEntityCoOwnedTypes,
  checkListenerRegistryConfinement,
  checkSavedToolAccessorConfinement,
  checkSqliteRuntimeInit,
  checkToolgenVaultKeyConfinement,
} from "./sqlite-listeners-egress-graph.ts";
import { checkSupplyChain } from "./supply-chain.ts";
import { checkThreatRecords } from "./threat-records.ts";
import { checkTrivyAppenderConfinement } from "./trivy-egress.ts";
import { checkWriteTransactions } from "./write-transactions.ts";

export function reportRulesPart4(files: readonly FileEntry[], mode: Mode): number {
  let exit = 0;
  if (mode === "binary-only" || mode === "all") {
    const v = checkBrokeredFetchLiteralConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D29(a) the nimbus/fetch method literal appears outside toolgen-types.ts — a producer/consumer copy that can drift; I39 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkGeneratedManifestConfinement(files);
    for (const e of v) {
      console.error(
        e.rule === "D29(b)-generated-manifest-network-nonempty"
          ? `::error file=${e.file},line=${e.line}::D29(b) toolgen-stub.ts assigns permissions.network a non-empty literal — a generated tool would spawn with network access; I39 regression: ${e.snippet}`
          : `::error file=${e.file},line=${e.line}::D29(b) buildGeneratedManifest defined outside toolgen-stub.ts — a second, unaudited manifest constructor; I39 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkToolgenVaultKeyConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D29(c) a toolgen. Vault-key prefix composed outside toolgen-credentials.ts — a second producer of the per-host credential keyspace; I39 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkSavedToolAccessorConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D29(d) a saved-tool private accessor/constant is named outside toolgen-saved-store.ts — a second, unverified read path for a saved artifact; I40 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkSqliteRuntimeInit(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D30 a file that can open a SQLite database does not call ensureFullSqlite() (platform/sqlite-runtime.ts). Database.setCustomSQLite is process-wide and only works before the first open, and a Worker is a separate realm — without the call, sqlite-vec cannot load on macOS and this process has no vector search, hybrid ranking or session-memory recall (issue #1029). Add the call before the open; in packages/cli or packages/ui the answer is that no database should be opened there at all: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkListenerRegistryConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D31 a listen site does not register with the live ListenerRegistry (locality/listener-registry.ts). The 'nimbus wow' locality panel reads processListeners.live() to show which listeners are open right now and whether each is loopback — a listen site that never registers makes that panel silently incomplete rather than visibly broken. Call registerListener() right after listen succeeds and unregister on every stop path: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkFlatUpsertGraphEntityCoOwnedTypes(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::flat upsertGraphEntity called with a co-owned type (${CO_OWNED_ENTITY_TYPES.join("/")}) — use upsertGraphEntityNamespaced instead, or the flat write wipes the other owner's namespace: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkFreeBusyConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D13(b) (${e.rule}) federated free/busy answering escapes its gate: only 30-minute blocks may leave, built by federation/free-busy-gate.ts from federation/_lib/free-busy-read.ts; I17 (b) regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkEpisodicMemoryConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D52 long-term episodic memory left its confinement (rule ${e.rule}) - its tables only in memory/episodic-store.ts, a turn recorded only from the ask turn's own input and reply, the memory built and its model attached only at boot, no remote-embedder route or network primitive in its modules, and the owner-turn gate kept in engine/run-ask/episodic.ts; I61 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkSchemaHistoryConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D24 schema_history written or erased outside its store (rule schema-history-confined) - only index/schema-history.ts writes it, only the upsert transaction records an observation, and a diff is computed at read time (index/schema-diff.ts): ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkCostLineConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D24 cost_line written or erased outside its store (rule cost-line-confined) - only finops/cost-line-store.ts writes it, only the import replaces a tuple's days, and only the owner erasures and the retention tick delete: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkIacCostAppenderConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D22 (iac-cost) recordIacCostEgress outside egress/iac-cost-egress.ts + connectors/lazy-mesh/iac-cost-runner.ts - an unrecorded or forged Infracost run; I29 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkClipFetchAppenderConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D22 (clip-fetch) recordClipFetchEgress outside egress/clip-fetch-egress.ts + clips/pdf/pdf-fetch.ts - an unrecorded or forged PDF download; I29 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkShareEgressConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D22 (share) ${e.rule}: recordShareEgress outside egress/share-egress.ts + share/share-fetch.ts + ipc/share-rpc.ts, or a web request of the share feature outside share/share-fetch.ts - a share or a read that the ledger does not see; I29 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkPdfExtractRoleConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D33(e) the __nimbus-pdf-extract role named outside platform/runtime-layout.ts, or selfSpawn("pdf") outside clips/pdf/pdf-extract-runner.ts - the PDF extractor could run outside its sandboxed one-shot child (I65): ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkTrivyAppenderConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D22 (trivy) recordTrivyDbEgress outside egress/trivy-egress.ts + connectors/lazy-mesh/trivy-runner.ts - an unrecorded or forged Trivy database download; I29 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkRepoFileConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D24 repo_file written outside its store (rule repo-file-confined) - only servicecatalog/repo-file-store.ts writes it, reached from sync through sync/repo-file-capabilities.ts: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkDepsReadConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D53 the deps-update upstream read built, spelled or wired outside engine/deps-read.ts, agents/_lib/deps-upstream.ts and its executor wiring, the reader reaching the network itself, or the deps-watch pass (agents/_lib/deps-watch*.ts) naming the reader or importing chatops/connectors/egress/federation/share or a network module (rule ${e.rule}); I66 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkIacAwsCredentialConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D54 an iac child's AWS credential or the HashiCorp Vault token read, or a credential request ledgered, outside connectors/lazy-mesh/iac-runner/iac-jit-{aws,vault}.ts (rule ${e.rule}); I68 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkHoneytokenSites(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D55 a place a planted decoy could leave through no longer looks for one, or a gateway logger built without scrubbedPino (rule ${e.rule}); I69 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkSupplyChain(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D56 the supply-chain evidence reached, stored or read outside its one module (rule ${e.rule}); I70 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkSealedVaultConfinement(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D57 the sealed vault or the machine key opened outside vault/factory.ts and the setup role, or CREDENTIALS_DIRECTORY read elsewhere (rule ${e.rule}); I71 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkAccessReview(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D58 the access review runs another AWS command, or its rows are written or read outside their one module (rule ${e.rule}); I72 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkIdentityEvents(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D59 Okta's events stored, read or indexed outside their one table and its doors (rule ${e.rule}); I73 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkGithubSecretAlerts(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D60 the secret GitHub found is asked for outside its one request file, not hidden, or read (rule ${e.rule}); I74 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkThreatRecords(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D61 incident records read past incident/outage-records.ts, or a security threat's record reached outside the owner's doors (rule ${e.rule}); I75 regression: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkServiceErasure(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::D24 a service's rows are erased outside the one list (rule ${e.rule}) - connector remove and data delete both go through eraseServiceRows (index/service-erasure.ts), and only it deletes a service's items: ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkProfilePaths(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::a file outside the list names runtimeDir or baseConfigDir, or works out the active profile outside the path resolver (rule ${e.rule}, scripts/structure-audit/invariants/profile-paths.ts): ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  if (mode === "binary-only" || mode === "all") {
    const v = checkWriteTransactions(files);
    for (const e of v) {
      console.error(
        `::error file=${e.file},line=${e.line}::a transaction opened on the handle can fail at once with "database is locked"; use dbTransaction, or dbDeferredTransaction when it only reads (rule ${e.rule}, scripts/structure-audit/invariants/write-transactions.ts): ${e.snippet}`,
      );
    }
    if (v.length > 0) exit = 1;
  }
  return exit;
}
