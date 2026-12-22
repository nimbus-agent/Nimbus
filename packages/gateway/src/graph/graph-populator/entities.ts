/** Reading item metadata, and upserting the repo, workspace and author entities an item hangs from. */

import type { Database } from "bun:sqlite";
import { usableActorEmail } from "../../connectors/actor-email.ts";
import { resolvePersonForSync } from "../../people/linker.ts";
import { upsertGraphEntityNamespaced, upsertGraphRelation } from "../relationship-graph.ts";
import type { IndexedItemGraphInput } from "./types.ts";

export function stringField(meta: Record<string, unknown>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

export function stringArrayField(meta: Record<string, unknown>, key: string): string[] {
  const v = meta[key];
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
    : [];
}

export function repoPathFromMetadata(meta: Record<string, unknown>): string | undefined {
  return stringField(meta, "repo") ?? stringField(meta, "project");
}

/**
 * Upsert the `repo` entity a row belongs to, or undefined when it names none.
 *
 * CO-OWNED with ownership: `ownership/ownership-pass.ts` writes the same
 * `<service>:<owner>/<name>` external id from `bindRootRemote`, so this write must be
 * NAMESPACED — `metadata: {}` clears our OWN "symbols" namespace and leaves "ownership"
 * untouched, which is not a no-op. One definition rather than one per item type, because that
 * namespacing is the part a copy gets wrong silently.
 *
 * Returns the entity id and writes NO relation: the verb and the direction differ per item type
 * (a PR `targets` its repo, an issue `belongs_to` one) and belong at the call site where a reader
 * is looking for them.
 */
export function upsertRepoEntityFor(
  db: Database,
  row: IndexedItemGraphInput,
): { repoFull: string; entityId: string } | undefined {
  const repoFull = repoPathFromMetadata(row.metadata);
  if (repoFull === undefined) return undefined;
  const entityId = upsertGraphEntityNamespaced(db, {
    type: "repo",
    externalId: `${row.service}:${repoFull}`,
    label: repoFull,
    service: row.service,
    writer: "symbols",
    metadata: {},
  });
  return { repoFull, entityId };
}

/**
 * Upsert the `workspace` entity for a local repo root, or undefined when there is none.
 *
 * Co-owned exactly as `upsertRepoEntityFor` above is — `ownership-pass.ts` writes the same
 * `filesystem:<root>` external id — and namespaced for the same reason.
 */
export function upsertWorkspaceEntityFor(
  db: Database,
  repoRoot: string | undefined,
): string | undefined {
  if (repoRoot === undefined) return undefined;
  return upsertGraphEntityNamespaced(db, {
    type: "workspace",
    externalId: `filesystem:${repoRoot}`,
    label: repoRoot,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
}

/**
 * Upsert the `person` entity for a row's author, or undefined when none is recorded.
 *
 * The label prefers the resolved person, then the provider handle the row carried, and only then
 * falls back to the raw id — showing an opaque id is the last resort, not the default.
 */
export function upsertAuthorEntityFor(
  db: Database,
  row: IndexedItemGraphInput,
): { authorId: string; entityId: string } | undefined {
  const authorId = row.authorId;
  if (authorId === null || authorId === "") return undefined;
  const label = personDisplayName(db, authorId) ?? stringField(row.metadata, "user") ?? authorId;
  const entityId = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: authorId,
    label,
    service: row.service,
    writer: "symbols",
    metadata: {},
  });
  return { authorId, entityId };
}

export function personDisplayName(db: Database, personId: string): string | null {
  const row = db.query("SELECT display_name FROM person WHERE id = ?").get(personId) as
    | { display_name: string | null }
    | null
    | undefined;
  const trimmed = row?.display_name?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : null;
}

/**
 * Resolve one actor email to a person and link it to `toEntityId`.
 *
 * Two distinct id spaces meet here and must not be conflated:
 * `resolvePersonForSync` returns a `person.id` (a UUID), while
 * `upsertGraphRelation`'s endpoints are `graph_entity.id` values (SHA-256, via
 * `deterministicGraphEntityId`). The person UUID is the graph entity's
 * `external_id`, never its `id` — that is also what lets `catchup.ts:325` match
 * `pe.external_id = ?` against a person id.
 *
 * `usableActorEmail` gates the call because `resolvePersonForSync` CREATES a
 * person row for whatever it is handed, and a junk row outlives the sync.
 */
export function linkActorToEntity(
  db: Database,
  row: IndexedItemGraphInput,
  toEntityId: string,
  rawEmail: unknown,
  relationType: string,
  now: number,
): void {
  const email = usableActorEmail(rawEmail);
  if (email === null) return;
  const personId = resolvePersonForSync(db, { canonicalEmail: email });
  if (personId === null) return;
  const personEntityId = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: personId,
    label: personDisplayName(db, personId) ?? email,
    service: row.service,
    writer: "symbols",
    metadata: {},
  });
  upsertGraphRelation(db, personEntityId, toEntityId, relationType, now);
}
