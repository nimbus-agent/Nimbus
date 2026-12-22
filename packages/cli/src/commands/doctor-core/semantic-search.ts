/** `nimbus doctor` lines for the embedding runtime and sqlite-vec, the two halves of semantic search. */

/** A non-empty string field, or null. An empty string carries no more detail than an absent one. */
function detailField(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/** ` (detail)`, or "" — so no message body has to nest a template literal to stay optional. */
function parenSuffix(detail: string | null): string {
  return detail === null ? "" : ` (${detail})`;
}

/** `: detail`, or "" — the same, for the messages that read as a continuation. */
function colonSuffix(detail: string | null): string {
  return detail === null ? "" : `: ${detail}`;
}

/** How long the embedder has been warming, as `"12s"` — null when no finite elapsed time. */
function warmingElapsed(rec: Record<string, unknown>): string | null {
  const ms = rec["elapsedMs"];
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return `${String(Math.max(0, Math.round(ms / 1000)))}s`;
}

/**
 * Report the embedding runtime, so a dead semantic search cannot stay silent.
 *
 * The gap this closes: the gateway KNEW the capability was off and never said so. A real gateway
 * logged `embeddings: "unavailable"` across 397 consecutive heartbeats while `nimbus doctor`
 * reported nothing — it had zero mentions of "embedding". That is the same blind spot
 * #925 closed for the Vault, one subsystem over, and it is why the onnxruntime failure (#1396)
 * went unnoticed for so long.
 *
 * Severity follows the state's own documented lifetime in `embedding-readiness.ts`:
 * `warming` is TRANSIENT so it warns rather than fails (a cold first run would otherwise always
 * look broken), and `disabled` is BY DESIGN so it passes — reporting a deliberate setting as a
 * fault is how a check trains people to ignore it.
 *
 * `reason` is the payload that matters. "unavailable" alone is what the log already said and what
 * nobody could act on.
 */
export function doctorPrintEmbeddingFromSnapshot(snap: { embedding?: unknown }): number {
  const emb = snap.embedding;
  // A gateway that predates this field says nothing about embeddings. Stay silent rather than
  // invent a verdict about a capability we cannot observe — a false green is worse than no line.
  if (emb === null || typeof emb !== "object") {
    return 0;
  }
  const rec = emb as Record<string, unknown>;
  const state = typeof rec["state"] === "string" ? rec["state"] : "";
  const reason = detailField(rec, "reason");

  switch (state) {
    case "ready":
      console.log(`[ok] Embeddings: ready${parenSuffix(detailField(rec, "model"))}.`);
      return 0;
    case "disabled":
      console.log(
        `[ok] Embeddings: disabled by configuration — semantic search is off by design${parenSuffix(reason)}.`,
      );
      return 0;
    case "warming":
      console.log(
        `[warn] Embeddings: still loading${parenSuffix(warmingElapsed(rec))} — semantic search is not available yet.`,
      );
      return 1;
    case "unavailable":
      console.log(
        `[fail] Embeddings: unavailable — semantic search is disabled for this gateway run${colonSuffix(reason)}`,
      );
      return 2;
    default:
      // An unrecognised state is not evidence of health. Fail loudly rather than pass by default.
      console.log(
        `[fail] Embeddings: unrecognised runtime state ${JSON.stringify(state)} — treat as not working.`,
      );
      return 2;
  }
}

/**
 * Whether sqlite-vec is loaded, and — when it is not — WHY, in one actionable line.
 *
 * This exists because for five weeks nobody had it. sqlite-vec has never loaded on macOS
 * (issue #1029), and the only record of the failure was a `log.debug` call on a logger built at
 * `NIMBUS_LOG_LEVEL ?? "info"` — suppressed by default. The product silently had no vector search,
 * no hybrid ranking and no session-memory recall, and the diagnostic command that exists to answer
 * "why is this not working" said nothing at all.
 *
 * SCOPE: this reports the GATEWAY's own connection — `diag.snapshot` is served from the main realm
 * only. A Worker realm that hits `no-extensions` or `unverified` warns to the gateway log and never
 * appears here, so a green line means the main connection is fine, not that every realm is. Those
 * two messages accordingly point at the log rather than at this command.
 *
 * `[fail]`, not `[warn]`: on the exit-code scale doctor already uses, a warn means degraded and
 * a fail means a capability is off. Semantic search being absent is the second, and it is the same
 * severity the sibling "Embeddings: unavailable" line already carries for the other half of the
 * same feature. Silent on a gateway too old to serve the field, for the reason stated on
 * {@link doctorPrintEmbeddingFromSnapshot}: no verdict beats a false green.
 */
export function doctorPrintVectorSearchFromSnapshot(snap: { vectorSearch?: unknown }): number {
  const vec = snap.vectorSearch;
  if (vec === null || typeof vec !== "object") {
    return 0;
  }
  const rec = vec as Record<string, unknown>;
  const sqliteDetail = detailField(rec, "sqliteRuntimeDetail");
  if (rec["loaded"] === true) {
    // On macOS the extension loads only into a full SQLite the PAL installed, and that library can
    // come from more than one place (the bundled copy beside the binary, NIMBUS_SQLITE_PATH, or a
    // Homebrew install). Say WHICH, so a green line can be traced to the library that earned it.
    // Only for `installed`: every other state's detail explains a problem, not a source.
    const source = rec["sqliteRuntimeState"] === "installed" ? sqliteDetail : null;
    console.log(`[ok] Vector search: sqlite-vec loaded${parenSuffix(source)}.`);
    return 0;
  }
  // The upstream package's message names the failure; the PAL's detail names the CAUSE and the
  // remedy on the one platform where there is one. Both, because either alone has been the thing
  // that made this hard to read: the upstream message alone says "loadExtension failed" and
  // explains nothing.
  const why = [detailField(rec, "upstreamError"), sqliteDetail]
    .filter((x) => x !== null)
    .join("; ");
  console.log(
    "[fail] Vector search: sqlite-vec is NOT loaded — semantic search, hybrid ranking and " +
      `session-memory recall are unavailable; keyword search still works${colonSuffix(why === "" ? null : why)}`,
  );
  // Per state, because the remedies are genuinely different and a wrong one wastes the reader's
  // time: `not-found` is the user's to fix, `no-extensions` is ours.
  const runtimeState = rec["sqliteRuntimeState"];
  if (runtimeState === "not-found") {
    console.log(
      "       Fix: `brew install sqlite`, then restart the gateway. (Bun links Apple's system " +
        "SQLite on macOS, which has extension loading compiled out; set NIMBUS_SQLITE_PATH to " +
        "point at a different libsqlite3.dylib.)",
    );
  } else if (runtimeState === "no-extensions") {
    console.log(
      "       Fix: restart the gateway. A database was opened before the SQLite install ran, " +
        "which is a Nimbus bug — please report it with this output.",
    );
  }
  return 2;
}
