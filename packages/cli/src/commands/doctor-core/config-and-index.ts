/** `nimbus doctor` lines for the configuration and the local index. */

export function doctorPrintConfigValidation(val: {
  ok: boolean;
  errors: string[];
  warnings: string[];
}): number {
  // A warning is a setting nothing reads: it is shown, and it does not change the exit code.
  for (const w of val.warnings) {
    console.log(`[warn] Config: ${w}`);
  }
  if (!val.ok) {
    for (const e of val.errors) {
      console.log(`[fail] Config: ${e}`);
    }
    return 2;
  }
  if (val.errors.length === 0 && val.warnings.length === 0) {
    console.log("[ok] Config: valid.");
  }
  return 0;
}

export function doctorPrintIndexFromSnapshot(snap: { index?: { totalItems?: unknown } }): number {
  const total = snap.index?.totalItems;
  const nItems =
    typeof total === "number" && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  if (nItems === 0) {
    console.log("[warn] Index: zero items — run connector sync after auth.");
    return 1;
  }
  console.log(`[ok] Index: ${String(nItems)} items.`);
  return 0;
}

/** Mirrors `LOW_CONFIDENCE_THRESHOLD` in `gateway/src/db/index-health.ts`. */
export const DOCTOR_LOW_CONFIDENCE_THRESHOLD = 60;

/**
 * Report the index quality score, so a user getting weak answers learns the index is why.
 *
 * Three deliberate silences, each the same rule the embedding check follows —
 * a false verdict is worse than no line:
 *
 *  - **No field at all** → say nothing. A gateway predating `index.health` cannot be asked, and
 *    inventing either a green or a red about it would be a claim we cannot support.
 *  - **`confidence: null`** → say the index is empty, do NOT warn. `doctorPrintIndexFromSnapshot`
 *    already warned about zero items; a second `[warn]` for one condition is noise, and rendering
 *    the null as `0/100` would tell a fresh install its index scores zero out of a hundred.
 *  - **Exactly at the threshold** → OK. The spec says "below 60", so 60 passes.
 */
export function doctorPrintIndexConfidence(health: {
  confidence?: unknown;
  confidenceUnavailableReason?: unknown;
}): number {
  const c = health.confidence;
  if (c === null && health.confidenceUnavailableReason === "empty_index") {
    console.log("[ok] Index confidence: n/a (index is empty — nothing to score yet).");
    return 0;
  }
  if (typeof c !== "number" || !Number.isFinite(c)) return 0;
  const score = Math.max(0, Math.min(100, Math.round(c)));
  if (score < DOCTOR_LOW_CONFIDENCE_THRESHOLD) {
    console.log(
      `[warn] Index confidence: ${String(score)}/100 — weak query results are likely. ` +
        `Run \`nimbus index health\` for the per-connector breakdown.`,
    );
    return 1;
  }
  console.log(`[ok] Index confidence: ${String(score)}/100.`);
  return 0;
}
