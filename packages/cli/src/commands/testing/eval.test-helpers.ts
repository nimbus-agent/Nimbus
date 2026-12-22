import type { EvalCliDeps, EvalSpawnResult } from "../eval.ts";

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

export function report(): Record<string, unknown> {
  return {
    scorer: 1,
    score: 50,
    cases: 2,
    passed: 1,
    rubrics: {
      exact: { cases: 2, passed: 1 },
      "json-match": { cases: 0, passed: 0 },
      "one-of": { cases: 0, passed: 0 },
    },
    results: [
      { suite: "evals/a.eval.json", case: "one", rubric: "exact", pass: true, reason: null },
      {
        suite: "evals/a.eval.json",
        case: "two",
        rubric: "exact",
        pass: false,
        reason: "wrong text",
      },
    ],
  };
}

export function harness(
  spawn: Partial<EvalSpawnResult> | Error,
  launch: EvalCliDeps["launch"] = () => ({ ok: true, cmd: ["gw", "--x"], cwd: "/w" }),
) {
  const logs: string[] = [];
  const errs: string[] = [];
  const calls: { cmd: string[]; cwd: string | undefined; timeoutMs: number }[] = [];
  const deps: EvalCliDeps = {
    launch,
    spawnRole: async (cmd, cwd, timeoutMs) => {
      calls.push({ cmd, cwd, timeoutMs });
      if (spawn instanceof Error) throw spawn;
      return {
        code: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        timedOut: false,
        ...spawn,
      };
    },
    log: (s) => logs.push(s),
    err: (s) => errs.push(s),
  };
  return { deps, logs, errs, calls };
}
