import { join } from "node:path";
import type { LocalityReport } from "../../lib/locality-panel.ts";
import type { TourRunners } from "../../lib/run-tour.ts";
import type { CliPlatformPaths } from "../../paths.ts";
import type { DemoDeps, DemoSeedSummary, FireDemoPageSummary } from "../demo.ts";
import type { ProveResult } from "../prove.ts";

const DEMO_DATA_DIR = join("demo-root", "data");

export function demoPaths(): CliPlatformPaths {
  return {
    runtimeDir: DEMO_DATA_DIR,
    baseConfigDir: join("demo-root", "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join("demo-root", "config"),
    dataDir: DEMO_DATA_DIR,
    logDir: join(DEMO_DATA_DIR, "logs"),
    socketPath: join("demo-root", "fake.sock"),
    extensionsDir: join(DEMO_DATA_DIR, "extensions"),
    tempDir: join("demo-root", "tmp"),
    sandboxDir: join("demo-root", "sandbox"),
    demo: true,
  };
}

/**
 * The three steps `demo.seed` now returns — the SAME `TourStep` shape `tour.plan` returns for
 * `nimbus wow`, built gateway-side by `tourStepFor(kind, candidate, true)`, so `command` carries
 * `--demo` and `args` never does.
 */
export const SEED: DemoSeedSummary = {
  counts: { people: 5, items: 42 },
  tour: [
    {
      kind: "oncall",
      title: "On-call triage",
      command: "nimbus --demo oncall pushed",
      args: ["pushed"],
      reason: "the page that just fired",
    },
    {
      kind: "why",
      title: "Why this line changed",
      command: "nimbus --demo why src/retry/backoff.ts:42",
      args: ["src/retry/backoff.ts:42"],
      reason: "the capped-backoff line",
    },
    {
      kind: "owners",
      title: "Who owns this code",
      command: "nimbus --demo owners src/retry",
      args: ["src/retry"],
      reason: "bus factor 1",
    },
  ],
  t0: 1000,
};

/** A page that pushed exactly one brief — what `demo.firePage` returns on a healthy demo gateway. */
const PAGE: FireDemoPageSummary = {
  incidentId: "pagerduty:PDEMO412",
  push: { selected: 1, ok: 1, failed: 0 },
};

export const LOCALITY: LocalityReport = {
  listeners: [{ name: "ipc", address: "npipe:...", loopback: true }],
  inventory: [{ service: "github", items: 10 }],
  db: { path: join("demo-root", "data", "nimbus.db"), bytes: 1024 },
  t1: 2000,
};

/** A verified, fully covered, zero-egress window — what a demo gateway must always report. */
function cleanProof(): ProveResult {
  return {
    rows: [],
    completeness: {
      coverage: {
        browser: "none",
        chatops: "none",
        mcp: "none",
        http: "none",
        task: "none",
        session: "none",
        sync: "none",
        model: "none",
        peer: "none",
      },
      outboundEgressEvents: 0,
      indeterminate: false,
    },
    verify: { ok: true, verifiedRows: 0 },
  };
}

export function fakeDeps(overrides: Partial<DemoDeps> = {}): {
  deps: DemoDeps;
  calls: string[];
  out: string[];
  err: string[];
  proveWindows: Array<[number, number]>;
} {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const proveWindows: Array<[number, number]> = [];
  // Every kind records its OWN name plus the argv it received, so the call log proves WHICH step
  // ran with WHICH arguments rather than only that "a runner" ran.
  const runners = Object.fromEntries(
    (["why", "owners", "oncall", "standup", "decisions", "glossary"] as const).map((kind) => [
      kind,
      async (args: string[]) => {
        calls.push(`${kind}(${args.join(" ")})`);
      },
    ]),
  ) as TourRunners;
  const deps: DemoDeps = {
    paths: () => demoPaths(),
    stop: async (p) => {
      calls.push(`stop`);
      void p;
      return "stopped";
    },
    removeDir: (dir) => {
      calls.push(`removeDir(${dir})`);
    },
    start: async () => {
      calls.push("start");
      return true;
    },
    seed: async (p) => {
      calls.push("seed");
      void p;
      return SEED;
    },
    firePage: async (p) => {
      calls.push("firePage");
      void p;
      return PAGE;
    },
    runners,
    locality: async (p) => {
      calls.push("locality");
      void p;
      return LOCALITY;
    },
    prove: async (p, since, until) => {
      calls.push(`prove(${String(since)},${String(until)})`);
      proveWindows.push([since, until]);
      void p;
      return cleanProof();
    },
    out: (s) => {
      out.push(s);
    },
    err: (s) => {
      err.push(s);
    },
    ...overrides,
  };
  return { deps, calls, out, err, proveWindows };
}

export const originalExitCode = process.exitCode;
