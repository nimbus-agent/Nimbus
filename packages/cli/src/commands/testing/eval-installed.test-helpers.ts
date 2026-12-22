import type { InstalledRunDeps } from "../eval-installed.ts";

/** A valid scorer-1 report with `passed` of `cases` exact-rubric cases passing. */
export function report(passed: number, cases: number): Record<string, unknown> {
  const results = [];
  for (let i = 0; i < cases; i++) {
    const pass = i < passed;
    results.push({
      suite: "evals/a.eval.json",
      case: `c${i}`,
      rubric: "exact",
      pass,
      reason: pass ? null : "wrong",
    });
  }
  return {
    scorer: 1,
    score: Math.floor((passed * 100) / cases),
    cases,
    passed,
    rubrics: {
      exact: { cases, passed },
      "json-match": { cases: 0, passed: 0 },
      "one-of": { cases: 0, passed: 0 },
    },
    results,
  };
}

export function row(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, version: "1.0.0", kind: "extension", enabled: 1, source_registry: null, ...extra };
}

export const okEntry = (id: string, version: string, passed: number, cases = 10) => ({
  id,
  version,
  ok: true,
  report: report(passed, cases),
});
export const errEntry = (id: string, code: string, message = "msg") => ({
  id,
  version: "1.0.0",
  ok: false,
  error: { code, message },
});

export function info(registry: string, versions: unknown[]): Record<string, unknown> {
  return { registry, id: "x", versions };
}
export const ver = (version: string, quality: unknown, extra: Record<string, unknown> = {}) => ({
  version,
  quality,
  ...extra,
});

export interface Script {
  list?: unknown;
  evalAnswer?: unknown;
  evalFn?: (ids: string[]) => unknown;
  info?: Record<string, unknown>;
}

export function harness(script: Script) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  const errs: string[] = [];
  const answer = (a: unknown): unknown => {
    if (a instanceof Error) throw a;
    return a;
  };
  const deps: InstalledRunDeps = {
    call: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      calls.push({ method, params });
      if (method === "extension.list") return answer(script.list) as T;
      if (method === "extension.eval") {
        const ids = params["ids"] as string[];
        const resolved = script.evalFn === undefined ? script.evalAnswer : script.evalFn(ids);
        return answer(resolved) as T;
      }
      if (method === "registry.info") {
        const key = `${String(params["registry"])}/${String(params["id"])}`;
        return answer(script.info?.[key]) as T;
      }
      throw new Error(`unexpected ${method}`);
    },
    log: (s) => logs.push(s),
    err: (s) => errs.push(s),
  };
  return { deps, calls, logs, errs, methods: () => calls.map((c) => c.method) };
}

export const listOf = (...rows: unknown[]) => ({ extensions: rows, runtimeEnabled: true });

/** The text table's data rows, split on runs of 2+ spaces. */
export function tableRows(logs: string[]): string[][] {
  return logs.slice(1, -1).map((l) => l.split(/ {2,}/));
}
