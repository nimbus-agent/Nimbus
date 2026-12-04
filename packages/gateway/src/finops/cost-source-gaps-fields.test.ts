import { describe, expect, test } from "bun:test";
import { decodeCostSyncCursor, encodeCostSyncCursor } from "./cost-source-gaps.ts";

const P = "nimbus-test1:";
const raw = (o: unknown): string =>
  P + Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const base = { gaps: {}, synced: {}, pending: {} };

describe("cost sync cursor: fullMonths and providersByScope (Phase 8 S5a-4)", () => {
  test("both fields round-trip", () => {
    const c = {
      ...base,
      fullMonths: ["2026-10", "2026-11"],
      providersByScope: { "org-1": { "2026-11": ["aws", "gcp"] } },
    };
    expect(decodeCostSyncCursor(P, encodeCostSyncCursor(P, c))).toEqual(c);
  });

  test("absent fields stay absent", () => {
    expect(decodeCostSyncCursor(P, encodeCostSyncCursor(P, base))).toEqual(base);
  });

  test("a bad month, a non-string or empty provider and a __proto__ key are dropped", () => {
    const c = decodeCostSyncCursor(
      P,
      raw({
        ...base,
        fullMonths: ["2026-13", "2026-10", 7],
        providersByScope: JSON.parse(
          '{"__proto__":{"2026-11":["aws"]},"org":{"2026-11":["aws","",3],"nope":["gcp"],"__proto__":["x"]}}',
        ),
      }),
    );
    expect(c.fullMonths).toEqual(["2026-10"]);
    expect(c.providersByScope).toEqual({ org: { "2026-11": ["aws"] } });
    expect(Object.hasOwn(c.providersByScope ?? {}, "__proto__")).toBe(false);
  });

  test("oversized lists are capped, never thrown", () => {
    const months = Array.from(
      { length: 40 },
      (_, i) => `20${String(20 + Math.floor(i / 12))}-${String((i % 12) + 1).padStart(2, "0")}`,
    );
    const providers = Array.from({ length: 30 }, (_, i) => `p${i}`);
    const c = decodeCostSyncCursor(
      P,
      raw({ ...base, fullMonths: months, providersByScope: { org: { "2026-11": providers } } }),
    );
    expect(c.fullMonths).toEqual(months.slice(-24));
    expect(c.providersByScope?.["org"]?.["2026-11"]).toEqual(providers.slice(0, 16));
  });

  test("a malformed field is dropped and the rest of the cursor survives", () => {
    const c = decodeCostSyncCursor(
      P,
      raw({ ...base, synced: { a: "2026-11-02" }, fullMonths: "x", providersByScope: [1] }),
    );
    expect(c).toEqual({ ...base, synced: { a: "2026-11-02" } });
  });
});
