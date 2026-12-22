import type { RegistryVersionEntry } from "@nimbus-dev/registry-format";

export function quality(passed: number, cases: number): Record<string, unknown> {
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
  };
}

export function entry(publishedAt: string, q?: unknown): RegistryVersionEntry {
  const base = { channel: "stable", publishedAt };
  return (q === undefined ? base : { ...base, quality: q }) as unknown as RegistryVersionEntry;
}

export const NOW = Date.parse("2026-11-01T10:00:00Z");
