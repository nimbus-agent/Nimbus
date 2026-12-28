// What came in, what went out and what changed version since the release, and which upgrade looks like a package that
// changed hands (its repository differs, or the earlier version was attested and this one is not).
import { githubRepositoryOf } from "../../supplychain/repository-name.ts";
import type { Advisory } from "../../supplychain/types.ts";
import type { ChangedRow, EvidenceRow } from "./supply-chain-rows.ts";
import type { ChangeKind, SuspectUpgrade } from "./supply-chain-types.ts";

/** Every row of one package in one manifest. */
export interface ChangeGroup {
  readonly kind: ChangeKind;
  readonly first: ChangedRow;
  /** Of what is there now; of what went out only when nothing came in. */
  readonly scope: ChangedRow["scope"];
  readonly added: readonly ChangedRow[];
  readonly removed: readonly ChangedRow[];
  readonly advisories: readonly Advisory[];
}

const advisoriesOf = (rows: readonly ChangedRow[]): Map<string, Advisory> =>
  new Map(rows.flatMap((r) => (JSON.parse(r.advisories_json) as Advisory[]).map((a) => [a.id, a])));

const SCOPE_ORDER = { runtime: 0, unknown: 1, development: 2 } as const;
const byScope = (a: { scope: ChangedRow["scope"] }, b: { scope: ChangedRow["scope"] }): number =>
  SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope];

/** Out and in of one package is a change of version. */
function kindOf(added: readonly ChangedRow[], removed: readonly ChangedRow[]): ChangeKind {
  if (removed.length === 0) return "added";
  return added.length === 0 ? "removed" : "changed";
}

function groupOf(rows: readonly ChangedRow[]): ChangeGroup[] {
  const [first] = rows;
  if (first === undefined) return [];
  const added = rows.filter((r) => r.change === "added");
  const removed = rows.filter((r) => r.change === "removed");
  const before = advisoriesOf(removed);
  const advisories = [...advisoriesOf(added).values()].filter((a) => !before.has(a.id));
  const kind = kindOf(added, removed);
  const [{ scope } = first] = (added.length === 0 ? removed : added).toSorted(byScope);
  return [{ kind, first, scope, added, removed, advisories }];
}

/** Runtime first, then the ones with a new advisory. */
export function groupChanges(rows: readonly ChangedRow[]): ChangeGroup[] {
  const keyOf = (r: ChangedRow): string => JSON.stringify([r.manifest, r.ecosystem, r.name]);
  const groups = [...Map.groupBy(rows, keyOf).values()].flatMap(groupOf);
  return groups.sort((a, b) => byScope(a, b) || b.advisories.length - a.advisories.length);
}

type Evidence = ReadonlyMap<string, EvidenceRow>;

function repositoryOf(row: ChangedRow, evidence: Evidence): string | undefined {
  const said = evidence.get(row.purl ?? "")?.repository ?? row.source_repository;
  return said === null ? undefined : githubRepositoryOf(said);
}

function suspectOf(group: ChangeGroup, evidence: Evidence): SuspectUpgrade | undefined {
  const [before] = group.removed;
  const [after] = group.added;
  // With several versions of one package on a side, which one replaced which is a guess.
  if (before === undefined || after === undefined) return undefined;
  if (group.removed.length > 1 || group.added.length > 1) return undefined;
  const was = repositoryOf(before, evidence);
  const now = repositoryOf(after, evidence);
  const moved =
    was !== undefined && now !== undefined && was.toLowerCase() !== now.toLowerCase()
      ? { before: was, now }
      : null;
  const state = evidence.get(after.purl ?? "")?.state;
  const lostAttestation =
    evidence.get(before.purl ?? "")?.state === "attested" &&
    (state === "none" || state === "unverified");
  if (moved === null && !lostAttestation) return undefined;
  return {
    ecosystem: after.ecosystem,
    name: after.name,
    from: before.version ?? "unknown",
    to: after.version ?? "unknown",
    repositories: moved,
    lostAttestation,
  };
}

/** One row a package, however many manifests name it. */
export function suspectUpgrades(
  groups: readonly ChangeGroup[],
  evidence: Evidence,
): SuspectUpgrade[] {
  const found = groups.flatMap((g) => suspectOf(g, evidence) ?? []);
  const keyOf = (s: SuspectUpgrade): string => JSON.stringify([s.ecosystem, s.name, s.from, s.to]);
  return [...new Map(found.map((s) => [keyOf(s), s])).values()];
}
