import { expect, test } from "bun:test";
import { CATALOG_AGENT_NAMES } from "../../catalog/agent-catalog.ts";
import { buildTourPlan, TOUR_KIND_AGENT, TOUR_PRIORITY, tourStepFor } from "./tour-plan.ts";
import type { TourSelectorCtx, TourSelectorResult } from "./tour-selectors.ts";
import type { TourStepKind } from "./tour-types.ts";
import { TOUR_STEP_KINDS } from "./tour-types.ts";

const ctx = { nowMs: 5_000 } as unknown as TourSelectorCtx;
const ok = (args: string[] = []): TourSelectorResult => ({ ok: { title: "T", args, reason: "r" } });
const all = (r: () => TourSelectorResult) =>
  Object.fromEntries(TOUR_STEP_KINDS.map((k) => [k, r])) as Record<
    TourStepKind,
    () => TourSelectorResult
  >;

test("priority is a permutation of the kinds", () => {
  expect([...TOUR_PRIORITY].sort()).toEqual([...TOUR_STEP_KINDS].sort());
});

test("six candidates, cap 3 → 3 steps, 3 more, 0 skipped", async () => {
  const p = await buildTourPlan(ctx, { steps: 3, demo: false, selectors: all(() => ok()) });
  expect(p.steps.map((s) => s.kind)).toEqual(["oncall", "why", "owners"]);
  expect(p.more.map((s) => s.kind)).toEqual(["standup", "decisions", "glossary"]);
  expect(p.skipped).toEqual([]);
  expect(p.t0).toBe(5_000);
});

test("empty index → everything skipped", async () => {
  const p = await buildTourPlan(ctx, {
    steps: 3,
    demo: false,
    selectors: all(() => ({ skip: "x" })),
  });
  expect(p.steps).toEqual([]);
  expect(p.more).toEqual([]);
  expect(p.skipped).toHaveLength(TOUR_STEP_KINDS.length);
});

test("a throwing selector is a skip, not a failed plan", async () => {
  const sel = {
    ...all(() => ok()),
    why: () => {
      throw new Error("bad json");
    },
  } as never;
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: sel });
  expect(p.skipped).toEqual([{ kind: "why", reason: "selector error" }]);
  expect(p.steps).toHaveLength(5);
});

// The selectors run concurrently, so the plan must follow TOUR_PRIORITY, never the order in which
// they happen to settle. Here each one settles LATER the earlier its kind is ranked, so the first
// in priority is the last to finish.
test("selectors that settle in reverse order still give the plan in priority order", async () => {
  const sel = Object.fromEntries(
    TOUR_PRIORITY.map((kind, rank) => [
      kind,
      () =>
        new Promise<TourSelectorResult>((resolve) => {
          setTimeout(
            () => resolve(kind === "owners" ? { skip: "no owners" } : ok([kind])),
            (TOUR_PRIORITY.length - rank) * 5,
          );
        }),
    ]),
  ) as never;
  const p = await buildTourPlan(ctx, { steps: 3, demo: false, selectors: sel });
  expect(p.steps.map((s) => s.kind)).toEqual(["oncall", "why", "standup"]);
  expect(p.more.map((s) => s.kind)).toEqual(["decisions", "glossary"]);
  expect(p.steps.map((s) => s.args)).toEqual([["oncall"], ["why"], ["standup"]]);
  expect(p.skipped).toEqual([{ kind: "owners", reason: "no owners" }]);
});

test("a rejecting async selector is a skip, and every other kind is still offered", async () => {
  const sel = {
    ...all(() => ok()),
    standup: () => Promise.reject(new Error("git config failed")),
  } as never;
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: sel });
  expect(p.skipped).toEqual([{ kind: "standup", reason: "selector error" }]);
  expect(p.steps.map((s) => s.kind)).toEqual(["oncall", "why", "owners", "decisions", "glossary"]);
});

test("a candidate the step cannot be rendered from is that kind's skip, not a failed plan", async () => {
  // `tourStepFor` maps over `args`, so a selector handing back anything else throws THERE — inside
  // the same per-kind guard as the selector call itself.
  const sel = {
    ...all(() => ok()),
    oncall: () => ({ ok: { title: "T", args: null, reason: "r" } }),
  } as never;
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: sel });
  expect(p.skipped).toEqual([{ kind: "oncall", reason: "selector error" }]);
  expect(p.steps.map((s) => s.kind)).toEqual(["why", "owners", "standup", "decisions", "glossary"]);
});

// `tourStepFor` is the ONE construction path for a `TourStep` — `buildTourPlan` (`nimbus wow`)
// and the demo seeder both go through it, so the printed `command` and the executed `args` cannot
// drift between the two surfaces.
test("tourStepFor renders --demo into command when demo is true, and never into args", () => {
  const candidate = { title: "On-call triage", args: ["--incident", "pagerduty:P1"], reason: "r" };
  const demoStep = tourStepFor("oncall", candidate, true);
  expect(demoStep.command).toBe("nimbus --demo oncall --incident pagerduty:P1");
  expect(demoStep.args).toEqual(candidate.args);
  expect(demoStep.args).not.toContain("--demo");
  expect(demoStep).toMatchObject({ kind: "oncall", title: "On-call triage", reason: "r" });

  const plainStep = tourStepFor("oncall", candidate, false);
  expect(plainStep.command).toBe("nimbus oncall --incident pagerduty:P1");
  expect(plainStep.args).not.toContain("--demo");
});

test("command carries --demo on a demo gateway; args never do", async () => {
  const p = await buildTourPlan(ctx, {
    steps: 6,
    demo: true,
    selectors: all(() => ok(["a b", "--line", "3"])),
  });
  for (const s of p.steps) {
    expect(s.args).not.toContain("--demo");
    expect(s.command.startsWith(`nimbus --demo ${s.kind === "owners" ? "owners" : s.kind} `)).toBe(
      true,
    );
  }
  expect(p.steps[0]?.command).toContain('"a b"'); // an arg with a space is quoted for display
});

// M1: `quoteForDisplay` used to quote whitespace only — an arg like `a;rm -rf x.ts` (no leading
// space) rendered BARE, so a printed `command` line did something else entirely when pasted. Now
// anything outside a safe bare-argument charset is quoted, with an embedded `"` escaped.
test("quoting: shell metacharacters are quoted, safe paths and flags stay bare", async () => {
  const winPath = String.raw`C:\repo\src\auth.ts`;
  const posixPath = "/repo/src/auth.ts";
  const args = ["a b", "a;rm -rf x.ts", 'foo"bar', winPath, posixPath, "--line"];
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok(args)) });
  const step = p.steps[0];
  // args must remain byte-identical to the selector's own output — quoting is display-only.
  expect(step?.args).toEqual(args);

  const command = step?.command ?? "";
  expect(command).toContain('"a b"');
  expect(command).toContain('"a;rm -rf x.ts"');
  expect(command).toContain(String.raw`"foo\"bar"`);
  expect(command).toContain(`"${winPath}"`);
  expect(command).toContain(posixPath);
  expect(command).not.toContain(`"${posixPath}"`);
  expect(command).toContain("--line");
  expect(command).not.toContain('"--line"');
});

// CodeQL "Incomplete string escaping" fix: the quoted form must escape `\` BEFORE `"` — order
// matters, since escaping `"` first would double the backslashes that step just added. An arg
// needing quotes that ends in a backslash used to render as `"foo\"`, whose closing quote a POSIX
// shell reads as ESCAPED rather than closing the string; `a\"b` round-tripped to the wrong value
// too. `oncall` is TOUR_PRIORITY[0], so `p.steps[0]` is always the `oncall` step below.

test("quoting: a trailing backslash before the closing quote is doubled, not left to escape it", async () => {
  const arg = `${String.raw`C:\my dir`}\\`; // "C:\my dir\" — one literal trailing backslash
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok([arg])) });
  const step = p.steps[0];
  expect(step?.args).toEqual([arg]); // args stays byte-identical to the selector's output
  // An EVEN number of backslashes (2) immediately precedes the closing quote.
  expect(step?.command).toBe(`nimbus oncall "${String.raw`C:\\my dir\\`}"`);
});

test("quoting: an existing backslash and double quote together — backslash doubled, quote escaped", async () => {
  const arg = `${String.raw`a\b`}" c`; // a\b" c
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok([arg])) });
  const step = p.steps[0];
  expect(step?.args).toEqual([arg]);
  expect(step?.command).toBe(`nimbus oncall "${String.raw`a\\b\"`} c"`);
});

// A plain drive path is wrapped in double quotes with NOTHING escaped: no `$`, backtick, `"`, `%`,
// `!` or `\\` run can occur in it, so `"C:\repo\a.ts"` means the same path in sh/bash/zsh
// (`\r` is literal inside double quotes), PowerShell and cmd — and the editor's command allowlist,
// which hides an unquoted backslash, accepts it.
test("quoting: a Windows path WITH a space is quoted, its backslashes left as they are", async () => {
  const arg = String.raw`C:\my dir\x.ts`;
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok([arg])) });
  const step = p.steps[0];
  expect(step?.args).toEqual([arg]);
  expect(step?.command).toBe(`nimbus oncall "${arg}"`);
});

test("quoting: a Windows path WITHOUT a space is quoted too, never left bare", async () => {
  const arg = String.raw`C:\repo\src\auth.ts`;
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok([arg])) });
  const step = p.steps[0];
  expect(step?.args).toEqual([arg]);
  expect(step?.command).toBe(`nimbus oncall "${arg}"`);
});

test("quoting: a drive path holding a shell metacharacter or a doubled separator keeps the escaped form", async () => {
  for (const arg of [String.raw`C:\a$b\x.ts`, String.raw`C:\a\\b`, String.raw`C:\a%b%`]) {
    const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok([arg])) });
    expect(p.steps[0]?.command).toBe(
      `nimbus oncall "${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    );
  }
});

test("TOUR_KIND_AGENT names only catalog agents", () => {
  for (const name of Object.values(TOUR_KIND_AGENT)) expect(CATALOG_AGENT_NAMES).toContain(name);
});

test("with no visible option every kind is evaluated, as before", async () => {
  const p = await buildTourPlan(ctx, { steps: 6, demo: false, selectors: all(() => ok()) });
  expect(p.steps).toHaveLength(6);
});

test("a hidden agent's kind is skipped with the packs reason and its selector never runs", async () => {
  let ranDecisions = 0;
  const sel = {
    ...all(() => ok()),
    decisions: () => {
      ranDecisions += 1;
      return ok();
    },
  };
  const visible = new Set(["why", "oncall", "standup", "glossary", "ownership"]);
  const p = await buildTourPlan(ctx, {
    steps: 6,
    demo: false,
    selectors: sel,
    visible: { set: visible, basis: "packs" },
  });
  expect(ranDecisions).toBe(0);
  expect(p.skipped).toEqual([{ kind: "decisions", reason: "hidden by your role packs" }]);
  expect(p.steps.map((s) => s.kind)).not.toContain("decisions");
});

test("hidden with no packs (an owner [agents] hide) says so", async () => {
  const p = await buildTourPlan(ctx, {
    steps: 6,
    demo: false,
    selectors: all(() => ok()),
    visible: { set: new Set(["why"]), basis: "all" },
  });
  expect(p.steps.map((s) => s.kind)).toEqual(["why"]);
  expect(p.skipped.every((s) => s.reason === "hidden in your config")).toBe(true);
  expect(p.skipped).toHaveLength(5);
});

test("with packs active, an agent the owner hid says it was hidden in their config", async () => {
  const p = await buildTourPlan(ctx, {
    steps: 6,
    demo: false,
    selectors: all(() => ok()),
    visible: {
      set: new Set(["why", "oncall", "standup", "ownership"]),
      basis: "packs",
      userHidden: new Set(["glossary"]),
    },
  });
  expect(p.skipped).toEqual([
    { kind: "decisions", reason: "hidden by your role packs" },
    { kind: "glossary", reason: "hidden in your config" },
  ]);
});
