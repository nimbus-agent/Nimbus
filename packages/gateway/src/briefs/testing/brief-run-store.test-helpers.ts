import { BriefRunController } from "../brief-run-store.ts";

export function fixture() {
  let now = 1_000_000;
  let n = 0;
  const c = new BriefRunController({ nowMs: () => now, genId: () => `run_${++n}` });
  return {
    c,
    advance: (ms: number) => {
      now += ms;
    },
    at: () => now,
  };
}

export const SRC = [
  { url: "https://a.test/1", title: "A" },
  { url: "https://b.test/2", title: "B" },
];

export function created(c: BriefRunController, sources = SRC) {
  const out = c.create({ brief: "q", sources, useIndex: false });
  if ("error" in out) throw new Error("expected a run");
  return out.run;
}
