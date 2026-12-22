/**
 * What the install door adds to the owner's approval and to the installed row about a verified
 * package: the key change, provenance, liveness and registry evidence. All of it is shown or
 * recorded; none of it decides whether the package installs.
 */

import { isStarterPack, type VersionProvenance } from "@nimbus-dev/registry-format";
import type {
  ExtensionInstallApprovalRequest,
  ExtensionInstallApprover,
} from "../install-from-local.ts";
import {
  type PlannedPackage,
  planPermissionsUnion,
  renderInstallPlan,
  withNeedsBlock,
} from "../install-plan-text.ts";
import { keyChangeNote } from "../trust/publisher-key-decision.ts";
import type { InstallFromRegistryDeps, VerifiedRegistryPackage } from "./install-types.ts";
import { recordInstalledProvenance } from "./installed-provenance.ts";
import { readProvenanceRecheck, recheckedProvenanceNote } from "./provenance-recheck.ts";
import type { ProvenanceRecheck } from "./provenance-verify.ts";
import { readRegistryLiveness } from "./registry-liveness.ts";
import {
  checkedEvidence,
  evidenceApprovalFields,
  type VersionEvidence,
} from "./version-evidence.ts";

/**
 * The plan fields of `request` with the root's entry patched (a key change the root's fetch found):
 * the structured `plan` and the rendered `planText` agree with the request's own fields.
 */
function planWithRoot(
  request: ExtensionInstallApprovalRequest,
  patch: Partial<PlannedPackage>,
): Pick<ExtensionInstallApprovalRequest, "plan" | "planText"> {
  if (request.plan === undefined) return {};
  const plan = request.plan.map((p) => (p.id === request.id ? { ...p, ...patch } : p));
  return {
    plan,
    // Re-rendered with the same `Needs:` block, so the patched prompt never drops a requirement.
    planText: withNeedsBlock(
      renderInstallPlan(plan, request.planPermissions ?? planPermissionsUnion(plan)),
      request.connectorRequirements,
    ),
  };
}

/** The approver, showing a publisher key change (fingerprints, and what vouched for it) when there is one. */
export function withKeyChange(
  approve: ExtensionInstallApprover,
  pc: VerifiedRegistryPackage["publisherChange"],
): ExtensionInstallApprover {
  if (pc === null) return approve;
  const change = {
    publisherChange: { ...pc.change, via: pc.via },
    publisherChangeNote: keyChangeNote(pc.change, pc.via),
  };
  return (request) => approve({ ...request, ...change, ...planWithRoot(request, change) });
}

/**
 * The approver, showing the version's registry-verified build provenance when there is one, and
 * what the offline re-check of its Sigstore bundle found when that ran.
 */
export function withProvenance(
  approve: ExtensionInstallApprover,
  provenance: VersionProvenance | null,
  registry: string,
  recheck: ProvenanceRecheck | undefined,
): ExtensionInstallApprover {
  if (provenance === null) return approve;
  return (request) =>
    approve({
      ...request,
      provenance,
      provenanceNote: recheckedProvenanceNote(provenance, registry, recheck),
      ...(recheck === undefined ? {} : { provenanceRecheck: recheck }),
    });
}

/**
 * The approver, stating the package's evidence (tested, history, checks) when it has some, and
 * scoping it to the root when the plan installs more than one package.
 */
export function withEvidence(
  approve: ExtensionInstallApprover,
  evidence: VersionEvidence | undefined,
): ExtensionInstallApprover {
  if (evidence === undefined) return approve;
  return (request) =>
    approve({
      ...request,
      ...evidenceApprovalFields(evidence, request.id, request.plan?.length ?? 1),
    });
}

/**
 * The package with its Checked line filled from the registry's signed liveness file (I51). Called
 * by the install door only, never by `fetchVerifiedRegistryPackage` (the migration engine calls
 * that and never shows evidence). The read never throws and has its own deadline; the result only
 * replaces the text of `evidence.checked`, so the install outcome is the same whatever it says.
 */
export async function withLivenessEvidence(
  deps: InstallFromRegistryDeps,
  pkg: VerifiedRegistryPackage,
): Promise<VerifiedRegistryPackage> {
  if (pkg.evidence === undefined) return pkg;
  const liveness =
    // A starter pack runs nothing, so its line reads "not checked" whatever the file says: no request.
    pkg.index === undefined || isStarterPack(pkg.manifest)
      ? undefined
      : await readRegistryLiveness(
          {
            ...deps.fetch,
            db: deps.db,
            ...(deps.livenessTimeoutMs === undefined
              ? {}
              : { livenessTimeoutMs: deps.livenessTimeoutMs }),
          },
          pkg.reg,
          pkg.index,
          pkg.id,
          pkg.version,
        );
  return {
    ...pkg,
    evidence: {
      ...pkg.evidence,
      checked: checkedEvidence({
        registry: pkg.reg.name,
        starterPack: isStarterPack(pkg.manifest),
        liveness,
        now: deps.fetch.now(),
      }),
    },
  };
}

/**
 * Records what the install showed of the package's provenance on its `extension` row (slice 2),
 * only when it showed provenance and the signed entry names the package hash. Evidence only.
 */
export function keepInstalledProvenance(
  deps: InstallFromRegistryDeps,
  pkg: VerifiedRegistryPackage,
): void {
  if (pkg.provenance === null) return;
  const entry = pkg.index?.extensions[pkg.id]?.versions[pkg.version];
  if (entry === undefined) return;
  recordInstalledProvenance(
    deps.db,
    pkg.id,
    {
      v: 1,
      version: pkg.version,
      registry: pkg.reg.name,
      packageSha256: entry.packageSha256,
      provenance: pkg.provenance,
      ...(pkg.provenanceRecheck === undefined ? {} : { recheck: pkg.provenanceRecheck }),
      checkedAt: pkg.provenanceCheckedAt ?? deps.fetch.now(),
    },
    pkg.provenanceBundle ?? null,
  );
}

/**
 * The package with the offline re-check of its provenance bundle (install door only, after the
 * liveness read): unchanged when there is no provenance, no index or no bundle reference.
 */
export async function withProvenanceRecheck(
  deps: InstallFromRegistryDeps,
  pkg: VerifiedRegistryPackage,
): Promise<VerifiedRegistryPackage> {
  const out = await readProvenanceRecheck(
    { ...deps.fetch, db: deps.db },
    {
      id: pkg.id,
      version: pkg.version,
      reg: pkg.reg,
      provenance: pkg.provenance,
      versionEntry: pkg.index?.extensions[pkg.id]?.versions[pkg.version],
    },
  );
  if (out === undefined) return pkg;
  return {
    ...pkg,
    provenanceRecheck: out.recheck,
    // When the re-check ran, not when the install later committed (the owner may take a while).
    provenanceCheckedAt: deps.fetch.now(),
    ...(out.bundle === undefined ? {} : { provenanceBundle: out.bundle }),
  };
}
