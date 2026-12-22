import { describe, expect, test } from "bun:test";
import { runExtensionSearch } from "./extension-registry-cmds.ts";
import { harness } from "./testing/extension-registry-cmds.test-helpers.ts";

describe("nimbus extension search", () => {
  test("prints a table tagged with the registry, then one line per failing registry", async () => {
    const h = harness(() => ({
      results: [
        {
          registry: "main",
          id: "acme.tool",
          name: "Tool",
          publisherId: "acme",
          latestStable: "1.0.0",
          latestBeta: null,
        },
      ],
      errors: [{ registry: "gone", error: "ERR_REGISTRY_UNREACHABLE: nope" }],
    }));
    expect(await runExtensionSearch("tool", false, h.deps)).toBe(0);
    expect(h.calls).toEqual([{ method: "registry.search", params: { query: "tool" } }]);
    const lines = h.stdout().trimEnd().split("\n");
    expect(lines[0]).toContain("Registry");
    expect(lines[1]).toContain("main");
    expect(lines[1]).toContain("acme.tool");
    expect(lines.at(-1)).toBe("registry gone: ERR_REGISTRY_UNREACHABLE: nope");
  });

  test("a blocked result is marked in the name column", async () => {
    const h = harness(() => ({
      results: [
        {
          registry: "main",
          id: "acme.tool",
          name: "Tool",
          publisherId: "acme",
          latestStable: "1.0.0",
          latestBeta: null,
          blocked: true,
        },
      ],
      errors: [],
    }));
    await runExtensionSearch("tool", false, h.deps);
    expect(h.stdout()).toContain("Tool [blocked]");
  });

  test("a verified publisher is marked with its handle; others get a dash (R6)", async () => {
    const h = harness(() => ({
      results: [
        {
          registry: "main",
          id: "acme.tool",
          name: "Tool",
          publisherId: "acme",
          latestStable: "1.0.0",
          latestBeta: null,
          verifiedPublisher: { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" },
        },
        {
          registry: "main",
          id: "other.tool",
          name: "Other",
          publisherId: "other",
          latestStable: "1.0.0",
          latestBeta: null,
          verifiedPublisher: null,
        },
      ],
      errors: [],
    }));
    await runExtensionSearch("tool", false, h.deps);
    const [, verified, unverified] = h.stdout().trimEnd().split("\n");
    expect(verified).toContain("✓ @acme-dev");
    expect(unverified).not.toContain("✓");
  });

  test("an empty query is a usage error and calls nothing", async () => {
    const h = harness(() => ({}));
    expect(await runExtensionSearch("  ", false, h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
  });
});

describe("nimbus extension search — output modes", () => {
  test("--json prints the gateway's answer verbatim, errors included", async () => {
    const answer = {
      results: [],
      errors: [{ registry: "gone", error: "ERR_REGISTRY_UNREACHABLE: nope" }],
    };
    const h = harness(() => answer);
    expect(await runExtensionSearch("tool", true, h.deps)).toBe(0);
    expect(JSON.parse(h.stdout())).toEqual(answer);
  });

  test("no match prints a placeholder rather than an empty table", async () => {
    const h = harness(() => ({ results: [], errors: [] }));
    expect(await runExtensionSearch("nothing", false, h.deps)).toBe(0);
    expect(h.stdout()).toBe("(no matching extensions)\n");
  });

  test("an entry with no stable and no beta release shows a dash for both", async () => {
    const h = harness(() => ({
      results: [
        {
          registry: "main",
          id: "acme.beta-only",
          name: "Beta",
          publisherId: "acme",
          latestStable: null,
          latestBeta: "0.2.0-beta.1",
        },
        {
          registry: "main",
          id: "acme.none",
          name: "None",
          publisherId: "acme",
          latestStable: null,
          latestBeta: null,
        },
      ],
      errors: [],
    }));
    expect(await runExtensionSearch("acme", false, h.deps)).toBe(0);
    const [header, beta, none] = h.stdout().trimEnd().split("\n");
    expect(header).toMatch(
      /^Registry\s+ID\s+Name\s+Publisher\s+Verified\s+Stable\s+Beta\s+Quality$/,
    );
    expect(beta?.split(/\s+/).slice(-3)).toEqual(["-", "0.2.0-beta.1", "—"]);
    expect(none?.split(/\s+/).slice(-3)).toEqual(["-", "-", "—"]);
  });

  test("the Quality column shows the offered version's score, or a dash when not scored", async () => {
    const row = (id: string, quality: unknown) => ({
      registry: "main",
      id,
      name: "Tool",
      publisherId: "acme",
      latestStable: "1.0.0",
      latestBeta: null,
      quality,
    });
    const h = harness(() => ({
      results: [
        row("acme.scored", { score: 87, cases: 8, passed: 7 }),
        row("acme.unscored", null),
        row("acme.malformed", { score: "87" }),
        row("acme.fraction", { score: 87.5 }),
        row("acme.over", { score: 101 }),
        row("acme.under", { score: -1 }),
        row("acme.absent", undefined),
      ],
      errors: [],
    }));
    expect(await runExtensionSearch("acme", false, h.deps)).toBe(0);
    const [, scored, ...unshown] = h.stdout().trimEnd().split("\n");
    expect(scored?.split(/\s+/).at(-1)).toBe("87/100");
    expect(unshown).toHaveLength(6);
    for (const line of unshown) expect(line.split(/\s+/).at(-1)).toBe("—");
  });

  test("third-party strings in the table lose their control characters", async () => {
    const esc = String.fromCodePoint(0x1b);
    const h = harness(() => ({
      results: [
        {
          registry: "main",
          id: "acme.tool",
          name: `Tool${esc}[31m`,
          publisherId: `acme${esc}]0;x`,
          latestStable: "1.0.0",
          latestBeta: null,
        },
      ],
      errors: [{ registry: "gone", error: `ERR_REGISTRY_UNREACHABLE: ${esc}[2J` }],
    }));
    await runExtensionSearch("tool", false, h.deps);
    expect(h.stdout()).not.toContain(esc);
    expect(h.stdout()).toContain("Tool[31m");
  });
});
