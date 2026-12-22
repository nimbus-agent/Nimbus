// packages/gateway/src/connectors/connector-writes/chatops-destination.ts
// How the model door's ChatOps refusal reads a destination (moved verbatim out of
// `model-write-refusals.ts`, its only user): the canonical form ChatOps keys a channel by, and the
// Slack and Teams id shapes that tell an id from a name.
import { foldAndStrip } from "./text-normalise.ts";

/**
 * A destination as ChatOps would key it: folded (NFKC, invisible and control characters
 * removed), trimmed, percent-decoded and folded again, one leading `#` removed, and (for a Teams
 * conversation) the `;messageid=…` suffix dropped. `undefined` when it does not decode. Case is
 * kept here so the id-shape tests below can tell an id from a name.
 */
export function canonicalDestination(raw: string): string | undefined {
  let s = foldAndStrip(raw).trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    return undefined;
  }
  s = foldAndStrip(s).trim();
  if (s.startsWith("#")) s = s.slice(1).trim();
  const semi = s.indexOf(";");
  if (semi !== -1) s = s.slice(0, semi);
  return s;
}

/** A Slack conversation id (`C…`, `G…`, `D…`, upper-case); a channel NAME is lower-case. */
export function isSlackId(s: string): boolean {
  return /^[CGD][A-Z0-9]+$/.test(s);
}

/** A Teams thread id as the Graph API and the Bot Framework both spell it (`19:…`). */
export function isTeamsThreadId(s: string): boolean {
  return /^19:\S+$/.test(s);
}
