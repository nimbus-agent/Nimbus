import type { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { read } from "../../../test/helpers/security-invariants.ts";

export const readExt = async (rel: string) =>
  stripComments(await read(`packages/gateway/src/extensions/${rel}`));

/** The state and hooks each file's "I44 — registry-sourced extension code arrives only through the verified chain, from its source registry" block starts with. Call it once, first in the block. */
export function setupI44() {
  const roots: string[] = [];

  const dbs: Database[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  return { roots, dbs };
}
