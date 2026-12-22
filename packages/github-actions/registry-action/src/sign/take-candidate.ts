/** Adds one merged candidate version to the index being built, with its provenance. */

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  judgeScoreEntry,
  provenanceBundlePath,
  type VersionProvenance,
} from "../../../../registry-format/src/index.ts";
import { addVersion, type CandidateOutcome } from "../candidates.ts";
import { ghProvenance, type VerifyPackage, verifyNeverThrowing } from "../provenance.ts";
import type { ActionIo } from "../report.ts";
import type { Batch, ProvenanceMemo, SignDeps, SignOptions, SignRun } from "./types.ts";

const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/**
 * The provenance to record for a version this run adds (spec G8): only when its manifest declares
 * a repository, verified over the very package bytes the entry hashes. Never blocks: a failure is
 * one warning and no `provenance`.
 */
async function provenanceFor(
  v: { id: string; version: string; repository?: string; packageSha256: string },
  packageBytes: Uint8Array,
  at: { work: string; verifiedAt: string },
  deps: { io: ActionIo; verify: VerifyPackage },
  memo: ProvenanceMemo,
): Promise<{ provenance: VersionProvenance; bundle?: string } | undefined> {
  if (v.repository === undefined) return undefined;
  let r = memo.get(v.packageSha256);
  if (r === undefined) {
    r = await verifyNeverThrowing(deps.verify, {
      pkgPath: join(at.work, `provenance-${v.packageSha256}.tgz`),
      packageBytes,
      repository: v.repository,
      verifiedAt: at.verifiedAt,
    });
    memo.set(v.packageSha256, r);
    if (!r.ok) {
      deps.io.annotate(
        "warning",
        `no provenance for ${v.id}@${v.version} (repository ${v.repository}): ${r.reason}; signed without it`,
      );
    }
  }
  // A memo hit from an earlier attempt is re-stamped with THIS attempt's commit time.
  if (!r.ok) return undefined;
  const provenance = { ...r.provenance, verifiedAt: at.verifiedAt };
  return r.bundle === undefined ? { provenance } : { provenance, bundle: r.bundle };
}

/**
 * Take one validated candidate into the batch: skipped when its eval score does not qualify it
 * (and then NOT added to the bindings, so a later candidate cannot bind to it), otherwise added
 * with its provenance and quality.
 */
export async function takeCandidate(
  o: Extract<CandidateOutcome, { kind: "valid" }>,
  b: Batch,
  run: SignRun,
  opts: SignOptions,
  deps: SignDeps,
): Promise<void> {
  const { candidate, verdict: v } = o;
  const q = judgeScoreEntry(run.scores, v);
  if (!q.ok) {
    b.skipped.push({ dir: o.dir, reason: q.reason });
    return;
  }
  if (q.baselineIgnored !== undefined) {
    deps.io.annotate("warning", `${v.id}@${v.version}: ${q.baselineIgnored}`);
  }
  const base = `extensions/${v.id}/${v.version}`;
  const proven = await provenanceFor(
    v,
    candidate.packageBytes,
    { work: b.work, verifiedAt: b.publishedAt },
    { io: deps.io, verify: deps.provenance ?? ghProvenance(opts.githubToken ?? "") },
    run.memo,
  );
  // The attestation's Sigstore bundle is published beside the package and pinned by the signed
  // entry, so a client can re-verify the provenance offline (it is never trusted here).
  const bundleBytes =
    proven?.bundle === undefined ? undefined : new TextEncoder().encode(proven.bundle);
  const bundlePath = provenanceBundlePath(v.id, v.version);
  const bundleRef =
    bundleBytes === undefined ? {} : { bundle: bundlePath, bundleSha256: sha256Hex(bundleBytes) };
  const provenance = proven === undefined ? undefined : { ...proven.provenance, ...bundleRef };
  addVersion(b.extensions, v, b.publishedAt, {
    ...(provenance !== undefined && { provenance }),
    ...(q.quality !== undefined && { quality: q.quality }),
    ...(q.baseline !== undefined && { baseline: q.baseline }),
  });
  b.files.push(
    { path: `${base}/manifest.json`, bytes: candidate.manifestBytes },
    { path: `${base}/package.tgz`, bytes: candidate.packageBytes },
  );
  if (bundleBytes !== undefined) b.files.push({ path: bundlePath, bytes: bundleBytes });
  b.added.push({
    id: v.id,
    version: v.version,
    channel: v.channel,
    ...(q.quality !== undefined && { quality: q.quality }),
    ...(q.baseline !== undefined && { baseline: q.baseline }),
  });
}
