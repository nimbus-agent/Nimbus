import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchAgentsRpc } from "./agents-rpc.ts";
import { freshDb, makeCtx } from "./testing/agents-rpc.test-helpers.ts";
import { notifyCalls } from "./testing/notify-calls.test-helpers.ts";

/** Creates a tmpdir with a nimbus.toml containing a [user] me_person_id entry. */
function makeTmpConfigDir(mePersonId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-agents-"));
  writeFileSync(join(dir, "nimbus.toml"), `[user]\nme_person_id = "${mePersonId}"\n`, "utf8");
  return dir;
}

// ---------------------------------------------------------------------------
// Branch-coverage additions — True Coverage Program B3b
// ---------------------------------------------------------------------------

describe("dispatchAgentsRpc — agents.expert limit validation", () => {
  test("valid integer limit is accepted and forwarded (limit defined arm)", async () => {
    const out = await dispatchAgentsRpc(
      "agents.expert",
      { topicOrFile: "src/x.ts", limit: 5 },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
  });

  test("limit: 0 (below 1) rejects with limit message", async () => {
    await expect(
      dispatchAgentsRpc("agents.expert", { topicOrFile: "src/x.ts", limit: 0 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("limit must be an integer"),
    });
  });

  test("limit: 1.5 (non-integer) rejects with limit message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.expert",
        { topicOrFile: "src/x.ts", limit: 1.5 },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("limit must be an integer"),
    });
  });

  test("limit: 99 (above MAX_LIMIT=25) rejects with limit message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.expert",
        { topicOrFile: "src/x.ts", limit: 99 },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("limit must be an integer"),
    });
  });

  test("limit: non-number (typed as unknown) rejects with limit message", async () => {
    const params: unknown = { topicOrFile: "src/x.ts", limit: "x" };
    await expect(
      dispatchAgentsRpc("agents.expert", params, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("limit must be an integer"),
    });
  });
});

describe("dispatchAgentsRpc — agents.impact depth+service validation", () => {
  test("valid depth (3) is accepted", async () => {
    const out = await dispatchAgentsRpc(
      "agents.impact",
      { fileOrPrUrl: "src/x.ts", depth: 3 },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
  });

  test("valid service is accepted", async () => {
    const out = await dispatchAgentsRpc(
      "agents.impact",
      { fileOrPrUrl: "src/x.ts", service: "github" },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
  });

  test("depth: 0 (below MIN_DEPTH=1) rejects with depth message", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "src/x.ts", depth: 0 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("depth must be an integer"),
    });
  });

  test("depth: 6 (above MAX_IMPACT_DEPTH=5) rejects with depth message", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "src/x.ts", depth: 6 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("depth must be an integer"),
    });
  });

  test("depth: 1.5 (non-integer) rejects with depth message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.impact",
        { fileOrPrUrl: "src/x.ts", depth: 1.5 },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("depth must be an integer"),
    });
  });

  test("service: empty string rejects with service message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.impact",
        { fileOrPrUrl: "src/x.ts", service: "" },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("service must be a non-empty string"),
    });
  });

  test("service: >64 chars rejects with service message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.impact",
        { fileOrPrUrl: "src/x.ts", service: "a".repeat(65) },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("service must be a non-empty string"),
    });
  });

  test("service: non-string (typed as unknown) rejects with service message", async () => {
    const params: unknown = { fileOrPrUrl: "src/x.ts", service: 42 };
    await expect(
      dispatchAgentsRpc("agents.impact", params, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("service must be a non-empty string"),
    });
  });
});

describe("dispatchAgentsRpc — agents.catchup sinceMs+service validation", () => {
  test("valid sinceMs (1000) is accepted", async () => {
    const out = await dispatchAgentsRpc("agents.catchup", { sinceMs: 1000 }, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
  });

  test("valid service is accepted", async () => {
    const out = await dispatchAgentsRpc(
      "agents.catchup",
      { service: "github" },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
  });

  test("sinceMs: negative rejects with sinceMs message", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", { sinceMs: -1 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("sinceMs must be"),
    });
  });

  test("sinceMs: above 90 days rejects with sinceMs message", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.catchup",
        { sinceMs: 91 * 24 * 60 * 60 * 1000 },
        makeCtx(freshDb()),
      ),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("sinceMs must be"),
    });
  });

  test("sinceMs: non-integer rejects with sinceMs message", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", { sinceMs: 1.5 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("sinceMs must be"),
    });
  });

  test("service: empty string rejects with service message", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", { service: "" }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("service must be"),
    });
  });

  test("service: non-string (typed as unknown) rejects with service message", async () => {
    const params: unknown = { service: 123 };
    await expect(
      dispatchAgentsRpc("agents.catchup", params, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("service must be"),
    });
  });
});

describe("dispatchAgentsRpc — agents.catchup configDir + mePersonId arms", () => {
  test("configDir defined + me_person_id set → mePersonIdOverride arm taken", async () => {
    const configDir = makeTmpConfigDir("person-abc-123");
    const ctx = makeCtx(freshDb(), { configDir });
    const out = await dispatchAgentsRpc("agents.catchup", {}, ctx);
    expect(out.kind).toBe("hit");
    // Confirm the brief was emitted (agent ran with mePersonIdOverride)
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const calls = notifyCalls(ctx.notify);
      if (calls.some((c) => c[0] === "catchup.briefReady")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const calls = notifyCalls(ctx.notify);
    expect(calls.some((c) => c[0] === "catchup.briefReady")).toBe(true);
  });

  test("configDir undefined → userToml = {} arm taken (mePersonId stays undefined)", async () => {
    // ctx has no configDir — tests the ctx.configDir === undefined arm
    const ctx = makeCtx(freshDb());
    const out = await dispatchAgentsRpc("agents.catchup", {}, ctx);
    expect(out.kind).toBe("hit");
  });

  test("configDir defined but no me_person_id → mePersonId undefined arm taken", async () => {
    // toml with [user] section but no me_person_id key → mePersonId stays undefined
    const dir = mkdtempSync(join(tmpdir(), "nimbus-agents-"));
    writeFileSync(join(dir, "nimbus.toml"), "[user]\n# no me_person_id here\n", "utf8");
    const ctx = makeCtx(freshDb(), { configDir: dir });
    const out = await dispatchAgentsRpc("agents.catchup", {}, ctx);
    expect(out.kind).toBe("hit");
  });
});
