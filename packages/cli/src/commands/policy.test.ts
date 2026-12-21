import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { type PolicyIpc, parsePolicyArgs, runPolicyCommand } from "./policy.ts";

function fakeClient(responses: ReadonlyArray<unknown> = []): {
  client: PolicyIpc;
  calls: Array<{ method: string; params: unknown }>;
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  let idx = 0;
  const client: PolicyIpc = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      const r = idx < responses.length ? responses[idx] : { ok: true };
      idx += 1;
      return r as T;
    },
  };
  return { client, calls };
}

describe("parsePolicyArgs", () => {
  it("defaults to show when no subcommand is given", () => {
    expect(parsePolicyArgs([])).toEqual({ kind: "show" });
  });

  it("parses show", () => {
    expect(parsePolicyArgs(["show"])).toEqual({ kind: "show" });
  });

  it("parses verify", () => {
    expect(parsePolicyArgs(["verify"])).toEqual({ kind: "verify" });
  });

  it("parses sign with a file arg", () => {
    expect(parsePolicyArgs(["sign", "org.toml"])).toEqual({ kind: "sign", file: "org.toml" });
  });

  it("parses push with a file arg (alias of sign)", () => {
    expect(parsePolicyArgs(["push", "org.toml"])).toEqual({ kind: "sign", file: "org.toml" });
  });

  it("parses trust with a pubkey", () => {
    expect(parsePolicyArgs(["trust", "BASE64KEY"])).toEqual({ kind: "trust", pubkey: "BASE64KEY" });
  });

  it("parses refetch", () => {
    expect(parsePolicyArgs(["refetch"])).toEqual({ kind: "refetch" });
  });

  it("throws when sign is given without a file", () => {
    expect(() => parsePolicyArgs(["sign"])).toThrow("Usage: nimbus policy sign <file.toml>");
  });

  it("throws when push is given without a file", () => {
    expect(() => parsePolicyArgs(["push"])).toThrow("Usage: nimbus policy push <file.toml>");
  });

  it("throws when trust is given without a pubkey", () => {
    expect(() => parsePolicyArgs(["trust"])).toThrow("Usage: nimbus policy trust <pubkeyBase64>");
  });

  it("throws on an unknown subcommand", () => {
    expect(() => parsePolicyArgs(["bogus"])).toThrow("Unknown subcommand: bogus");
  });
});

describe("runPolicyCommand", () => {
  const cap = createStreamCapture();

  beforeEach(() => {
    cap.install();
  });
  afterEach(() => {
    cap.restore();
    cap.stdoutChunks.length = 0;
    cap.stderrChunks.length = 0;
  });
  afterAll(() => {
    cap.restore();
  });

  it("show calls policy.show and prints the result", async () => {
    const { client, calls } = fakeClient([{ version: 3, signer: "org" }]);
    await runPolicyCommand(client, { kind: "show" });
    expect(calls[0]).toEqual({ method: "policy.show", params: {} });
    expect(cap.stdoutChunks.join("")).toContain('"version": 3');
  });

  it("verify calls policy.verify and prints the result", async () => {
    const { client, calls } = fakeClient([{ valid: true }]);
    await runPolicyCommand(client, { kind: "verify" });
    expect(calls[0]).toEqual({ method: "policy.verify", params: {} });
    expect(cap.stdoutChunks.join("")).toContain('"valid": true');
  });

  it("sign reads the toml file and calls policy.sign with its content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nimbus-policy-test-"));
    try {
      const file = join(dir, "org.toml");
      const tomlBody = '[policy]\nname = "acme"\nmax_risk = 2\n';
      await writeFile(file, tomlBody, "utf8");

      const { client, calls } = fakeClient([{ applied: true }]);
      await runPolicyCommand(client, { kind: "sign", file });

      expect(calls[0]?.method).toBe("policy.sign");
      expect(calls[0]?.params).toEqual({ toml: tomlBody });
      const out = cap.stdoutChunks.join("");
      expect(out).toContain("Signed + applied policy:");
      expect(out).toContain('"applied": true');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("trust calls policy.trust with the pubkey and prints a confirmation", async () => {
    const { client, calls } = fakeClient([undefined]);
    await runPolicyCommand(client, { kind: "trust", pubkey: "BASE64KEY" });
    expect(calls[0]).toEqual({ method: "policy.trust", params: { pubkey: "BASE64KEY" } });
    expect(cap.stdoutChunks.join("")).toContain("Pinned org policy anchor pubkey BASE64KEY");
  });

  it("refetch calls policy.refetch and prints the result", async () => {
    const { client, calls } = fakeClient([{ refetched: true }]);
    await runPolicyCommand(client, { kind: "refetch" });
    expect(calls[0]).toEqual({ method: "policy.refetch", params: {} });
    expect(cap.stdoutChunks.join("")).toContain('"refetched": true');
  });
});

describe("nimbus policy freeze", () => {
  const cap = createStreamCapture();
  beforeEach(() => {
    cap.install();
  });
  afterEach(() => {
    cap.restore();
    cap.stdoutChunks.length = 0;
    cap.stderrChunks.length = 0;
    process.exitCode = 0;
  });
  afterAll(() => {
    cap.restore();
  });

  it("parses freeze and freeze --yes", () => {
    expect(parsePolicyArgs(["freeze"])).toEqual({ kind: "freeze", yes: false });
    expect(parsePolicyArgs(["freeze", "--yes"])).toEqual({ kind: "freeze", yes: true });
    expect(parsePolicyArgs(["freeze", "-y"])).toEqual({ kind: "freeze", yes: true });
    expect(() => parsePolicyArgs(["freeze", "--bogus"])).toThrow("Usage: nimbus policy freeze");
  });

  it("--yes declares kind cli FIRST, then calls policy.freeze, without asking", async () => {
    const { client, calls } = fakeClient([undefined, { frozen: true }]);
    const asked: string[] = [];
    await runPolicyCommand(
      client,
      { kind: "freeze", yes: true },
      {
        isTty: false,
        ask: async (q) => {
          asked.push(q);
          return "y";
        },
      },
    );
    expect(calls.map((c) => c.method)).toEqual(["session.declareKind", "policy.freeze"]);
    expect(calls[0]?.params).toEqual({ kind: "cli" });
    expect(asked).toEqual([]);
    expect(cap.stdoutChunks.join("")).toContain("frozen");
  });

  it("asks y/n in a TTY; a no changes nothing", async () => {
    const { client, calls } = fakeClient([]);
    const asked: string[] = [];
    await runPolicyCommand(
      client,
      { kind: "freeze", yes: false },
      {
        isTty: true,
        ask: async (q) => {
          asked.push(q);
          return "n";
        },
      },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("[y/N]");
    expect(calls).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("asks y/n in a TTY; a yes freezes", async () => {
    const { client, calls } = fakeClient([undefined, { frozen: true }]);
    await runPolicyCommand(
      client,
      { kind: "freeze", yes: false },
      { isTty: true, ask: async () => "yes" },
    );
    expect(calls.map((c) => c.method)).toEqual(["session.declareKind", "policy.freeze"]);
  });

  it("refuses in a non-TTY without --yes, never reading stdin or calling the gateway", async () => {
    const { client, calls } = fakeClient([]);
    await runPolicyCommand(
      client,
      { kind: "freeze", yes: false },
      {
        isTty: false,
        ask: async () => {
          throw new Error("must not ask");
        },
      },
    );
    expect(calls).toEqual([]);
    expect(cap.stderrChunks.join("")).toContain("--yes");
    expect(process.exitCode).toBe(2);
  });

  it("reports no_anchor_pinned and exits non-zero", async () => {
    const { client } = fakeClient([undefined, { frozen: false, reason: "no_anchor_pinned" }]);
    await runPolicyCommand(
      client,
      { kind: "freeze", yes: true },
      { isTty: false, ask: async () => "" },
    );
    expect(cap.stderrChunks.join("")).toContain("No org policy anchor is pinned");
    expect(process.exitCode).toBe(1);
  });
});

describe("nimbus policy trust while frozen", () => {
  const cap = createStreamCapture();
  beforeEach(() => {
    cap.install();
  });
  afterEach(() => {
    cap.restore();
    cap.stdoutChunks.length = 0;
    cap.stderrChunks.length = 0;
    process.exitCode = 0;
  });
  afterAll(() => {
    cap.restore();
  });

  it("prints a clear message for same_key_while_frozen and exits non-zero", async () => {
    const client: PolicyIpc = {
      call: async <T>(): Promise<T> => {
        throw new Error("same_key_while_frozen: policy trust: this key is the frozen anchor key");
      },
    };
    await runPolicyCommand(client, { kind: "trust", pubkey: "OLDKEY" });
    expect(cap.stderrChunks.join("")).toContain("frozen anchor key");
    expect(cap.stdoutChunks.join("")).not.toContain("Pinned");
    expect(process.exitCode).toBe(1);
  });

  it("rethrows any other error", async () => {
    const client: PolicyIpc = {
      call: async <T>(): Promise<T> => {
        throw new Error("boom");
      },
    };
    await expect(runPolicyCommand(client, { kind: "trust", pubkey: "K" })).rejects.toThrow("boom");
  });
});
