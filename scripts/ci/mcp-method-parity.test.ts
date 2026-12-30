/**
 * The gateway lets a connection that declared `mcp` call only `MCP_METHODS` and `agents.*` (I63). The CLI
 * may not import the gateway, so this reads what the MCP server's source calls: a new tool whose method is
 * missing in the gateway fails here, not for its user.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_METHODS, mcpMayCall } from "../../packages/gateway/src/ipc/server/kind-policy.ts";

const CLI = join(import.meta.dir, "../../packages/cli/src");

function calledMethods(): Set<string> {
  const files = [...new Bun.Glob("mcp/**/*.ts").scanSync(CLI), "lib/agent-brief-request.ts"];
  const found = new Set<string>();
  for (const file of files) {
    if (/\.test(?:-helpers)?\.ts$/.test(file)) continue;
    const source = readFileSync(join(CLI, file), "utf8");
    for (const [, method] of source.matchAll(
      /\bcall(?:<[^;()]*>)?\(\s*["`]([a-z]+\.[^"`]+)["`]/g,
    )) {
      if (method !== undefined) found.add(method);
    }
  }
  found.delete("session.declareKind");
  return found;
}

describe("the methods of the MCP server and of an mcp connection", () => {
  test("the gateway lets every method through that the MCP server calls", () => {
    const called = calledMethods();
    expect([...called].filter((m) => !mcpMayCall(m))).toEqual([]);
    // The scan really sees both the plain calls and the briefs.
    expect(called.has("capture.submit")).toBe(true);
    expect([...called].some((m) => m.startsWith("agents.${"))).toBe(true);
  });

  test("the list holds nothing else but the two named exceptions", () => {
    const called = calledMethods();
    const extra = [...MCP_METHODS].filter((m) => !called.has(m)).sort();
    expect(extra).toEqual(["capture.mine", "gateway.ping"]);
  });
});
