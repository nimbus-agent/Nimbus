import { describe, expect, test } from "bun:test";
import type { AlertKey, Episode, MuteState, StoredEpisode } from "./alert-episodes.ts";
import {
  type ActiveAlert,
  MuteJudge,
  parseActiveAlerts,
  parseSilences,
  type Silence,
} from "./alert-mutes.ts";

const T0 = Date.UTC(2026, 11, 29, 12, 0, 0);
const t = (min: number): number => T0 + min * 60_000;
const LABELS = {
  alertname: "HighErrorRate",
  service: "checkout",
  environment: "production",
  severity: "critical",
};
const KEY: AlertKey = {
  name: "HighErrorRate",
  service: "checkout",
  environment: "production",
  severity: "critical",
};

type Matcher = Silence["matchers"][number];
const is = (name: string, value: string, over: Partial<Matcher> = {}): Matcher => ({
  name,
  value,
  isRegex: false,
  isEqual: true,
  ...over,
});
const silence = (matchers: Matcher[], from = -100, to = 100): Silence => ({
  startsAtMs: t(from),
  endsAtMs: t(to),
  matchers,
});
const listed = (suppressed: boolean, labels: Record<string, string> = LABELS): ActiveAlert => ({
  labels,
  suppressed,
});

/** An episode from minute 0 to 10. */
function episode(over: { key?: Partial<AlertKey>; before?: MuteState } = {}): Episode {
  const core = {
    externalId: "x:1",
    keyHash: "x",
    key: { ...KEY, ...over.key },
    status: "open",
    openedAtMs: t(0),
    openedExact: true,
    lastSeenAtMs: t(10),
    closedAtMs: null,
    reopenedAtMs: null,
    instances: 1,
  } as const;
  const previous: StoredEpisode | null =
    over.before === undefined
      ? null
      : { ...core, baseline: false, muted: over.before, preview: "" };
  return { ...core, previous };
}

function state(input: {
  episode?: Episode;
  active?: readonly ActiveAlert[] | null;
  silences?: readonly Silence[] | null;
  now?: number;
  serviceLabel?: string;
}): MuteState {
  return new MuteJudge({
    nowMs: t(input.now ?? 11),
    active: input.active === undefined ? [] : input.active,
    silences: input.silences === undefined ? [] : input.silences,
    serviceLabel: input.serviceLabel ?? "service",
  }).stateOf(input.episode ?? episode());
}

describe("an alert that fires now", () => {
  test("is muted when Alertmanager holds back all its instances", () => {
    expect(state({ active: [listed(true), listed(true)] })).toBe("yes");
    expect(state({ active: [...Array(39).fill(listed(true)), listed(false)] })).toBe("no");
    expect(state({ active: [listed(false)] })).toBe("no");
  });

  test("is not judged by another alert's state", () => {
    for (const other of [
      { alertname: "Other" },
      { service: "cart" },
      { severity: "warning" },
      { environment: "staging" },
    ]) {
      const active = [listed(true, { ...LABELS, ...other }), listed(false)];
      expect(state({ active })).toBe("no");
      expect(state({ active: [listed(true, { ...LABELS, ...other })] })).toBe("no");
    }
  });

  test("is found although Alertmanager also has the server's own labels", () => {
    const bare = episode({ key: { environment: "", service: "" } });
    expect(state({ episode: bare, active: [listed(true)] })).toBe("yes");
    const env = { ...LABELS, env: "staging" };
    const staging = episode({ key: { environment: "staging" } });
    expect(state({ episode: staging, active: [listed(true, env)] })).toBe("yes");
  });

  test("follows Alertmanager when it changes its mind", () => {
    expect(state({ episode: episode({ before: "yes" }), active: [listed(false)] })).toBe("no");
    expect(state({ episode: episode({ before: "no" }), active: [listed(true)] })).toBe("yes");
  });

  test("and is not listed yet is judged by the silences", () => {
    expect(state({ silences: [silence([is("service", "checkout")])] })).toBe("yes");
    expect(state({})).toBe("no");
  });
});

describe("an alert that no longer fires", () => {
  const now = 13;

  test("keeps what was known: an inhibition or a late silence cannot be seen any more", () => {
    const late = [silence([is("service", "checkout")], 5, 100)];
    expect(state({ now, episode: episode({ before: "yes" }), silences: late })).toBe("yes");
    expect(state({ now, episode: episode({ before: "yes" }) })).toBe("yes");
    const covering = [silence([is("service", "checkout")])];
    expect(state({ now, episode: episode({ before: "no" }), silences: covering })).toBe("no");
  });

  test("was muted when one silence covered it from beginning to end", () => {
    const by = (from: number, to: number): MuteState =>
      state({ now, silences: [silence([is("service", "checkout")], from, to)] });
    expect(by(0, 10)).toBe("yes");
    expect(by(-5, 9)).toBe("no");
    expect(by(1, 100)).toBe("no");
    expect(by(-50, -1)).toBe("no");
  });

  test("every matcher counts", () => {
    const by = (...matchers: Matcher[]): MuteState => state({ now, silences: [silence(matchers)] });
    expect(by(is("alertname", "HighErrorRate"), is("severity", "critical"))).toBe("yes");
    expect(by(is("alertname", "HighErrorRate"), is("severity", "warning"))).toBe("no");
    expect(by(is("environment", "production"))).toBe("yes");
    expect(by(is("env", "production"))).toBe("yes");
    expect(by(is("service", "cart", { isEqual: false }))).toBe("yes");
    expect(by(is("service", "checkout", { isEqual: false }))).toBe("no");
    expect(by()).toBe("no");
  });

  test("a matcher on a label that is not kept leaves it open, if the others match", () => {
    const by = (...matchers: Matcher[]): MuteState => state({ now, silences: [silence(matchers)] });
    expect(by(is("instance", "node-1"))).toBe("unknown");
    expect(by(is("alertname", "HighErrorRate"), is("instance", "node-1"))).toBe("unknown");
    expect(by(is("alertname", "Other"), is("instance", "node-1"))).toBe("no");
    const sure = [silence([is("instance", "node-1")]), silence([is("service", "checkout")])];
    expect(state({ now, silences: sure })).toBe("yes");
  });

  test("a label Prometheus did not give may still be one of the server's own", () => {
    const bare = episode({ key: { environment: "" } });
    const silences = [silence([is("environment", "production")])];
    expect(state({ now, episode: bare, silences })).toBe("unknown");
  });

  test("the owner's own label names the service", () => {
    const silences = [silence([is("team", "checkout")])];
    expect(state({ now, silences, serviceLabel: "team" })).toBe("yes");
    expect(state({ now, silences })).toBe("unknown");
  });
});

describe("regular expressions in silences", () => {
  const by = (value: string, isEqual = true): MuteState =>
    state({
      now: 13,
      silences: [silence([is("service", value, { isRegex: true, isEqual })])],
    });

  test("match the whole value, as in Alertmanager", () => {
    expect(by("check.*")).toBe("yes");
    expect(by("cart|checkout")).toBe("yes");
    expect(by("(cart|check)out")).toBe("yes");
    expect(by("[a-z]+")).toBe("yes");
    expect(by("check")).toBe("no");
    expect(by("cart|check")).toBe("no");
    expect(by("cart.*", false)).toBe("yes");
  });

  test.each([
    "(",
    "(?i)CHECKOUT",
    String.raw`\p{L}+`,
    String.raw`(c)\1`,
    "(?=c).*",
    "(c+)+",
    "(a|b){2}",
    ".*.*.*.*x",
    "x".repeat(501),
    "*",
    "[[:alpha:]]+",
    "[]a-z]+",
    "[^]x]+",
  ])("%s is not tried: it counts as unknown", (value) => {
    expect(by(value)).toBe("unknown");
    expect(by(value, false)).toBe("unknown");
  });

  test("a value that was cut, or with characters the two engines count differently, is unknown", () => {
    for (const service of ["a".repeat(200), "check\u{1F600}"]) {
      const silences = [silence([is("service", ".{3,9}", { isRegex: true })])];
      expect(state({ now: 13, episode: episode({ key: { service } }), silences })).toBe("unknown");
    }
  });

  test("one made to hang does not", () => {
    const long = episode({ key: { service: "a".repeat(200) } });
    const many = `${"a?".repeat(100)}${"a".repeat(200)}b`;
    const twice = `${"(a|a)".repeat(60)}b`;
    const started = performance.now();
    for (const value of ["(a+)+b", "(a|a)*b", "a*a*a*a*a*a*b", "(.*)*b", "a*a*a*b", many, twice]) {
      state({
        now: 13,
        episode: long,
        silences: [silence([is("service", value, { isRegex: true })])],
      });
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a crafted or huge answer", () => {
  const hard = episode({ key: { service: "a".repeat(199) } });

  test("many hard silences take half a second in all, and the rest is unknown", () => {
    const judge = new MuteJudge({
      nowMs: t(13),
      active: [],
      silences: Array.from({ length: 5000 }, () =>
        silence([is("service", ".*.*.*x", { isRegex: true })]),
      ),
      serviceLabel: "service",
    });
    const started = performance.now();
    const states = Array.from({ length: 200 }, () => judge.stateOf(hard));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(new Set(states)).toEqual(new Set(["unknown"]));
    expect(judge.ranOut).toBe(true);
  });

  test("many listed alerts do not take longer either", () => {
    const judge = new MuteJudge({
      nowMs: t(11),
      active: Array.from({ length: 50_000 }, () => listed(false, { ...LABELS, service: "cart" })),
      silences: [],
      serviceLabel: "service",
    });
    const started = performance.now();
    for (let i = 0; i < 500; i++) judge.stateOf(episode());
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("when the time is up, what was known stays", () => {
    let clock = 0;
    const judge = new MuteJudge({
      nowMs: t(13),
      active: [],
      silences: [silence([is("service", "checkout")])],
      serviceLabel: "service",
      clock: () => clock,
    });
    expect(judge.stateOf(episode())).toBe("yes");
    expect(judge.ranOut).toBe(false);
    clock = 501;
    expect(judge.stateOf(episode())).toBe("unknown");
    expect(judge.stateOf(episode({ before: "no" }))).toBe("no");
    expect(judge.ranOut).toBe(true);
  });
});

describe("without an answer from Alertmanager", () => {
  test("nothing new is said, and what was known stays", () => {
    for (const [active, silences] of [
      [null, []],
      [[], null],
      [null, null],
    ] as const) {
      expect(state({ active, silences })).toBe("unknown");
      expect(state({ active, silences, episode: episode({ before: "yes" }) })).toBe("yes");
      expect(state({ active, silences, episode: episode({ before: "no" }) })).toBe("no");
    }
  });

  test("unknown never replaces what was known", () => {
    const silences = [silence([is("instance", "node-1")])];
    expect(state({ silences, episode: episode({ before: "yes" }) })).toBe("yes");
  });
});

describe("reading Alertmanager's answers", () => {
  const alert = (status: unknown): unknown => ({ labels: { ...LABELS, n: 5 }, status });

  test("alerts, without those it has not looked at yet", () => {
    const text = JSON.stringify([
      alert({ state: "active", silencedBy: [], inhibitedBy: [], mutedBy: [] }),
      alert({ state: "suppressed", silencedBy: ["x"] }),
      alert({ state: "active", mutedBy: ["night"] }),
      alert({ state: "unprocessed" }),
    ]);
    expect(parseActiveAlerts(text)).toEqual([
      { labels: LABELS, suppressed: false },
      { labels: LABELS, suppressed: true },
      { labels: LABELS, suppressed: true },
    ]);
    expect(parseActiveAlerts("[]")).toEqual([]);
  });

  test("silences, the expired ones too", () => {
    const one = {
      id: "1",
      createdBy: "somebody",
      comment: "private",
      status: { state: "expired" },
      startsAt: "2026-12-29T12:00:00.000Z",
      endsAt: "2026-12-29T14:00:00+01:00",
      matchers: [
        { name: "service", value: "cart", isRegex: false, isEqual: false },
        { name: "env", value: "x.*", isRegex: true },
      ],
    };
    const parsed = parseSilences(JSON.stringify([one, { ...one, status: { state: "pending" } }]));
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0]).toEqual({
      startsAtMs: T0,
      endsAtMs: t(60),
      matchers: [
        { name: "service", value: "cart", isRegex: false, isEqual: false },
        { name: "env", value: "x.*", isRegex: true, isEqual: true },
      ],
    });
  });

  test("an answer of another shape is no answer", () => {
    for (const text of ["<html>", "{}", "null", "[5]", '[{"labels":5}]']) {
      expect(parseActiveAlerts(text)).toBeNull();
      expect(parseSilences(text)).toBeNull();
    }
    const bad = { startsAt: "soon", endsAt: "2026-12-29T14:00:00Z", matchers: [] };
    expect(parseSilences(JSON.stringify([bad]))).toBeNull();
    const noName = { ...bad, startsAt: "2026-12-29T12:00:00Z", matchers: [{ value: "x" }] };
    expect(parseSilences(JSON.stringify([noName]))).toBeNull();
  });
});
