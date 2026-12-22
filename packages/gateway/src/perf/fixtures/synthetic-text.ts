import { mulberry32 } from "./mulberry32.ts";

export const SYNTHETIC_TEXT_DEFAULT_SEED = 0x6e696d62;
export interface SynthesizeTextOptions {
  length: number;
  count: number;
  seed?: number;
}

const WORDS = [
  "context",
  "ranker",
  "vault",
  "gateway",
  "embedding",
  "vector",
  "neighbor",
  "audit",
  "watcher",
  "session",
  "graph",
  "person",
  "service",
  "metric",
  "latency",
  "throughput",
  "memory",
  "snapshot",
  "manifest",
  "cluster",
  "schema",
  "migrate",
  "transaction",
  "checkpoint",
  "rollback",
  "consent",
  "redact",
  "verify",
  "signature",
  "release",
] as const;

export function synthesizeText(opts: SynthesizeTextOptions): string[] {
  const seed = opts.seed ?? SYNTHETIC_TEXT_DEFAULT_SEED;
  const rng = mulberry32(seed);
  const out: string[] = [];
  for (let i = 0; i < opts.count; i += 1) {
    const parts: string[] = [];
    let used = 0;
    while (used < opts.length) {
      const w = WORDS[Math.floor(rng() * WORDS.length)] ?? "context";
      parts.push(w);
      used += w.length + 1;
    }
    out.push(parts.join(" "));
  }
  return out;
}
