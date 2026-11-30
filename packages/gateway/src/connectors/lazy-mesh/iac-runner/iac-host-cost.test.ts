import { describe, expect, test } from "bun:test";
import { withCostContext } from "./iac-host-cost.ts";
import type { IacHost } from "./iac-runner-types.ts";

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

describe("withCostContext", () => {
  test("no reader returns the same host", () => {
    const h = host();
    expect(withCostContext(h, undefined)).toBe(h);
  });

  test("a reader is added and every host method still delegates", async () => {
    const h = host();
    const wrapped = withCostContext(h, () => "EC2 (1 created): no history");
    expect(wrapped.costContext?.([])).toBe("EC2 (1 created): no history");
    await wrapped.preflight("t", {});
    expect(wrapped.recheckGit("w")).toBeUndefined();
    expect(wrapped.terraformRunDirs("w")).toEqual({ stagingDir: "s", approvedRoot: "a" });
    expect(wrapped.k8sServerFor?.("ctx", "ns")).toBe("ctx/ns");
    expect(h.calls).toEqual(["preflight", "recheckGit:w", "dirs:w"]);
  });

  test("a host without k8sServerFor stays without it", () => {
    const { k8sServerFor: _drop, ...rest } = host();
    const wrapped = withCostContext(rest, () => "x");
    expect(wrapped.k8sServerFor).toBeUndefined();
  });
});
