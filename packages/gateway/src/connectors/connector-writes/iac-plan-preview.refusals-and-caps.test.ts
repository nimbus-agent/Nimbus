import { describe, expect, test } from "bun:test";
import { expectLinearGrowth, GROWTH_TEST_TIMEOUT_MS } from "../../testing/linear-growth.ts";
import { IAC_LIMITS } from "./iac-limits.ts";
import { renderPlanPreview } from "./iac-plan-preview.ts";
import {
  change,
  type Obj,
  plan,
  reason,
  render,
  SHA,
} from "./testing/iac-plan-preview.test-helpers.ts";

describe("renderPlanPreview: a plan the owner could not be shown is refused", () => {
  test.each([
    ["not an object", null],
    ["an array", []],
    ["no format_version", { ...plan([]), format_version: undefined }],
    ["an unknown major format_version", plan([], { format_version: "2.0" })],
    ["a non-numeric format_version", plan([], { format_version: "1.x" })],
    ["errored", plan([], { errored: true })],
    ["not applyable", plan([change("a.b", ["create"])], { applyable: false })],
    ["no terraform_version", plan([], { terraform_version: undefined })],
    ["resource_changes not a list", plan([], { resource_changes: {} })],
    ["a change that is not an object", plan(["x" as never])],
    ["no address", plan([{ ...change("a.b", ["create"]), address: undefined }])],
    ["a numeric address", plan([{ ...change("a.b", ["create"]), address: 5 }])],
    ["no type", plan([{ ...change("a.b", ["create"]), type: undefined }])],
    ["no provider_name", plan([{ ...change("a.b", ["create"]), provider_name: undefined }])],
    ["no change member", plan([{ ...change("a.b", ["create"]), change: undefined }])],
    ["actions not a list", plan([{ ...change("a.b", ["create"]), change: { actions: "create" } }])],
    ["an unknown action", plan([change("a.b", ["explode"])])],
    ["an unknown action pair", plan([change("a.b", ["create", "update"])])],
    ["an empty action list", plan([change("a.b", [])])],
    ["a no-op mixed with another", plan([change("a.b", ["no-op", "create"])])],
    ["output_changes not an object", plan([], { output_changes: [] })],
    ["an output change without actions", plan([], { output_changes: { o: {} } })],
    [
      "an output with an unknown action",
      plan([], { output_changes: { o: { actions: ["read"] } } }),
    ],
  ])("%s -> unshowable", (_name, p) => {
    expect(reason(p)).toBe("unshowable");
  });

  test("a bad plan hash is unshowable", () => {
    const out = renderPlanPreview(plan([]), "xyz");
    expect(out).toEqual({ ok: false, reason: "unshowable" });
  });

  test("an empty plan (no resource_changes at all) renders with zero counts", () => {
    const p = render({ ...plan([]), resource_changes: undefined });
    expect(p.lines[0]).toBe("Deletes: 0, Replaces: 0, Creates: 0, Updates: 0");
    expect(p.lines.at(-1)).toBe("End of plan: 0 changes (0 deletes, 0 replaces)");
  });

  test("a plan holding only no-ops renders empty counts and lists nothing", () => {
    const p = render(plan([change("a.b", ["no-op"])]));
    expect(p.changeCount).toBe(0);
    expect(p.lines.some((l) => l.startsWith("["))).toBe(false);
  });

  test("a destroy plan counts every delete", () => {
    const p = render(
      plan([
        change("a.b", ["delete"], { before: { id: "1" } }),
        change("a.c", ["delete"], { before: { id: "2" } }),
      ]),
    );
    expect(p.lines[0]).toBe("Deletes: 2, Replaces: 0, Creates: 0, Updates: 0");
    expect(p.deleteCount).toBe(2);
  });
});

describe("renderPlanPreview: caps refuse, they never truncate", () => {
  test("500 changes render; 501 are refused tooLarge", () => {
    const n = (k: number) =>
      plan(Array.from({ length: k }, (_, i) => change(`a.r${String(i)}`, ["create"])));
    // 500 short lines fit the text cap, so only the change cap is in play at 501.
    const ok = render(n(500), { maxRenderedBytes: 10_000_000 });
    expect(ok.changeCount).toBe(500);
    expect(reason(n(501), { maxRenderedBytes: 10_000_000 })).toBe("tooLarge");
  });

  test("no-op entries do not count against the change cap", () => {
    const many = Array.from({ length: 600 }, (_, i) => change(`n.r${String(i)}`, ["no-op"]));
    expect(render(plan(many)).changeCount).toBe(0);
  });

  test("501 output changes are refused", () => {
    const outputs: Obj = {};
    for (let i = 0; i < 501; i += 1) outputs[`o${String(i)}`] = { actions: ["create"] };
    expect(reason(plan([], { output_changes: outputs }), { maxRenderedBytes: 10_000_000 })).toBe(
      "tooLarge",
    );
  });

  test("text over 64 KiB is refused, and exactly at the cap is accepted", () => {
    const rows = (k: number) =>
      plan(
        Array.from({ length: k }, (_, i) =>
          change(`aws_s3_bucket.${"b".repeat(100)}${String(i)}`, ["create"]),
        ),
      );
    // find the largest k that fits, then k+1 must be refused: the boundary is the byte cap exactly
    let fit = 0;
    for (let k = 1; k <= 500; k += 1) {
      const out = renderPlanPreview(rows(k), SHA);
      if (!out.ok) break;
      fit = k;
      expect(out.preview.bytes).toBeLessThanOrEqual(IAC_LIMITS.maxRenderedBytes);
    }
    expect(fit).toBeGreaterThan(100);
    expect(fit).toBeLessThan(500);
    expect(reason(rows(fit + 1))).toBe("tooLarge");
  });

  test("an update with thousands of changed attributes is refused, not shown partly", () => {
    const before: Obj = {};
    const after: Obj = {};
    for (let i = 0; i < 5000; i += 1) {
      before[`attr_${String(i)}`] = "a";
      after[`attr_${String(i)}`] = "b";
    }
    expect(reason(plan([change("a.b", ["update"], { before, after })]))).toBe("tooLarge");
  });

  test("the defaults come from IAC_LIMITS", () => {
    expect(IAC_LIMITS.maxChanges).toBe(500);
    expect(IAC_LIMITS.maxRenderedBytes).toBe(65_536);
  });
});

describe("renderPlanPreview: costs linear, not quadratic, time", () => {
  const bigLimits = { maxChanges: 1_000_000, maxRenderedBytes: 1_000_000_000 };

  test(
    "changes: doubling the number of changes roughly doubles the time",
    () => {
      expectLinearGrowth({
        sizes: [500, 1000, 2000, 4000],
        repeats: 2,
        perSizeCeilingMs: 3000,
        makeCall: (n) => {
          const p = plan(
            Array.from({ length: n }, (_, i) =>
              change(`aws_s3_bucket.r${String(i)}`, ["update"], {
                before: { a: "x", b: 1, c: { d: 1 } },
                after: { a: "y", b: 2, c: { d: 2 } },
                after_unknown: { e: true },
              }),
            ),
          );
          return () => {
            expect(renderPlanPreview(p, SHA, bigLimits).ok).toBe(true);
          };
        },
      });
    },
    GROWTH_TEST_TIMEOUT_MS,
  );

  test(
    "attributes: one update with doubling attribute counts",
    () => {
      expectLinearGrowth({
        sizes: [1000, 2000, 4000, 8000],
        repeats: 2,
        perSizeCeilingMs: 3000,
        makeCall: (n) => {
          const before: Obj = {};
          const after: Obj = {};
          for (let i = 0; i < n; i += 1) {
            before[`k${String(i)}`] = i;
            after[`k${String(i)}`] = i + 1;
          }
          const p = plan([change("a.b", ["update"], { before, after })]);
          return () => {
            expect(renderPlanPreview(p, SHA, bigLimits).ok).toBe(true);
          };
        },
      });
    },
    GROWTH_TEST_TIMEOUT_MS,
  );

  test(
    "escaping: a long hostile address of escapable characters",
    () => {
      expectLinearGrowth({
        sizes: [25_000, 50_000, 100_000, 200_000],
        repeats: 1,
        perSizeCeilingMs: 3000,
        makeCall: (n) => {
          const p = plan([change(`\\\u202E\n`.repeat(Math.ceil(n / 3)).slice(0, n), ["create"])]);
          return () => {
            expect(renderPlanPreview(p, SHA, bigLimits).ok).toBe(true);
          };
        },
      });
    },
    GROWTH_TEST_TIMEOUT_MS,
  );

  test(
    "sensitive markers: a wide nested marker is scanned once per attribute",
    () => {
      expectLinearGrowth({
        sizes: [1000, 2000, 4000, 8000],
        repeats: 2,
        perSizeCeilingMs: 3000,
        makeCall: (n) => {
          const marker: Obj = {};
          const value: Obj = {};
          for (let i = 0; i < n; i += 1) {
            marker[`k${String(i)}`] = false;
            value[`k${String(i)}`] = i;
          }
          const p = plan([
            change("a.b", ["update"], {
              before: { big: value },
              after: { big: { ...value, extra: 1 } },
              before_sensitive: { big: marker },
              after_sensitive: { big: marker },
            }),
          ]);
          return () => {
            expect(renderPlanPreview(p, SHA, bigLimits).ok).toBe(true);
          };
        },
      });
    },
    GROWTH_TEST_TIMEOUT_MS,
  );
});
