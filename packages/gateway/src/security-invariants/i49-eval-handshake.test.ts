import { describe, expect, test } from "bun:test";

import { evalRoleModuleGraph } from "../../test/helpers/eval-module-graph.ts";

// I49 / D38 with the contract-version handshake in the eval path: the spec builder now imports
// `extensions/handshake-spec.ts` to wrap a declaring package, and that module must keep the eval
// role's graph as dependency-free as it was (i49-extension-eval.test.ts walks the same graph).
describe("I49 — the eval graph with the handshake wrapper in it", () => {
  test("the eval role's graph contains handshake-spec.ts and still reaches no Vault, DB, IPC, egress or run path", () => {
    const rel = evalRoleModuleGraph();
    // Red-proof: the walk reaches the wrapper through the eval spec builder.
    expect(rel).toContain("extensions/eval/eval-spawn-spec.ts");
    expect(rel).toContain("extensions/handshake-spec.ts");
    expect(rel.filter((f) => /(^|\/)(db|vault|ipc|egress)\//.test(f))).toEqual([]);
    expect(
      rel.filter((f) => f === "engine/executor.ts" || /^gateway-main(\.ts$|\/)/.test(f)),
    ).toEqual([]);
    expect(rel).not.toContain("extensions/extension-runtime.ts");
  });
});
