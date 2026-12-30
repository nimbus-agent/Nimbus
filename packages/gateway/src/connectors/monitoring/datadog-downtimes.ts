// Whether a group of a Datadog monitor is in a downtime: `GET /api/v2/monitor/{id}/downtime_matches`, asked
// for a few monitors per run. Written from Datadog's API reference; every doubt is `unknown`.

import { RateLimitError } from "../../sync/types.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { isRecord } from "../../util/json-object.ts";
import type { MuteState } from "./alert-episodes.ts";
import type { MonitoringAnswer } from "./monitoring-request.ts";

const MAX_ASKED = 20;
/** Of these, how many change from run to run when more monitors alert. */
const TURNS = 5;
const RUN_MS = 2 * 60_000;
/** Each can last as long as a request may, and the alerts are stored only afterwards. */
const MAX_WITHOUT_ANSWER = 2;

/** All of them up to 20; of more, always the first 15, and 5 of the others in turn. */
export function monitorsToAsk(ranked: readonly string[], nowMs: number): string[] {
  if (ranked.length <= MAX_ASKED) return [...ranked];
  const first = ranked.slice(0, MAX_ASKED - TURNS);
  const others = ranked.slice(first.length);
  const from = (Math.floor(nowMs / RUN_MS) * TURNS) % others.length;
  return [...first, ...[...others.slice(from), ...others.slice(0, from)].slice(0, TURNS)];
}

type Match = {
  /** Normalised by `groupKey`; empty when the downtime names none. */
  readonly groups: ReadonlySet<string>;
  readonly everywhere: boolean;
};
type Matches = { readonly matches: readonly Match[]; readonly complete: boolean };

const tagsOf = (group: string): string[] => group.split(",").map((tag) => tag.trim());
const groupKey = (group: string): string => tagsOf(group).toSorted(codeUnitCompare).join(",");

function matchOf(raw: unknown): Match | null {
  const attributes = isRecord(raw) ? raw["attributes"] : undefined;
  if (!isRecord(attributes)) return null;
  const groups = attributes["groups"] ?? [];
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string")) return null;
  return { groups: new Set(groups.map(groupKey)), everywhere: attributes["scope"] === "*" };
}

export function parseDowntimeMatches(text: string): Matches | null {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(answer) || !Array.isArray(answer["data"])) return null;
  const data = answer["data"] as unknown[];
  const matches = data.map(matchOf).filter((m) => m !== null);
  if (matches.length < data.length) return null;
  const page = isRecord(answer["meta"]) ? answer["meta"]["page"] : undefined;
  const total = isRecord(page) ? page["total_filtered_count"] : undefined;
  return { matches, complete: typeof total !== "number" || total <= data.length };
}

function stateOf({ matches, complete }: Matches, group: string, grouped: boolean): MuteState {
  // What matches a monitor without groups can only mean all of it.
  if (!grouped && matches.length > 0) return "yes";
  const key = groupKey(group);
  if (matches.some((m) => m.groups.has(key) || (m.groups.size === 0 && m.everywhere))) return "yes";
  const tags = tagsOf(group);
  const mayMean = (m: Match): boolean => m.groups.size === 0 || tags.some((t) => m.groups.has(t));
  return complete && !matches.some(mayMean) ? "no" : "unknown";
}

export class DowntimeLookup {
  readonly #known = new Map<string, Matches>();
  #withoutAnswer = 0;

  constructor(
    private readonly ask: (monitorId: string) => Promise<MonitoringAnswer>,
    private readonly warn: (why: string) => void,
  ) {}

  /** Never throws: without an answer it is unknown whether an alert is muted. */
  async read(monitorIds: readonly string[]): Promise<void> {
    for (const id of monitorIds) {
      const refused = await this.#readOne(id);
      if (refused !== null) {
        this.warn(refused);
        return;
      }
    }
  }

  /** Why asking about another one is pointless, or null. */
  async #readOne(id: string): Promise<string | null> {
    let answer: MonitoringAnswer;
    try {
      answer = await this.ask(id);
    } catch (err) {
      if (err instanceof RateLimitError) return "HTTP 429";
      this.#withoutAnswer += 1;
      return this.#withoutAnswer < MAX_WITHOUT_ANSWER ? null : "no answer";
    }
    if (answer.status === 401 || answer.status === 403) return `HTTP ${String(answer.status)}`;
    const matches = answer.status === 200 ? parseDowntimeMatches(answer.text) : null;
    if (matches !== null) this.#known.set(id, matches);
    return null;
  }

  muteOf(monitorId: string, group: string, grouped: boolean): MuteState {
    const known = this.#known.get(monitorId);
    return known === undefined ? "unknown" : stateOf(known, group, grouped);
  }
}
