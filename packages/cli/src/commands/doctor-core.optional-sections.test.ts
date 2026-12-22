import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import {
  doctorPrintExtensions,
  doctorPrintIndexConfidence,
  doctorPrintMigrations,
  doctorPrintOncallPush,
  doctorPrintRegistries,
} from "./doctor-core.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("doctorPrintIndexConfidence (v0.1.1 index health)", () => {
  const log: string[] = [];
  const orig = console.log;
  beforeEach(() => {
    log.length = 0;
    console.log = (...a: unknown[]) => {
      log.push(a.map(String).join(" "));
    };
  });
  afterEach(() => {
    console.log = orig;
  });

  const hasWarn = (): boolean => log.some((l) => l.includes("[warn]"));
  const hasOk = (): boolean => log.some((l) => l.includes("[ok]"));

  it("warns and scores 1 when confidence is below the threshold", () => {
    const exit = doctorPrintIndexConfidence({ confidence: 41, confidenceUnavailableReason: null });
    expect(exit).toBe(1);
    expect(hasWarn()).toBe(true);
    expect(log.some((l) => l.includes("41"))).toBe(true);
  });

  it("treats the threshold itself as OK, not a warning", () => {
    // The spec says "below 60", so 60 must pass. An off-by-one here trains people to ignore the
    // line on a perfectly healthy index.
    const exit = doctorPrintIndexConfidence({ confidence: 60, confidenceUnavailableReason: null });
    expect(exit).toBe(0);
    expect(hasOk()).toBe(true);
    expect(hasWarn()).toBe(false);
  });

  it("says empty rather than warning about a low score on an empty index", () => {
    // The zero-items line above it already covers this condition; a second [warn] for the same
    // fact is noise, and "0/100 confidence" would read as a verdict on a brand-new install.
    const exit = doctorPrintIndexConfidence({
      confidence: null,
      confidenceUnavailableReason: "empty_index",
    });
    expect(exit).toBe(0);
    expect(hasWarn()).toBe(false);
  });

  it("stays SILENT on a gateway too old to return the field", () => {
    // Same rule the embedding check follows: a false green, or a false red, is worse than no line.
    const exit = doctorPrintIndexConfidence({});
    expect(exit).toBe(0);
    expect(log).toHaveLength(0);
  });
});

describe("doctorPrintOncallPush", () => {
  const log: string[] = [];
  const orig = console.log;
  beforeEach(() => {
    log.length = 0;
    console.log = (...a: unknown[]) => {
      log.push(a.map(String).join(" "));
    };
  });
  afterEach(() => {
    console.log = orig;
  });

  it("disabled -> 0 and prints nothing", () => {
    expect(doctorPrintOncallPush({ enabled: false, identity: "unresolved" })).toBe(0);
    expect(log).toHaveLength(0);
  });
  it("enabled + unresolved -> 1 with [warn]", () => {
    expect(doctorPrintOncallPush({ enabled: true, identity: "unresolved" })).toBe(1);
    expect(log.some((l) => l.includes("[warn]"))).toBe(true);
  });
  it("enabled + resolved -> 0 with [ok]", () => {
    expect(doctorPrintOncallPush({ enabled: true, identity: "resolved" })).toBe(0);
    expect(log.some((l) => l.includes("[ok]"))).toBe(true);
  });
  it("a ChatOps namespace with ChatOps not running -> 1, names the namespace and both fixes", () => {
    const code = doctorPrintOncallPush({
      enabled: true,
      identity: "resolved",
      chatops: { namespace: "project:pay", posting: false },
    });
    expect(code).toBe(1);
    const warn = log.find((l) => l.startsWith("[warn]")) ?? "";
    expect(warn).toContain('"project:pay"');
    expect(warn).toContain("[chatops]");
    expect(warn).toContain("chatops_namespace");
  });
  it("a ChatOps namespace that is posting -> 0, and the [ok] line names it", () => {
    expect(
      doctorPrintOncallPush({
        enabled: true,
        identity: "resolved",
        chatops: { namespace: "project:pay", posting: true },
      }),
    ).toBe(0);
    expect(log.some((l) => l.startsWith("[ok]") && l.includes("project:pay"))).toBe(true);
  });
  it("no namespace (no chat sink, by design) -> 0, no ChatOps warning", () => {
    expect(
      doctorPrintOncallPush({
        enabled: true,
        identity: "resolved",
        chatops: { namespace: null, posting: false },
      }),
    ).toBe(0);
    expect(log.some((l) => l.startsWith("[warn]"))).toBe(false);
  });
  it("the newest brief skipped ChatOps for lack of notify channels -> 1, quoting the reason", () => {
    const newest = {
      delivery: {
        chatops: {
          outcome: "skipped",
          reason: "namespace project:pay has no notify channels",
          at: 1,
        },
      },
    };
    const code = doctorPrintOncallPush(
      { enabled: true, identity: "resolved", chatops: { namespace: "project:pay", posting: true } },
      newest,
    );
    expect(code).toBe(1);
    expect(log.some((l) => l.includes("namespace project:pay has no notify channels"))).toBe(true);
  });
  it("a newest brief that posted, or a malformed one, adds no warning", () => {
    for (const newest of [
      { delivery: { chatops: { outcome: "delivered", at: 1 } } },
      { delivery: "x" },
      null,
      undefined,
    ]) {
      log.length = 0;
      const r = {
        enabled: true,
        identity: "resolved",
        chatops: { namespace: "project:pay", posting: true },
      };
      expect(doctorPrintOncallPush(r, newest)).toBe(0);
    }
  });
  it("empty object (older gateway) -> 0, silent", () => {
    expect(doctorPrintOncallPush({})).toBe(0);
    expect(log).toHaveLength(0);
  });
});

describe("doctorPrintExtensions", () => {
  /** Answers by METHOD name: `createMockIpcClient` throws a code-less Error once its queue empties. */
  function byMethod(answer: (method: string) => unknown): Pick<IPCClient, "call"> {
    return {
      call: async <T>(method: string): Promise<T> => answer(method) as T,
    };
  }

  beforeEach(() => {
    out.reset();
  });

  it("asks extension.list for connector requirements", async () => {
    const seen: unknown[] = [];
    const client: Pick<IPCClient, "call"> = {
      call: async <T>(_method: string, params?: unknown): Promise<T> => {
        seen.push(params);
        return { extensions: [], runtimeEnabled: true } as T;
      },
    };
    await doctorPrintExtensions(client);
    expect(seen).toEqual([{ includeRequires: true }]);
  });

  it("Method not found on extension.list is quiet", async () => {
    const client = byMethod(() => {
      throw Object.assign(new Error("nope"), { code: -32601 });
    });
    expect(await doctorPrintExtensions(client)).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("any other failure warns and exits 1", async () => {
    const client = byMethod(() => {
      throw new Error("down");
    });
    expect(await doctorPrintExtensions(client)).toBe(1);
    expect(out.stdout).toContain("[warn] Extensions: status check failed (down).");
  });

  it("a malformed response warns and exits 1", async () => {
    expect(await doctorPrintExtensions(byMethod(() => "garbage"))).toBe(1);
    expect(out.stdout).toContain("[warn] Extensions: malformed extension.list response");
  });

  it("an unapproved extension prints the formatter line and exits 1", async () => {
    const client = byMethod((method) =>
      method === "extension.list"
        ? { runtimeEnabled: true, extensions: [{ id: "a", runState: "no_grant" }] }
        : undefined,
    );
    expect(await doctorPrintExtensions(client)).toBe(1);
    expect(out.stdout).toContain("[warn] Extensions: 1 installed extension(s) not approved");
  });
});

describe("doctorPrintRegistries", () => {
  function byMethod(answer: (method: string) => unknown): Pick<IPCClient, "call"> {
    return {
      call: async <T>(method: string): Promise<T> => answer(method) as T,
    };
  }
  const fresh = { name: "main", generatedAt: "2026-10-17T00:00:00Z", stale: false };

  beforeEach(() => {
    out.reset();
  });

  it("silent when no registries are configured", async () => {
    const client = byMethod((m) =>
      m === "registry.list"
        ? { registries: [] }
        : { extensions: [{ id: "local.one", source_registry: null }] },
    );
    expect(await doctorPrintRegistries(client)).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("doctor warns about an extension whose source registry was removed", async () => {
    const client = byMethod((m) =>
      m === "registry.list"
        ? { registries: [fresh] }
        : { extensions: [{ id: "acme.tool", source_registry: "internal" }] },
    );
    expect(await doctorPrintRegistries(client)).toBe(1);
    expect(out.stdout).toContain('(acme.tool from "internal")');
  });

  it("doctor warns about a registry whose index is stale (generatedAt older than 30 days)", async () => {
    const client = byMethod((m) =>
      m === "registry.list"
        ? { registries: [{ name: "main", generatedAt: "2026-08-01T00:00:00Z", stale: true }] }
        : { extensions: [] },
    );
    expect(await doctorPrintRegistries(client)).toBe(1);
    expect(out.stdout).toContain('the index of "main" was generated 2026-08-01T00:00:00Z');
  });

  it("Method not found on registry.list (an older gateway) is quiet", async () => {
    const client = byMethod(() => {
      throw Object.assign(new Error("nope"), { code: -32601 });
    });
    expect(await doctorPrintRegistries(client)).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("any other failure warns and exits 1", async () => {
    const client = byMethod(() => {
      throw new Error("down");
    });
    expect(await doctorPrintRegistries(client)).toBe(1);
    expect(out.stdout).toContain("[warn] Extension registries: status check failed (down).");
  });

  it("a malformed response warns and exits 1", async () => {
    expect(await doctorPrintRegistries(byMethod(() => "garbage"))).toBe(1);
    expect(out.stdout).toContain("[warn] Extension registries: malformed registry.list response");
  });
});

describe("doctorPrintMigrations", () => {
  function byMethod(answer: (method: string) => unknown): Pick<IPCClient, "call"> {
    return {
      call: async <T>(method: string): Promise<T> => answer(method) as T,
    };
  }
  const row = (state: string, error: string | null = null) => ({
    id: "m-1",
    legacyServiceId: "fixturewise",
    extensionId: "com.example.fixturewise",
    version: "1.0.0",
    state,
    error,
  });

  beforeEach(() => {
    out.reset();
  });

  it("silent with no migrations, and for an approved one", async () => {
    expect(await doctorPrintMigrations(byMethod(() => ({ migrations: [] })))).toBe(0);
    expect(await doctorPrintMigrations(byMethod(() => ({ migrations: [row("approved")] })))).toBe(
      0,
    );
    expect(out.stdout).toBe("");
  });

  it("warns about a migration awaiting approval and names accept and decline", async () => {
    const client = byMethod(() => ({ migrations: [row("awaiting_approval")] }));
    expect(await doctorPrintMigrations(client)).toBe(1);
    expect(out.stdout).toContain("[warn] Connector migration: fixturewise moved out");
    expect(out.stdout).toContain("nimbus connector migrate accept m-1 (or decline m-1)");
  });

  it("warns about a failed migration with its reason and names retry once", async () => {
    const client = byMethod(() => ({
      migrations: [row("failed", "offline — run `nimbus connector migrate retry`")],
    }));
    expect(await doctorPrintMigrations(client)).toBe(1);
    expect(out.stdout).toContain("could not be moved to com.example.fixturewise");
    expect(out.stdout.match(/migrate retry/g)).toHaveLength(1);
  });

  it("a declined migration is a quiet note that names retry, and does not fail doctor", async () => {
    const client = byMethod(() => ({ migrations: [row("declined")] }));
    expect(await doctorPrintMigrations(client)).toBe(0);
    expect(out.stdout).toContain("[info] Connector migration: fixturewise stays off");
    expect(out.stdout).toContain("nimbus connector migrate retry");
  });

  it("Method not found on migration.list (an older gateway) is quiet", async () => {
    const client = byMethod(() => {
      throw Object.assign(new Error("nope"), { code: -32601 });
    });
    expect(await doctorPrintMigrations(client)).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("any other failure, or a malformed response, warns and exits 1", async () => {
    const down = byMethod(() => {
      throw new Error("down");
    });
    expect(await doctorPrintMigrations(down)).toBe(1);
    expect(out.stdout).toContain("[warn] Connector migration: status check failed (down).");
    expect(await doctorPrintMigrations(byMethod(() => ({ migrations: [{ id: 1 }] })))).toBe(1);
    expect(out.stdout).toContain("malformed migration.list response");
  });
});
