import { TOUR_SELECTORS, type TourCandidate, type TourSelectorCtx } from "./tour-selectors.ts";
import type { TourPlan, TourSkip, TourStep, TourStepKind } from "./tour-types.ts";

/** `T` itself when it names every {@link TourStepKind}, otherwise `never`. */
type TotalOverKinds<T extends readonly TourStepKind[]> =
  Exclude<TourStepKind, T[number]> extends never ? T : never;

const PRIORITY_ORDER = [
  "oncall",
  "why",
  "owners",
  "standup",
  "decisions",
  "glossary",
] as const satisfies readonly TourStepKind[];
// Compile-time totality: a kind missing from PRIORITY_ORDER makes the annotation `never`, which
// the tuple is not assignable to — so the omission fails the build here, with no runtime check.
export const TOUR_PRIORITY: TotalOverKinds<typeof PRIORITY_ORDER> = PRIORITY_ORDER;

/** The catalog agent each tour kind runs, so the tour can honour agent visibility. Total by type. */
export const TOUR_KIND_AGENT: Readonly<Record<TourStepKind, string>> = {
  why: "why",
  owners: "ownership",
  oncall: "oncall",
  standup: "standup",
  decisions: "decisions",
  glossary: "glossary",
};

/** The visible agents (`visibleAgentNames`), passed by `tour.plan`; omitted = every agent. */
export type TourVisibility = {
  readonly set: ReadonlySet<string>;
  readonly basis: "all" | "packs";
  /** Agents the owner's own `[agents] hide` hid; their skip says so even when packs are active. */
  readonly userHidden?: ReadonlySet<string>;
};

function hiddenReason(visible: TourVisibility, agent: string): string {
  if (visible.userHidden?.has(agent) === true || visible.basis === "all") {
    return "hidden in your config";
  }
  return "hidden by your role packs";
}

/** The CLI subcommand each kind runs. Total by type. */
const SUBCOMMAND: Readonly<Record<TourStepKind, string>> = {
  why: "why",
  owners: "owners",
  oncall: "oncall",
  standup: "standup",
  decisions: "decisions",
  glossary: "glossary",
};

/**
 * Chars that never need shell quoting on either a POSIX shell or `cmd.exe`/PowerShell — letters,
 * digits, and the punctuation an absolute path or a flag can carry (`._-/:=+@`). Anything outside
 * this set (a space, `;`, `|`, `&`, a quote, a backslash, …) gets wrapped in double quotes so the
 * printed `command` line does the SAME thing when pasted as the tour just did. A backslash is not
 * bare-safe: a POSIX shell eats an unquoted one, and the VS Code extension's command allowlist
 * hides any unquoted backslash, so a bare Windows path made that step's command invisible there.
 */
const BARE_SAFE_RE = /^[A-Za-z0-9._\-/:=+@]+$/;

/**
 * A plain Windows drive path: `X:\` then only the bare-safe set, a space, or a SINGLE backslash —
 * no `$`, backtick, `"`, `%`, `!`, no `\\` run, and no trailing backslash. Wrapped in double quotes
 * with nothing escaped, it reads as the same path in sh/bash/zsh (a backslash inside double quotes
 * is literal unless it precedes `$`, backtick, `"`, `\` or a newline — none can follow one here),
 * PowerShell 5.1/7 (`\` is never an escape, and nothing here expands) and cmd (nothing to expand).
 */
const PLAIN_DRIVE_PATH_RE = /^[A-Za-z]:\\(?:[A-Za-z0-9._\-/:=+@ ]|\\(?!\\))*$/;

/**
 * The QUOTED form escapes `\` before `"` — order matters: escaping `"` first would double the
 * backslashes that step had just added. Escaping only the quote (the earlier bug) left an arg
 * that ends in a backslash rendering as `"foo\"`, whose closing quote a POSIX shell reads as
 * ESCAPED rather than closing the string, and `a\"b` round-tripped to the wrong value.
 *
 * This is correct for a POSIX shell's double-quote rules specifically. Bounds, stated rather than
 * hidden: inside double quotes a POSIX shell still expands `$(...)` and backticks, so this is
 * display-safe against metacharacters, not against command substitution in a value an owner
 * already controls; `cmd.exe`/PowerShell do not treat `\` as an escape character at all, so a
 * Windows path that reaches this escaped form (one holding a metacharacter, a `\\` run or a
 * trailing `\`) shows doubled separators there. A plain drive path never reaches it: it is quoted
 * as written (`PLAIN_DRIVE_PATH_RE`), which all three shells read the same way. This line is a
 * DISPLAY string only — what actually runs is `args`, handed to the runner as an argv array and
 * never re-parsed through a shell.
 */
function quoteForDisplay(arg: string): string {
  if (BARE_SAFE_RE.test(arg)) return arg;
  if (PLAIN_DRIVE_PATH_RE.test(arg) && !arg.endsWith("\\")) return `"${arg}"`;
  const escaped = arg.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`);
  return `"${escaped}"`;
}

/** `command` and `args` come from ONE value here, so the printed line and the executed step cannot drift. */
function renderCommand(kind: TourStepKind, args: readonly string[], demo: boolean): string {
  return [
    "nimbus",
    ...(demo ? ["--demo"] : []),
    SUBCOMMAND[kind],
    ...args.map(quoteForDisplay),
  ].join(" ");
}

/**
 * The ONE place a {@link TourStep} is constructed from a selected candidate. `buildTourPlan`
 * (`nimbus wow`) and the demo seeder (`demo/seed.ts`, always `demo: true`) both go through it, so
 * the `command` line a user is shown and the `args` the runner actually executes are derived from
 * one value on both surfaces and cannot drift apart. `renderCommand` stays private for that
 * reason — a second caller rendering its own line is exactly the drift this prevents.
 */
export function tourStepFor(kind: TourStepKind, candidate: TourCandidate, demo: boolean): TourStep {
  return {
    kind,
    title: candidate.title,
    args: candidate.args,
    reason: candidate.reason,
    command: renderCommand(kind, candidate.args, demo),
  };
}

/** One kind's selector verdict: a step to offer, or the reason it is skipped. */
type SelectorOutcome = { readonly step: TourStep } | { readonly skip: TourSkip };

/**
 * Runs ONE kind's selector and builds its step. A selector that throws or rejects, or a candidate
 * `tourStepFor` cannot render, is that kind's skip and never fails the plan.
 */
async function evaluateSelector(
  kind: TourStepKind,
  ctx: TourSelectorCtx,
  selectors: typeof TOUR_SELECTORS,
  demo: boolean,
): Promise<SelectorOutcome> {
  try {
    const r = await selectors[kind](ctx);
    return "skip" in r
      ? { skip: { kind, reason: r.skip } }
      : { step: tourStepFor(kind, r.ok, demo) };
  } catch {
    return { skip: { kind, reason: "selector error" } };
  }
}

export async function buildTourPlan(
  ctx: TourSelectorCtx,
  opts: {
    steps: number;
    demo: boolean;
    selectors?: typeof TOUR_SELECTORS;
    visible?: TourVisibility;
  },
): Promise<TourPlan> {
  const selectors = opts.selectors ?? TOUR_SELECTORS;
  const visible = opts.visible;
  // The selectors are independent read-only lookups, so they run concurrently. `Promise.all` keeps
  // TOUR_PRIORITY order in its result, and each outcome already carries its own failure, so the
  // plan comes out exactly as a one-at-a-time loop would build it.
  // A hidden agent is presentation, never a refusal: its selector is simply not run, and the skip
  // says why, so the plan still accounts for every kind.
  const outcomes = await Promise.all(
    TOUR_PRIORITY.map(
      (kind): Promise<SelectorOutcome> =>
        visible === undefined || visible.set.has(TOUR_KIND_AGENT[kind])
          ? evaluateSelector(kind, ctx, selectors, opts.demo)
          : Promise.resolve({
              skip: { kind, reason: hiddenReason(visible, TOUR_KIND_AGENT[kind]) },
            }),
    ),
  );
  const candidates: TourStep[] = [];
  const skipped: TourSkip[] = [];
  for (const outcome of outcomes) {
    if ("step" in outcome) candidates.push(outcome.step);
    else skipped.push(outcome.skip);
  }
  return {
    steps: candidates.slice(0, opts.steps),
    more: candidates.slice(opts.steps),
    skipped,
    t0: ctx.nowMs,
  };
}
