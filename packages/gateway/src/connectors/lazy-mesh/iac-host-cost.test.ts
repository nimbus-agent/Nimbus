import { describe, expect, test } from "bun:test";
import { withCostReaders } from "./iac-host-cost.ts";
import type { IacHost } from "./iac-runner.ts";

function host(): IacHost & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    preflight: async () => {
      calls.push("preflight");
      return { ok: true } as never;
    },
    recheckGit: (w) => {
      calls.push(`recheckGit:${w}`);
      return undefined;
    },
    terraformRunDirs: (w) => {
      calls.push(`dirs:${w}`);
      return { stagingDir: "s", approvedRoot: "a" };
    },
    k8sServerFor: (c, n) => `${c}/${n}`,
  };
}

describe("withCostReaders", () => {
  test("no reader returns the same host", () => {
    const h = host();
    expect(withCostReaders(h, {})).toBe(h);
    expect(
      withCostReaders(h, {
        costContext: undefined,
        infracost: undefined,
        costEstimator: undefined,
      }),
    ).toBe(h);
  });

  test("a reader is added and every host method still delegates", async () => {
    const h = host();
    const wrapped = withCostReaders(h, { costContext: () => "EC2 (1 created): no history" });
    expect(wrapped.costContext?.([])).toBe("EC2 (1 created): no history");
    await wrapped.preflight("t", {});
    expect(wrapped.recheckGit("w")).toBeUndefined();
    expect(wrapped.terraformRunDirs("w")).toEqual({ stagingDir: "s", approvedRoot: "a" });
    expect(wrapped.k8sServerFor?.("ctx", "ns")).toBe("ctx/ns");
    expect(h.calls).toEqual(["preflight", "recheckGit:w", "dirs:w"]);
  });

  test("a host without k8sServerFor stays without it", () => {
    const { k8sServerFor: _drop, ...rest } = host();
    const wrapped = withCostReaders(rest, { costContext: () => "x" });
    expect(wrapped.k8sServerFor).toBeUndefined();
  });

  test("the Infracost reader and the estimator are added and called through", async () => {
    let estimator: "history" | "infracost" = "history";
    const seen: string[] = [];
    const wrapped = withCostReaders(host(), {
      infracost: async (json) => {
        seen.push(json);
        return { kind: "estimate", text: "monthly $1.00" };
      },
      costEstimator: () => estimator,
    });
    expect(wrapped.costContext).toBeUndefined();
    expect(wrapped.costEstimator?.()).toBe("history");
    estimator = "infracost";
    expect(wrapped.costEstimator?.()).toBe("infracost");
    expect(await wrapped.infracost?.("{}")).toEqual({ kind: "estimate", text: "monthly $1.00" });
    expect(seen).toEqual(["{}"]);
  });
});
