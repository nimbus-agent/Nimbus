import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allow, arn, type Harness, harness } from "../access/testing/access-sync.test-helpers.ts";
import { transitionHealth } from "../connectors/health.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import type { AgentsRpcContext } from "./agents-rpc/_shared.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  FLEET_ELIGIBILITY,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const ON = "[access_review]\naws = true\n";
const dirs: string[] = [];
let h: Harness | undefined;
afterEach(() => {
  h?.db.close();
  h = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const start = (): Harness => {
  h = harness(
    {
      roles: [{ name: "app", attached: ["p"] }],
      policies: [{ name: "p", document: allow("s3:*") }],
    },
    { [arn("policy/p")]: { s3: null } },
  );
  return h;
};

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-access-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

function call(
  params: unknown,
  over: Partial<AgentsRpcContext> = {},
  kind: ClientKind | null = "cli",
) {
  const seen: { method: string; params: unknown }[] = [];
  const out = dispatchAgentsRpc("agents.accessReview", params, {
    db: (h ?? start()).db,
    configDir: configDir(ON),
    notify: (method, p) => seen.push({ method, params: p }),
    ...(kind === null ? {} : { caller: { clientId: "c1", kind } }),
    ...over,
  });
  return { seen, out };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcCode?: number; message?: string };
    return `${String(err.rpcCode)} ${err.message ?? ""}`;
  }
  return "answered";
}

async function brief(params: unknown, over: Partial<AgentsRpcContext> = {}): Promise<string> {
  const { seen, out } = call(params, over);
  await out;
  for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(10);
  expect(seen.map((s) => s.method)).toEqual(["accessReview.briefReady"]);
  const [first] = seen;
  if (first === undefined) throw new Error("no notification arrived");
  return (first.params as { brief: string }).brief;
}

describe("who agents.accessReview serves", () => {
  const others = ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown", null] as const;
  test.each(others)("a %p caller is refused before any work", async (kind) => {
    const { seen, out } = call({}, {}, kind);
    expect(await refusal(out)).toContain("-32000 ERR_AGENT_FORBIDDEN_CLIENT");
    expect(seen).toEqual([]);
  });

  test("the desktop is served; LAN, the external surfaces and the fleet are not", async () => {
    await call({}, {}, "ui").out;
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.accessReview", { peerId: "p", writeAllowed }),
      ).toThrow(/not callable over LAN/);
    }
    expect(resolveExternalAgentMethod("accessReview")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("accessReview");
    expect(FLEET_ELIGIBILITY["agents.accessReview"]).toBe("deferred");
  });
});

describe("what it is asked", () => {
  test.each([
    [{ target: 5 }, "target"],
    [{ target: "a", policy: "b" }, "does not accept 'policy'"],
    [{ target: "x".repeat(801) }, "target"],
  ])("%j is refused", async (params, message) => {
    const said = await refusal(call(params).out);
    expect(said).toStartWith("-32602");
    expect(said).toContain(message);
  });

  test("no params at all asks about everything", async () => {
    await start().sync();
    expect(await brief(undefined)).toBe(await brief({}));
  });

  test("turned off, a mistake in the section and no configuration are each said", async () => {
    const said = (toml: string) => refusal(call({}, { configDir: configDir(toml) }).out);
    expect(await said("")).toContain("set `aws = true` or `okta = true` under [access_review]");
    expect(await said("[access_review]\naws = 5\n")).toMatch(/^-32602 .*aws/);
    const { out } = call({}, { configDir: undefined as never });
    expect(await refusal(out)).toContain("no configuration");
  });

  test("a name AWS does not have is refused, once AWS was read", async () => {
    const x = start();
    expect(await brief({ target: "nobody" })).toContain("has not been read whole yet");
    await x.sync();
    expect(await refusal(call({ target: "nobody" }).out)).toContain(
      "in AWS account 123456789012 is called nobody",
    );
  });
});

describe("what it answers", () => {
  test("a synthesis runner is never called, even one it is handed", async () => {
    let asked = 0;
    const run = () => {
      asked += 1;
      return Promise.reject(new Error("a model was asked"));
    };
    expect(await brief({}, { runner: { run } })).toContain("# Unused access");
    expect(asked).toBe(0);
  });

  test("why nothing new comes in stands above the summary", async () => {
    const x = start();
    expect(await brief({})).toContain("a gateway restart");
    upsertSchedulerRegistration(x.db, "aws_access", 21_600_000, Date.now(), false);
    expect(await brief({})).not.toContain("read of AWS");
    const after = async (event: Parameters<typeof transitionHealth>[2]) => {
      transitionHealth(x.db, "aws_access", event);
      return brief({});
    };
    const soon = new Date(Date.now() + 60_000);
    expect(await after({ type: "rate_limited", retryAfter: soon })).toContain("asked for a wait");
    expect(await after({ type: "persistent_error", error: "x `y`" })).toContain("failed: x y");
    expect(await after({ type: "unauthenticated" })).toContain("The last read of AWS failed");
    expect(await after({ type: "paused", reason: "r1" })).toContain("is paused: r1");
    expect(await after({ type: "not_configured" })).toContain("No AWS credential is stored");
  });
});
