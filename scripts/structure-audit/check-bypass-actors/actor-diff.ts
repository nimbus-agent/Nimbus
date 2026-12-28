/** Compares the bypass actors GitHub reports with the declared ones. */

import { type BypassActor, isSupportedActor, NULL_ID_ACTOR_TYPES } from "./declared-bypass.ts";

export interface AuditResult {
  ok: boolean;
  errors: string[];
}

/** Stable identity of an actor INCLUDING its mode — an omitted id equals an explicit null. */
export function actorKey(actor: BypassActor): string {
  return `${actor.actor_type}:${actor.actor_id ?? "null"}:${actor.bypass_mode}`;
}

/** Identity WITHOUT the mode, so a mode change reports as a change, not add+remove. */
function actorIdentity(actor: BypassActor): string {
  return `${actor.actor_type}:${actor.actor_id ?? "null"}`;
}

/**
 * Identity keys that occur more than once in an actor array.
 *
 * `new Map(array.map(...))` silently keeps only the LAST entry for a repeated
 * key — a duplicate identity (e.g. the same actor listed twice with different
 * `bypass_mode`s) would otherwise be discarded with no signal, and which entry
 * "wins" depends on array order. Both sides of the diff must be checked before
 * either is turned into a Map.
 */
function duplicateIdentities(actors: BypassActor[]): string[] {
  const counts = new Map<string, number>();
  for (const actor of actors) {
    const id = actorIdentity(actor);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
}

/**
 * Pure diff — the whole verdict, so both gates share it and neither needs network.
 * Gate 1 passes live `gh` data as `observed`; Gate 2 passes the attested snapshot.
 *
 * Findings are directional because the repairs differ: "someone added an override"
 * is a different job from "an intended override was removed".
 */
export function diffBypassActors(
  repos: string[],
  declared: Record<string, BypassActor[]>,
  observed: Record<string, BypassActor[]>,
): AuditResult {
  const errors: string[] = [];

  for (const repo of repos) {
    const want = declared[repo];
    if (want === undefined) {
      errors.push(`${repo}: not declared in bypass.by_repo`);
      continue;
    }
    const got = observed[repo];
    if (got === undefined) {
      errors.push(`${repo}: no observed bypass_actors`);
      continue;
    }

    // A duplicate identity must never be silently resolved by `Map` keeping the
    // last entry — that would discard the most permissive bypass_mode with no
    // signal, and the surviving entry would depend on array order. Checked on
    // BOTH sides before either is turned into a Map.
    const wantDupes = duplicateIdentities(want);
    if (wantDupes.length > 0) {
      for (const id of wantDupes) {
        errors.push(
          `${repo}: duplicate declared bypass actor identity ${id} in bypass.by_repo.${repo}`,
        );
      }
      continue;
    }
    const gotDupes = duplicateIdentities(got);
    if (gotDupes.length > 0) {
      for (const id of gotDupes) {
        errors.push(
          `${repo}: duplicate observed bypass actor identity ${id} — cannot safely diff against declared intent`,
        );
      }
      continue;
    }

    // An actor we cannot render human-checkably is a hard error, never silently
    // normalized — otherwise a Team bypass, or a null-id type carrying a numeric
    // id, added in the UI reads green. The two cases get DISTINCT messages: an
    // unknown/non-null-id type is a type problem, but a null-id type carrying a
    // numeric actor_id is a reviewability problem, not a type problem — saying
    // "unknown type" there would misdescribe the defect.
    const unsupported = got.filter((a) => !isSupportedActor(a));
    if (unsupported.length > 0) {
      for (const actor of unsupported) {
        errors.push(
          NULL_ID_ACTOR_TYPES.includes(actor.actor_type)
            ? `${repo}: unsupported bypass actor type ${actor.actor_type} with a numeric actor_id (${actor.actor_id}) — a numeric id is not human-reviewable in a PR diff`
            : `${repo}: unsupported bypass actor type ${actor.actor_type} (id ${actor.actor_id ?? "null"}) — declared bypass intent supports only null-id org-level actors`,
        );
      }
      continue;
    }

    const wantById = new Map(want.map((a) => [actorIdentity(a), a]));
    const gotById = new Map(got.map((a) => [actorIdentity(a), a]));

    for (const [identity, actor] of gotById) {
      const expected = wantById.get(identity);
      if (expected === undefined) {
        errors.push(`${repo}: unexpected bypass actor: ${actorKey(actor)}`);
        continue;
      }
      if (expected.bypass_mode !== actor.bypass_mode) {
        errors.push(
          `${repo}: ${identity} bypass_mode: expected ${expected.bypass_mode}, got ${actor.bypass_mode}`,
        );
      }
    }
    for (const [identity, actor] of wantById) {
      if (!gotById.has(identity)) {
        errors.push(`${repo}: missing declared bypass actor: ${actorKey(actor)}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
