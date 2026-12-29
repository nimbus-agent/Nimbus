// Whether an alert is muted, from what Alertmanager says about alerts and silences. Pure. Who made a
// silence, and why, is not read.

import { isRecord } from "../../util/json-object.ts";
import { cleanLabel, type Episode, type MuteState } from "./alert-episodes.ts";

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

/** `GET /api/v2/alerts`; null when the answer is something else. */
export function parseActiveAlerts(text: string): ActiveAlert[] | null {
  const out: ActiveAlert[] = [];
  for (const raw of listOf(text) ?? [null]) {
    if (!isRecord(raw) || !isRecord(raw["labels"]) || !isRecord(raw["status"])) return null;
    const { state, mutedBy } = raw["status"];
    // Not looked at yet: it would say "active" for an alert a silence is about to hold back.
    if (state === "unprocessed") continue;
    const byTime = Array.isArray(mutedBy) && mutedBy.length > 0;
    out.push({ labels: textLabels(raw["labels"]), suppressed: state === "suppressed" || byTime });
  }
  return out;
}

function matcherOf(raw: unknown): Matcher | null {
  if (!isRecord(raw)) return null;
  const { name, value } = raw;
  if (typeof name !== "string" || typeof value !== "string") return null;
  // Alertmanager leaves `isEqual` out for "equal" in old silences.
  return { name, value, isRegex: raw["isRegex"] === true, isEqual: raw["isEqual"] !== false };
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
 * group, no escape beyond `\d`, `\w`, `\s` and punctuation, and few groups and repeats, because each one
 * multiplies the ways a text can be tried.
 */
function patternOf(source: string): RegExp | null {
  const plain = source.replaceAll(/\\(?:[dwsDWS]|[^A-Za-z0-9])/g, "_").replaceAll("(?:", "(");
  const special = plain.includes("\\") || plain.includes("(?") || /\)[*+?{]/.test(plain);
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

function matches(e: Episode, m: Matcher, serviceLabel: string): MuteState {
  const value = keptValue(e, m.name, serviceLabel);
  if (value === undefined) return "unknown";
  const pattern = m.isRegex ? patternOf(m.value) : null;
  if (m.isRegex && pattern === null) return "unknown";
  const same = pattern === null ? cleanLabel(m.value) === value : pattern.test(value);
  return same === m.isEqual ? "yes" : "no";
}

function silencedBy(e: Episode, s: Silence, serviceLabel: string): MuteState {
  const covers = s.startsAtMs <= e.openedAtMs && s.endsAtMs >= e.lastSeenAtMs;
  if (!covers || s.matchers.length === 0) return "no";
  const states = s.matchers.map((m) => matches(e, m, serviceLabel));
  if (states.includes("no")) return "no";
  return states.includes("unknown") ? "unknown" : "yes";
}

/** Alertmanager also has the server's own (external) labels, so an empty label here says nothing. */
function isListedAs(e: Episode, labels: ActiveAlert["labels"], serviceLabel: string): boolean {
  const has = (name: string, value: string): boolean => cleanLabel(labels[name]) === value;
  const { name, severity, service, environment } = e.key;
  return (
    has("alertname", name) &&
    has("severity", severity) &&
    (service === "" || has(serviceLabel, service)) &&
    (environment === "" || has("environment", environment) || has("env", environment))
  );
}

function judged(input: {
  readonly episode: Episode;
  readonly nowMs: number;
  readonly active: readonly ActiveAlert[];
  readonly silences: readonly Silence[];
  readonly serviceLabel: string;
}): MuteState {
  const { episode: e, serviceLabel } = input;
  if (input.nowMs - e.lastSeenAtMs <= FIRING_MS) {
    const listed = input.active.filter((a) => isListedAs(e, a.labels, serviceLabel));
    if (listed.length > 0) return listed.every((a) => a.suppressed) ? "yes" : "no";
  } else if (e.previous !== null && e.previous.muted !== "unknown") {
    // An inhibition, or a silence that came later, cannot be seen any more.
    return e.previous.muted;
  }
  const states = input.silences.map((s) => silencedBy(e, s, serviceLabel));
  if (states.includes("yes")) return "yes";
  return states.includes("unknown") ? "unknown" : "no";
}

/** `active` and `silences` are null when Alertmanager was not asked or did not answer. */
export function muteStateOf(input: {
  readonly episode: Episode;
  readonly nowMs: number;
  readonly active: readonly ActiveAlert[] | null;
  readonly silences: readonly Silence[] | null;
  readonly serviceLabel: string;
}): MuteState {
  const { active, silences } = input;
  const state =
    active === null || silences === null ? "unknown" : judged({ ...input, active, silences });
  return state === "unknown" ? (input.episode.previous?.muted ?? "unknown") : state;
}
