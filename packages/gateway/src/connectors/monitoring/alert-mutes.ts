// Whether an alert is muted, from what Alertmanager says about alerts and silences. Pure. Who made a
// silence, and why, is not read.

import { isRecord } from "../../util/json-object.ts";
import { cleanLabel, type Episode, MAX_LABEL_CHARS, type MuteState } from "./alert-episodes.ts";

export type ActiveAlert = {
  readonly labels: Readonly<Record<string, string>>;
  readonly suppressed: boolean;
};

type Matcher = {
  readonly name: string;
  readonly value: string;
  readonly isRegex: boolean;
  readonly isEqual: boolean;
};

export type Silence = {
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly matchers: readonly Matcher[];
};

/** Seen this recently, an alert still fires: its last sample can be more than a minute old. */
const FIRING_MS = 2 * 60_000;
const MAX_PATTERN_CHARS = 500;
const MAX_CHOICES = 3;
/** For all alerts of a run together: nothing else in the gateway moves meanwhile. */
const BUDGET_MS = 500;

function listOf(text: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function textLabels(raw: Record<string, unknown>): Record<string, string> {
  const texts = Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string");
  return Object.fromEntries(texts);
}

/** Not looked at yet: it would say "active" for an alert a silence is about to hold back. */
export function isUnprocessed(status: Readonly<Record<string, unknown>>): boolean {
  return status["state"] === "unprocessed";
}

/** Held back by a silence, by another alert or by a mute timing. */
export function isSuppressed(status: Readonly<Record<string, unknown>>): boolean {
  const { state, mutedBy } = status;
  return state === "suppressed" || (Array.isArray(mutedBy) && mutedBy.length > 0);
}

/** `GET /api/v2/alerts`; null when the answer is something else. */
export function parseActiveAlerts(text: string): ActiveAlert[] | null {
  const out: ActiveAlert[] = [];
  for (const raw of listOf(text) ?? [null]) {
    if (!isRecord(raw) || !isRecord(raw["labels"]) || !isRecord(raw["status"])) return null;
    if (isUnprocessed(raw["status"])) continue;
    out.push({ labels: textLabels(raw["labels"]), suppressed: isSuppressed(raw["status"]) });
  }
  return out;
}

function matcherOf(raw: unknown): Matcher | null {
  if (!isRecord(raw)) return null;
  const { name, value } = raw;
  if (typeof name !== "string" || typeof value !== "string") return null;
  // Alertmanager leaves `isEqual` out for "equal" in old silences.
  const isRegex = raw["isRegex"] === true;
  // A plain value is compared with a cleaned label.
  return {
    name,
    value: isRegex ? value : cleanLabel(value),
    isRegex,
    isEqual: raw["isEqual"] !== false,
  };
}

function silenceOf(raw: unknown): Silence | null {
  if (!isRecord(raw) || !Array.isArray(raw["matchers"])) return null;
  const { startsAt, endsAt } = raw;
  const startsAtMs = typeof startsAt === "string" ? Date.parse(startsAt) : Number.NaN;
  const endsAtMs = typeof endsAt === "string" ? Date.parse(endsAt) : Number.NaN;
  const matchers = (raw["matchers"] as unknown[]).map(matcherOf).filter((m) => m !== null);
  const complete = matchers.length === raw["matchers"].length;
  if (Number.isNaN(startsAtMs) || Number.isNaN(endsAtMs) || !complete) return null;
  return { startsAtMs, endsAtMs, matchers };
}

/** `GET /api/v2/silences`; null when the answer is something else. */
export function parseSilences(text: string): Silence[] | null {
  const list = listOf(text);
  if (list === null) return null;
  const silences = list.map(silenceOf).filter((s) => s !== null);
  return silences.length === list.length ? silences : null;
}

/**
 * The expression anchored at both ends, or null when it is not tried. Alertmanager's engine cannot hang and
 * knows other syntax, so only what means the same here and ends quickly is taken: no repeated or special
 * group, no named class (`[:alpha:]`), no class that begins with `]`, no escape beyond `\d`, `\w`, `\s` and
 * punctuation, and few groups and repeats, because each one multiplies the ways a text can be tried.
 */
function patternOf(source: string): RegExp | null {
  const plain = source.replaceAll(/\\(?:[dwsDWS]|[^A-Za-z0-9])/g, "_").replaceAll("(?:", "(");
  const special =
    ["\\", "(?", "[:", "[]", "[^]"].some((s) => plain.includes(s)) || /\)[*+?{]/.test(plain);
  const choices = plain.split(/[*+?{(]/).length - 1;
  if (source.length > MAX_PATTERN_CHARS || special || choices > MAX_CHOICES) return null;
  try {
    return new RegExp(`^(?:${source})$`);
  } catch {
    return null;
  }
}

/** What an episode has under a label name; undefined when Nimbus does not know it. */
function keptValue(e: Episode, name: string, serviceLabel: string): string | undefined {
  if (name === "alertname") return e.key.name;
  if (name === "severity") return e.key.severity;
  // Empty means the series had none, but Alertmanager may know one of the server's own labels.
  if (name === serviceLabel) return e.key.service || undefined;
  if (name === "environment" || name === "env") return e.key.environment || undefined;
  return undefined;
}

/** A value that was cut, or with characters the two engines count differently, is not tried either. */
function canBeTried(value: string): boolean {
  return value.length < MAX_LABEL_CHARS && !/[\uD800-\uDFFF]/.test(value);
}

type Known = {
  readonly nowMs: number;
  /** Null when Alertmanager was not asked or did not answer. */
  readonly active: readonly ActiveAlert[] | null;
  readonly silences: readonly Silence[] | null;
  readonly serviceLabel: string;
  readonly clock?: () => number;
};

/** Listed under a name; how it is written there is cleaned once, not once for each alert. */
type Listed = { readonly labels: ReadonlyMap<string, string>; readonly suppressed: boolean };

/**
 * Judges the alerts of one run. The answers it goes by come from outside and may be huge or made to be slow,
 * so all of them together get `BUDGET_MS`; what is left then is unknown.
 */
export class MuteJudge {
  /** The time was up before every alert was judged. */
  ranOut = false;
  readonly #known: Known;
  readonly #clock: () => number;
  readonly #startedMs: number;
  readonly #patterns = new Map<string, RegExp | null>();
  #listed: ReadonlyMap<string, readonly Listed[]> | null = null;

  constructor(known: Known) {
    this.#known = known;
    this.#clock = known.clock ?? (() => performance.now());
    this.#startedMs = this.#clock();
  }

  stateOf(e: Episode): MuteState {
    const { active, silences } = this.#known;
    const state =
      active === null || silences === null ? "unknown" : this.#judged(e, active, silences);
    return state === "unknown" ? (e.previous?.muted ?? "unknown") : state;
  }

  #timeIsUp(): boolean {
    this.ranOut ||= this.#clock() - this.#startedMs > BUDGET_MS;
    return this.ranOut;
  }

  #judged(e: Episode, active: readonly ActiveAlert[], silences: readonly Silence[]): MuteState {
    if (this.#known.nowMs - e.lastSeenAtMs <= FIRING_MS) {
      const listed = this.#listedAs(e, active);
      if (listed === null) return "unknown";
      if (listed.length > 0) return listed.every((a) => a.suppressed) ? "yes" : "no";
    } else if (e.previous !== null && e.previous.muted !== "unknown") {
      // An inhibition, or a silence that came later, cannot be seen any more.
      return e.previous.muted;
    }
    return this.#bySilences(e, silences);
  }

  #bySilences(e: Episode, silences: readonly Silence[]): MuteState {
    let state: MuteState = "no";
    for (const s of silences) {
      if (this.#timeIsUp()) return "unknown";
      const by = this.#silencedBy(e, s);
      if (by === "yes") return "yes";
      if (by === "unknown") state = "unknown";
    }
    return state;
  }

  /**
   * Alertmanager also has the server's own (external) labels, so an empty label here says nothing.
   * Null when the time is up.
   */
  #listedAs(e: Episode, active: readonly ActiveAlert[]): Listed[] | null {
    this.#listed ??= byName(active);
    const { name, severity, service, environment } = e.key;
    const out: Listed[] = [];
    for (const a of this.#listed.get(name) ?? []) {
      if (this.#timeIsUp()) return null;
      const has = (label: string, value: string): boolean => (a.labels.get(label) ?? "") === value;
      const same =
        has("severity", severity) &&
        (service === "" || has(this.#known.serviceLabel, service)) &&
        (environment === "" || has("environment", environment) || has("env", environment));
      if (same) out.push(a);
    }
    return out;
  }

  #silencedBy(e: Episode, s: Silence): MuteState {
    const covers = s.startsAtMs <= e.openedAtMs && s.endsAtMs >= e.lastSeenAtMs;
    if (!covers || s.matchers.length === 0) return "no";
    let state: MuteState = "yes";
    for (const m of s.matchers) {
      const one = this.#timeIsUp() ? "unknown" : this.#matches(e, m);
      if (one === "no") return "no";
      if (one === "unknown") state = "unknown";
    }
    return state;
  }

  #matches(e: Episode, m: Matcher): MuteState {
    const value = keptValue(e, m.name, this.#known.serviceLabel);
    if (value === undefined) return "unknown";
    if (!m.isRegex) return (m.value === value) === m.isEqual ? "yes" : "no";
    const pattern = canBeTried(value) ? this.#pattern(m.value) : null;
    if (pattern === null) return "unknown";
    return pattern.test(value) === m.isEqual ? "yes" : "no";
  }

  #pattern(source: string): RegExp | null {
    const known = this.#patterns.get(source);
    if (known !== undefined) return known;
    const pattern = patternOf(source);
    this.#patterns.set(source, pattern);
    return pattern;
  }
}

function byName(active: readonly ActiveAlert[]): ReadonlyMap<string, readonly Listed[]> {
  const out = new Map<string, Listed[]>();
  for (const { labels, suppressed } of active) {
    const cleaned = new Map(Object.entries(labels).map(([k, v]) => [k, cleanLabel(v)]));
    const name = cleaned.get("alertname") ?? "";
    const listed = out.get(name) ?? [];
    out.set(name, listed);
    listed.push({ labels: cleaned, suppressed });
  }
  return out;
}
