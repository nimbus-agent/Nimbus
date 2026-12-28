/** What the owner is shown under `extension.run`. It states the grant and decides nothing. */

import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import type { ExtensionRow } from "../automation/extension-store.ts";
import { type ResolvedRunCredentials, sortedNames } from "./extension-credentials.ts";
import { previewFileGrants } from "./extension-file-preview.ts";
import { describeNetworkReach } from "./extension-reach.ts";
import type { ExtensionRunGrantEnv, ResolvedRunGrants } from "./extension-run-grants.ts";
import type { ExtensionManifest } from "./manifest.ts";
import type { RunConsentEvidence } from "./run-approval-types.ts";
import type { TrustBlock } from "./trust/trust-blocks.ts";
/**
 * What the owner sees under `extension.run`. Exported for its redaction test.
 *
 * The publisher field is `fingerprint`, NOT `keyFingerprint`: the consent display and the audit row
 * both redact any field whose NAME contains "key" (`engine/executor/consent-display.ts` `SENSITIVE_PAYLOAD_KEY`), which
 * would hide the one value that tells two publishers with the same id apart. Same name and shape as
 * the install prompt's (`install-from-local.ts`), which hit this first.
 */
export type RunConsentSubject = {
  readonly row: ExtensionRow;
  readonly manifest: ExtensionManifest;
  readonly serviceId: string;
  readonly treeDigest: string;
  readonly grants: ResolvedRunGrants;
  readonly modelAccess: boolean;
  readonly credentials: ResolvedRunCredentials;
  readonly reusesConnector?: string | undefined;
  /** I48: the current blocks, shown so the approval acknowledges each one by statement id. */
  readonly trustBlocks?: readonly TrustBlock[];
  /**
   * I52: set only when the owner narrowed the network; everything the manifest declares, shown
   * beside the narrowed `grants.network` so the owner sees what is left out.
   */
  readonly declaredNetwork?: readonly string[] | undefined;
};

export function buildRunConsentPayload(
  subject: RunConsentSubject,
  env: ExtensionRunGrantEnv,
  evidence: RunConsentEvidence,
): Record<string, unknown> {
  const {
    row,
    manifest,
    serviceId,
    treeDigest,
    grants,
    modelAccess,
    credentials,
    reusesConnector,
    trustBlocks = [],
    declaredNetwork,
  } = subject;
  let installPath = row.install_path;
  try {
    // Canonical, like every resolved grant beside it, so the prompt shows one path form.
    installPath = env.realpath(row.install_path);
  } catch {
    // Keep the stored spelling; assertRunnable already proved the package is on disk.
  }
  return {
    id: row.id,
    version: row.version,
    serviceId,
    publisher:
      manifest.publisher === undefined
        ? "unsigned"
        : {
            id: manifest.publisher.id,
            fingerprint: publisherKeyFingerprint(manifest.publisher.key),
          },
    treeDigest,
    network: [...grants.network],
    // I52: a narrowed grant shows what the manifest declares beside it. No field name here contains
    // "key" or "credential" (both are redacted from the prompt and the audit row).
    ...(declaredNetwork === undefined
      ? {}
      : { declaredNetwork: [...declaredNetwork], networkNarrowed: true }),
    // What the network grant reaches on THIS machine, from the sandbox's live posture: the host list
    // above is not a bound where the sandbox cannot filter by host. Worded by the same function as
    // the migration and install prompts.
    networkAccess: describeNetworkReach(evidence.sandbox, grants.network).text,
    // What the path grants do here, through the approval's own check, including a broad grant.
    fileAccess: previewFileGrants({ read: [...grants.read], write: [...grants.write] }, env, {
      installPath,
      homeDir: evidence.homeDir,
    }).text,
    read: [...grants.read],
    write: [...grants.write],
    // The runtime's own read paths, added at every spawn, read-only. Shown, never stored (spec § 11
    // item 7). The install path is NOT among them: the extension is never granted its install tree.
    runtimeRead: [...env.runtimeReadPaths],
    // Where the code actually runs from (I43, `extension-stage.ts`): a copy re-digested against the
    // approved digest at every spawn, inside the working directory the sandbox lets it write.
    runsFrom: `a verified per-spawn copy of ${installPath}, in the extension's own writable working directory`,
    modelAccess,
    // The credentials the extension will receive: names and env vars ONLY — never a Vault key (which
    // would name a legacy connector's keyspace) and never a value. NOT named `credentials`: both the
    // consent display and the audit row redact any field whose name contains "credential", which
    // would hide exactly what the owner is being asked to grant.
    vaultEnv: sortedNames(credentials).map((name) => ({ name, env: credentials[name]?.env ?? "" })),
    ...(manifest.sync === undefined
      ? {}
      : {
          sync: `this extension syncs into your local index (item types: ${manifest.sync.itemTypes.join(", ")})`,
        }),
    // Bound through the continuity table: the extension reads an EXISTING connector's credential.
    // The legacy service id only — never its Vault key. Not named with "credential" for the same
    // redaction reason as `vaultEnv`.
    ...(reusesConnector === undefined ? {} : { reusesConnector }),
    // I48: what blocks this extension, so approving it is an informed override. No field name here
    // contains "key" or "credential" (both are redacted from the prompt and the audit row).
    ...(trustBlocks.length === 0
      ? {}
      : {
          trustBlocks: trustBlocks.map((b) => ({
            statementId: b.statementId,
            kind: b.kind,
            issuer: b.issuer,
            registry: b.registry,
            reason: b.reason,
            issuedAt: b.issuedAt,
          })),
        }),
  };
}
