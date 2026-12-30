/** The set of methods a LAN peer is admitted to, against the docs that list it. */

import { readDocSet } from "../doc-sets.ts";
import { servedFederationMethods, wholeFederationRpc } from "../lan-served-methods.ts";
import { readAll } from "./repo-files.ts";
import { SPELLED } from "./write-routes.ts";

/**
 * I17 — which federation methods a paired peer can actually reach.
 *
 * `FORBIDDEN_OVER_LAN` is a DENYLIST, so the admitted set is "every served handler minus the
 * listed ones" and it grows silently whenever a handler is added. Both the I17 section and a
 * comment in `lan-rpc.ts` claimed the admitted set was `federation.query` + `federation.expertise`
 * — two methods, when the real answer was thirteen including `invoke`, `preflight` and `purge`.
 * The prose was the only place the admitted set was written down, and it was wrong by eleven.
 */
export function auditLanAdmittedSet(repoRoot: string): string[] {
  const sources = readAll(repoRoot, [
    "packages/gateway/src/ipc/lan-rpc.ts",
    "packages/gateway/src/ipc/federation-rpc.ts",
    "docs/SECURITY-INVARIANTS.md",
    "packages/gateway/src/federation/federation-server.ts",
  ]);
  if (sources === undefined) return [];
  const [lan, fed, , server] = sources as [string, string, string, string];
  const forbidden = new Set(
    [...lan.matchAll(/"(federation(?:\.[A-Za-z]+)*)"/g)].map((m) => m[1] as string),
  );
  const served = servedFederationMethods(wholeFederationRpc(repoRoot, fed), server);
  if (served.length === 0) return ["resolved zero federation handlers — the scan is broken"];
  const admitted = forbidden.has("federation")
    ? []
    : served.filter((h) => !forbidden.has(h)).sort();

  const errors: string[] = [];
  const word = SPELLED[admitted.length];
  for (const [rel, text] of [
    ["docs/SECURITY-INVARIANTS.md", readDocSet(repoRoot, "docs/SECURITY-INVARIANTS.md")],
    ["packages/gateway/src/ipc/lan-rpc.ts", lan],
  ] as const) {
    // The specific false claim, in either of the two phrasings it appeared in.
    if (
      /only\s+`?federation\.query`?\s*(?:\/|and)\s*`?federation\.expertise`?\s+are\s+(?:admitted|answerable)/i.test(
        text,
      )
    ) {
      errors.push(
        `${rel}: claims only federation.query + federation.expertise are reachable over LAN — ${admitted.length}${word === undefined ? "" : ` (${word})`} are: ${admitted.join(", ")}`,
      );
    }
    // And the stated SIZE, wherever the prose commits to one. Catching only the retired phrasing
    // would leave its replacement free to go stale the moment a fourteenth handler lands — the
    // same failure one step along, and the reason the old sentence was wrong by eleven.
    // Anchored on the BOLD count, which is how the authoritative figure is written. Matching every
    // number word on the line instead flags the prose around it — "the first two of those", "wrong
    // by eleven methods" — and a check that fires on its own explanation gets deleted, not obeyed.
    for (const m of text.matchAll(
      /admitted set[^\n]*?\*\*(two|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\*\*/gi,
    )) {
      if (word !== undefined && m[1]?.toLowerCase() !== word) {
        errors.push(
          `${rel}: the LAN-admitted set is stated as "${m[1]}" — ${admitted.length} (${word}) are admitted: ${admitted.join(", ")}`,
        );
      }
    }
  }
  return errors;
}
