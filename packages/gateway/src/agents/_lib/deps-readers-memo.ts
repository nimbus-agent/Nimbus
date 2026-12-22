/**
 * Per-brief memoisation of the deps readers (Phase 12 slice 7): a grouped PR's bumps share a repo, its roots, its
 * imports and its revert candidates, so each is read once per brief. The cache lives as long as the returned object.
 */
import type { DepsReaders } from "./deps-queries.ts";

function memo<A extends readonly unknown[], R>(
  fn: (...args: A) => R,
  key: (...args: A) => string,
): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const k = key(...args);
    if (cache.has(k)) return cache.get(k) as R;
    const v = fn(...args);
    cache.set(k, v);
    return v;
  };
}

const once = <R>(fn: () => R): (() => R) => memo(fn, () => "");
const NUL = "\u0000";

export function memoDepsReaders(r: DepsReaders): DepsReaders {
  return {
    openBotPrs: r.openBotPrs,
    mergedBotPrs: once(r.mergedBotPrs),
    serviceViews: once(r.serviceViews),
    rootsForRepo: memo(r.rootsForRepo, (repo) => repo.toLowerCase()),
    codeImports: memo(r.codeImports, (roots) => (roots === null ? "*" : `=${roots.join(NUL)}`)),
    declaredIn: memo(r.declaredIn, (roots, pkg) => `${roots.join(NUL)}${NUL}${NUL}${pkg}`),
    fileOwner: memo(r.fileOwner, (root, rel) => `${root}${NUL}${rel}`),
    findingGroups: once(r.findingGroups),
    revertCandidates: memo(r.revertCandidates, (repo) => repo.toLowerCase()),
    incidentRecords: memo(r.incidentRecords, (svc) => svc),
    undatedIncident: memo(r.undatedIncident, (svc) => svc),
    hasAnyIncidentRecord: once(r.hasAnyIncidentRecord),
    ciRunsByHeadSha: memo(r.ciRunsByHeadSha, (repo, sha) => `${repo.toLowerCase()}${NUL}${sha}`),
    ciRunsByBranch: memo(r.ciRunsByBranch, (repo, b) => `${repo.toLowerCase()}${NUL}${b}`),
  };
}
