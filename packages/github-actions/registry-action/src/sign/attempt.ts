/** One attempt: read the branch, build the new index, sign it and push it. */

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  alreadyCarried,
  codeUnitCompare,
  publisherKeyFingerprint,
  RegistryError,
  type RegistryExtensionEntry,
  type RegistryIndex,
  readRegistryReportUrl,
  signRegistryRequest,
  type TrustStatement,
  trustStatementId,
  verifyRegistryIndexPinned,
} from "../../../../registry-format/src/index.ts";
import {
  admitStatements,
  assertSignedIntact,
  extensionDirs,
  type Skipped,
  validateUnsigned,
} from "../candidates.ts";
import type * as gitTree from "../git-tree.ts";
import {
  CONFIG_FILE,
  INDEX_FILE,
  loosens,
  PAGES_BRANCH,
  PAGES_REF,
  readConfigAt,
  readRequestFiles,
  readVerifiedIndex,
} from "../registry-state.ts";
import { commitSite, type SiteFile } from "../site-commit.ts";
import { takeCandidate } from "./take-candidate.ts";
import type { Added, Attempt, Batch, SignDeps, SignOptions, SignRun } from "./types.ts";

/** One attempt, from a fresh fetch to a commit ready to push. Throws on any refusal. */
export async function attemptSign(
  opts: SignOptions & { defaultBranch: string },
  run: SignRun,
  deps: SignDeps,
): Promise<Attempt> {
  const { seed, rootKey } = run;
  const { git } = deps;
  const cwd = opts.workspace;
  const mainRef = `origin/${opts.defaultBranch}`;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });

  const index = await readVerifiedIndex(git, cwd);
  if (index.rootKey !== rootKey) {
    throw new Error(
      `refusing to sign: the root-key input (public key fingerprint ${publisherKeyFingerprint(rootKey)}) is not this registry's root key (fingerprint ${publisherKeyFingerprint(index.rootKey)})`,
    );
  }

  const config = readConfigAt(git, mainRef, cwd);
  if (config === undefined) {
    throw new Error(`refusing to sign: ${opts.defaultBranch} has no ${CONFIG_FILE}`);
  }
  const pagesConfig = readConfigAt(git, PAGES_REF, cwd);
  if (pagesConfig !== undefined && loosens(pagesConfig.config, config.config)) {
    throw new Error(
      `refusing to sign: ${opts.defaultBranch}'s ${CONFIG_FILE} loosens the rules the last signed run used (requirePublisherNamespace true -> false); loosening is a maintainer action done by hand`,
    );
  }

  const { dirs, paths } = extensionDirs(git, mainRef, cwd);
  const signedDirs = assertSignedIntact(git, index, mainRef, paths, cwd, "sign");

  // Statements first: a rotation and the first version signed by the new key land together.
  const skipped: Skipped[] = [];
  const admission = admitStatements(git, index, mainRef, cwd, skipped);
  const extensions: Record<string, RegistryExtensionEntry> = { ...index.extensions };
  const publishedAt = git.commitTime(mainRef, { cwd });
  const added: Added[] = [];
  const files: SiteFile[] = [{ path: CONFIG_FILE, bytes: config.bytes }];
  const work = mkdtempSync(join(deps.tmpdir(), "nimbus-registry-sign-"));
  const batch: Batch = { extensions, files, added, skipped, publishedAt, work };
  try {
    for await (const o of validateUnsigned({
      git,
      validate: deps.validate,
      ref: mainRef,
      cwd,
      dirs,
      signedDirs,
      config: config.config,
      work,
      bindings: () => ({ ...admission.index, extensions }),
    })) {
      if (o.kind === "skipped") {
        skipped.push({ dir: o.dir, reason: o.reason });
        continue;
      }
      // sequential by design - one gh call at a time, inside the same sequential loop as validate
      await takeCandidate(o, batch, run, opts, deps);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // After the extension loop, so a takedown may target an id this very run adds.
  const requested = await signRequests(
    git,
    { ...admission.index, extensions },
    { ref: mainRef, cwd, seed, issuedAt: publishedAt },
    skipped,
  );
  const reportUrl = reportUrlFor(index, opts.repository);
  const statements = [...admission.admitted, ...requested].map(trustStatementId);
  let sequence = index.sequence;
  if (added.length > 0 || statements.length > 0 || reportUrl !== undefined) {
    // Carry every field this action does not manage (e.g. `packs`) through: rebuilding the index
    // from a fixed field list would drop them under a signature that still verifies. The admitted
    // index carries the statements, old and new.
    const { signature: _previousSignature, ...carried } = admission.index;
    const priorStatements = Array.isArray(carried.statements) ? carried.statements : [];
    const signed = await deps.sign(
      {
        ...carried,
        ...(requested.length > 0 && { statements: [...priorStatements, ...requested] }),
        ...(reportUrl !== undefined && { reportUrl }),
        format: 1,
        sequence: index.sequence + 1,
        generatedAt: new Date().toISOString(),
        extensions,
      },
      seed,
    );
    // What a client will do first: verify it against the root key it pinned.
    await verifyRegistryIndexPinned(signed, rootKey);
    sequence = signed.sequence;
    files.push({
      path: INDEX_FILE,
      bytes: new TextEncoder().encode(`${JSON.stringify(signed, null, 2)}\n`),
    });
  }
  const parent = git.commitOf(PAGES_REF, { cwd });
  const message = commitMessage(added, statements, sequence, opts.defaultBranch);
  return {
    commit: commitSite(parent, files, message, cwd),
    added,
    statements,
    skipped,
    sequence,
  };
}

/**
 * Signs each maintainer request on `ref` whose block the index does not already carry (by meaning,
 * against statements verifying under the index's own root), with the registry root seed. Invalid
 * requests land in `skipped`; a request signed earlier, or a renamed copy of one, adds nothing.
 */
async function signRequests(
  git: typeof gitTree,
  index: RegistryIndex,
  at: { ref: string; cwd: string; seed: Uint8Array; issuedAt: string },
  skipped: Skipped[],
): Promise<TrustStatement[]> {
  const files = readRequestFiles(git, at.ref, at.cwd);
  for (const f of files.skipped) skipped.push({ dir: f.path, reason: f.reason });
  const signed: TrustStatement[] = [];
  let current: RegistryIndex = index;
  for (const f of [...files.requests].sort((a, b) => codeUnitCompare(a.name, b.name))) {
    if (alreadyCarried(current, f.request)) continue;
    try {
      // Sequential by design: each request is checked against the ones signed before it.
      const s = await signRegistryRequest(f.request, current, at.seed, at.issuedAt); // NOSONAR S9382 sequential by design
      signed.push(s);
      const prior = Array.isArray(current.statements) ? current.statements : [];
      current = { ...current, statements: [...prior, s] };
    } catch (e) {
      if (!(e instanceof RegistryError)) throw e;
      skipped.push({ dir: f.path, reason: e.message });
    }
  }
  return signed;
}

/** The report URL to set: this repository's issue form, only when the index has none yet. */
function reportUrlFor(index: RegistryIndex, repository: string | undefined): string | undefined {
  if (repository === undefined || readRegistryReportUrl(index) !== undefined) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repository)) return undefined;
  return `https://github.com/${repository}/issues/new`;
}

function commitMessage(
  added: readonly Added[],
  statements: readonly string[],
  sequence: number,
  defaultBranch: string,
): string {
  if (added.length === 0 && statements.length === 0) {
    return `Copy ${CONFIG_FILE} from ${defaultBranch}`;
  }
  const parts = [
    ...added.map(versionRef),
    ...statements.map((id) => `statement ${id.slice(0, 12)}`),
  ];
  return `Sign ${parts.join(", ")} (sequence ${String(sequence)})`;
}

/** `<id>@<version>`. */
export function versionRef(x: { id: string; version: string }): string {
  return `${x.id}@${x.version}`;
}
