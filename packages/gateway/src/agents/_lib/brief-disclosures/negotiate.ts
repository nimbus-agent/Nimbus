/** The `negotiate` brief's interleaved disclosures and not-computed section. */

import type {
  NegotiateAgentActions,
  NegotiateDecisions,
  NegotiateIncidents,
  NegotiateOwnership,
  NegotiateSubject,
} from "../negotiate-types.ts";
import { type Disclosure, section } from "./disclosure.ts";

// ---------------------------------------------------------------------------
// negotiate — null lanes
// ---------------------------------------------------------------------------

/**
 * A `null` lane means "could not be computed" (it failed, or never ran for lack of a
 * resolved subject) and must never render as `0`.
 */
const NOT_COMPUTED_LINE = "_could not be computed_";
const NOT_COMPUTED_ANCHOR = "could not be computed";

/** The whole section a null lane renders, so the disclaimer has ONE definition. */
export function negotiateNotComputedSection(heading: string): string {
  return [`## ${heading}`, "", NOT_COMPUTED_LINE].join("\n");
}

export function negotiateNotComputedDisclosure(heading: string): Disclosure {
  return { scope: section(heading), line: NOT_COMPUTED_LINE, anchors: [NOT_COMPUTED_ANCHOR] };
}

// ---------------------------------------------------------------------------
// shared — window labelling
// ---------------------------------------------------------------------------

/**
 * `90d` / `4h` / `30m` — a window DURATION, at the coarsest unit that does not LOSE the
 * caller's precision.
 *
 * `Math.round(durationMs / 86_400_000)` alone rendered every sub-day window as "last 0d":
 * `--since 1h` is a valid request (`parseDurationToMs` accepts `ms|s|m|h|d|w`, and the IPC
 * bound is an upper one only), and "0d" states a window the lanes did not query. That is the
 * same class of misstatement the window clause exists to prevent — the clause is a
 * disclosure, so it cannot itself be wrong about the window.
 *
 * A larger unit is chosen ONLY when the duration divides evenly by it. Rounding within the unit
 * looked harmless and is the same defect one magnitude up: `Math.round` turned `--since 36h`
 * into "2d" and `--since 90m` into "2h", each stating bounds a third wider than the query the
 * lanes actually ran. A duration that divides evenly by nothing falls all the way through to
 * `ms`, which is exact; a zero window renders `0ms`, which is accurate — it selects nothing.
 *
 * Shared rather than `negotiate`-specific, and named for the general case: `renderChangelog`
 * shipped its own `Math.round(... / 86_400_000)` and reproduced the exact defect this function
 * was written to fix, one section above the unconditional "Counts and entries below cover only
 * this window" disclosure.
 *
 * Takes a DURATION, never bounds — a caller holding absolute bounds subtracts first.
 */
export function windowLabel(durationMs: number): string {
  const MINUTE = 60_000;
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  if (durationMs >= DAY && durationMs % DAY === 0) return `${String(durationMs / DAY)}d`;
  if (durationMs >= HOUR && durationMs % HOUR === 0) return `${String(durationMs / HOUR)}h`;
  if (durationMs >= MINUTE && durationMs % MINUTE === 0) {
    return `${String(durationMs / MINUTE)}m`;
  }
  return `${String(durationMs)}ms`;
}

// ---------------------------------------------------------------------------
// negotiate — interleaved
// ---------------------------------------------------------------------------

/**
 * The window clause, which qualifies EVERY headline count in the brief.
 *
 * `item` has no creation timestamp, so every item-backed lane filters on `modified_at` —
 * GitHub's `updated_at`, i.e. last touch. Under a bare "_window: last 90d_" header,
 * "40 PR(s)" reads as "40 authored this quarter" when the query means "40 you authored at
 * any time that were TOUCHED in this window" — a systematic overstatement of the headline
 * numbers, the failure direction this agent exists to avoid.
 *
 * Takes the raw `sinceMs`/`generatedAt` rather than pre-formatted strings so the guard can
 * build the same disclosure from the brief alone, without reaching into the renderer.
 */
export function negotiateWindowDisclosure(sinceMs: number, generatedAt: number): Disclosure {
  return {
    scope: { kind: "preamble" },
    line:
      `_window: last ${windowLabel(sinceMs)} — items authored by the subject that ` +
      "were ACTIVE in this window; the index records last-modified, not created. Two lanes " +
      "sit outside it: decisions windows on its recorded decision date, and ownership is not " +
      `windowed at all (it is an all-time snapshot) · generated ${new Date(
        generatedAt,
      ).toISOString()}_`,
    // TWO sentences, TWO anchors (F27). The second was observed being dropped by an accepted
    // synthesis while the first survived, and it is the one that says `## Decisions` and
    // `## Ownership` are not filtered by the window printed directly above them.
    anchors: ["last-modified, not created", "Two lanes sit outside it"],
  };
}

/**
 * Ownership's disclosures. The accountability disclaimer is UNCONDITIONAL — `nimbus owners`
 * states it in every brief and this lane reads the same git-blame-derived `owns` edges, so
 * under a heading like "## Ownership — services: checkout", inside a document about
 * someone's contribution, an unlabelled ownership claim reads as formal accountability.
 *
 * Returned as a named pair rather than one list so the renderer keeps its existing line
 * order (truncation, then the unmapped-identities count, then the disclaimer) without
 * re-deriving either condition.
 */
export function negotiateOwnershipDisclosures(o: NegotiateOwnership): {
  readonly truncation: Disclosure | undefined;
  readonly accountability: Disclosure;
} {
  return {
    truncation: o.truncated
      ? {
          scope: section("Ownership"),
          line: "- list truncated at the display limit — more owned paths exist",
          anchors: ["list truncated at the display limit"],
        }
      : undefined,
    accountability: {
      scope: section("Ownership"),
      // Do NOT shorten this to "there is no reviewer data in the index" — this same brief
      // renders a measured "PRs reviewed" section, so that claim would contradict it.
      // `nimbus owners` (`agents/ownership.ts`) is deliberately narrower for the same
      // reason; match it.
      line:
        "- this is authorship-derived ownership — who wrote the lines, not who is formally " +
        "accountable. CODEOWNERS and on-call rotations are not factored into this ranking, " +
        "and reviewer data (`reviewed` edges from GitHub PR reviews) is not either.",
      // Sentence 2 carries the substantive facts — CODEOWNERS, on-call rotations and reviewer
      // data not factored in — and was unanchored. Same shape as the window entry.
      anchors: ["authorship-derived", "CODEOWNERS and on-call rotations are not factored"],
    },
  };
}

/**
 * Incidents with no person edge at all — a fact about the INDEX, not about this person.
 *
 * Suppressed at zero: the counted lines above already say what did happen, so "0 incidents
 * attributed to nobody" reads as a warning about a problem that does not exist. The clause
 * names no cause, because this count is dominated by populations the code cannot tell apart
 * (chiefly auto-resolved incidents with no human actor).
 */
export function negotiateIncidentsDisclosure(i: NegotiateIncidents): Disclosure | undefined {
  if (i.unattributable <= 0) return undefined;
  return {
    scope: section("Incidents"),
    line:
      `- ${String(i.unattributable)} in-window incident(s) have no indexed assignee or ` +
      "resolver and are not counted above — not necessarily inactivity",
    anchors: ["no indexed assignee or resolver"],
  };
}

/**
 * Agent-caused artifacts in a `## Tickets` or `## Writing` section (I28's act door: an MCP agent
 * proposed the action, the owner approved it, and it ran on the owner's credentials, so a sync
 * indexes the result as the owner's own work). Two INDEPENDENT entries, each suppressed at zero
 * like the incidents clause: the first says what was removed from the count above it, the second
 * says what could not be removed and may still be in it — the half a rewrite must not drop, since
 * without it "excluded" reads as complete. Second person only: the lane is non-zero only for the
 * local owner's own brief (`NegotiateAgentActions`).
 */
export function negotiateAgentActionDisclosures(
  heading: "Tickets" | "Writing",
  a: NegotiateAgentActions,
): Disclosure[] {
  const out: Disclosure[] = [];
  if (a.excluded > 0) {
    out.push({
      scope: section(heading),
      line:
        `- ${String(a.excluded)} item(s) were created by actions an MCP agent proposed and you ` +
        "approved, and are not counted above",
      anchors: ["created by actions an MCP agent proposed"],
    });
  }
  if (a.unmatched > 0) {
    out.push({
      scope: section(heading),
      line:
        `- ${String(a.unmatched)} more action(s) an MCP agent proposed and you approved ran in ` +
        "this window but could not be matched to an indexed item, or edited an existing one; " +
        "they may still be counted above",
      anchors: ["could not be matched to an indexed item", "may still be counted above"],
    });
  }
  return out;
}

/**
 * Decisions whose source item records no author at all (`obsidian-sync.ts` / `teams-sync.ts`
 * set no `authorId`) — counted rather than dropped, so a small `authored` count cannot be
 * read as "they decided nothing". Unconditional, including at zero, unlike the incidents
 * clause above: this line disambiguates the denominator the number beside it is drawn from.
 */
export function negotiateDecisionsDisclosure(
  d: NegotiateDecisions,
  subject: NegotiateSubject,
): Disclosure {
  const voice = negotiateSubjectVoice(subject);
  return {
    scope: section("Decisions"),
    line:
      `- ${String(d.unattributable)} decision(s) in this index have no indexed author and are ` +
      `not counted above — they are not necessarily ${voice.possessive}`,
    anchors: ["no indexed author"],
  };
}

/**
 * Second person for the operator's own brief, the subject's name for anyone else's.
 *
 * Lives here rather than in `render.ts` because the decisions disclosure EMBEDS the
 * possessive: splitting the sentence from the voice that completes it is exactly the
 * two-copies-free-to-drift shape this module exists to remove.
 */
export function negotiateSubjectVoice(subject: NegotiateSubject): {
  addressed: string;
  possessive: string;
} {
  if (!subject.isOther) return { addressed: "you", possessive: "yours" };
  return {
    addressed: subject.displayName ?? subject.personId ?? "the subject",
    possessive: "theirs",
  };
}
