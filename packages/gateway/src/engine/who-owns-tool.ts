import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTool } from "@mastra/core/tools";

import { asRecord } from "../connectors/unknown-record.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { findDirectoryEntity, findFileEntity, ownersOf } from "../ownership/ownership-store.ts";
import { directoryOnDisk, resolveOwnershipPath } from "../ownership/ownership-target.ts";
import { lookupFileOwner } from "../servicecatalog/file-owner-lookup.ts";
import { withheld } from "./oncall-now-tool.ts";

/** The longest `path` the tool takes; a longer one is refused, not clipped (a clipped path is another file). */
export const WHO_OWNS_MAX_PATH_CHARS = 1024;
const AUTHORSHIP_TOP = 3;

const NOTE =
  "Report this result as it is. codeowners.status says what CODEOWNERS knows: found (owners, [] " +
  "meaning explicitly unowned), no_match, no_file, not_fetched, fetch_failed, unsupported_provider, " +
  "not_bound or no_repo; only found names owners, and the others are not 'nobody owns it'. " +
  "authorship is who wrote the lines (git blame), not who is accountable. An owner written as an " +
  "e-mail address is shortened to the part before the @, so it is not a handle. service.ambiguous " +
  "lists every service the repository is bound to: say it is one of them, never pick one.";

function pathArg(input: unknown): string | undefined {
  const raw = asRecord(input)?.["path"];
  if (typeof raw !== "string") return undefined;
  const p = raw.trim();
  return p === "" || p.length > WHO_OWNS_MAX_PATH_CHARS ? undefined : p;
}

/**
 * `who_owns`: who owns a file, from local data only — its CODEOWNERS answer, the service its root
 * rolls up to with that service's owners, and the top authorship owners from git blame. Read-only:
 * no provider call, no write. Its output reaches the model only through `wrapToolForLlm` in
 * `engine/agent.ts` (I11), never wrapped here. E-mail addresses are reduced to the part before the @,
 * as `oncall_now` does.
 */
export function createWhoOwnsTool(deps: {
  readonly localIndex: LocalIndex;
  readonly roots: () => readonly string[];
  readonly exists?: (p: string) => boolean;
  readonly isDirectory?: (p: string) => boolean | null;
}) {
  return createTool({
    id: "who_owns",
    description:
      "who_owns(path) — who owns a file in an indexed repository, from local data only: its CODEOWNERS owners (with the rule's line), the service it rolls up to and that service's owners, and the top authors by git blame. " +
      "Use this, never searchLocalIndex, for 'who owns <file>'. path is a file or directory, absolute or relative to an indexed root. " +
      "If codeowners.status is not found, say what it is (not fetched, no CODEOWNERS, could not be fetched); never present that as 'nobody owns it'.",
    execute: (inputData: unknown) =>
      Promise.try(() => {
        const path = pathArg(inputData);
        if (path === undefined) {
          return { refused: `path must be 1..${String(WHO_OWNS_MAX_PATH_CHARS)} characters` };
        }
        const roots = deps.roots();
        if (roots.length === 0) return { refused: "no indexed roots" };
        const resolved = resolveOwnershipPath(roots, path, deps.exists ?? existsSync);
        if (resolved === null) return { refused: "path is outside every indexed root" };
        const db = deps.localIndex.getDatabase();
        const file = findFileEntity(db, resolved.repoRoot, resolved.relPath);
        const entity = file ?? findDirectoryEntity(db, resolved.repoRoot, resolved.relPath);
        // The filesystem decides file or directory; blame covers only some files (ignore globs).
        const onDisk = (deps.isDirectory ?? directoryOnDisk)(
          join(resolved.repoRoot, resolved.relPath),
        );
        const kind = (onDisk ?? file === null) ? "directory" : "file";
        const a = lookupFileOwner(db, resolved.repoRoot, resolved.relPath, kind);
        const authorship = (entity === null ? [] : ownersOf(db, entity.id))
          .slice(0, AUTHORSHIP_TOP)
          .map((o) => ({ label: withheld(o.label), share: o.share }));
        return {
          path: a.relPath,
          codeowners:
            a.codeowners.status === "found"
              ? { ...a.codeowners, owners: a.codeowners.owners.map(withheld) }
              : a.codeowners,
          service:
            a.service === null || "ambiguous" in a.service
              ? a.service
              : {
                  id: a.service.id,
                  owners: a.service.owners.map((o) => ({ ...o, value: withheld(o.value) })),
                },
          authorship,
          note: NOTE,
        };
      }),
  });
}
