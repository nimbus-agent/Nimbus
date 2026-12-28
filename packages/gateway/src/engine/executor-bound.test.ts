// packages/gateway/src/engine/executor-bound.test.ts
// Phase 9.7 D0b: the gate phases of a bound write (I54, static D42). Every branch the phases add to
// `executor.ts` is covered here (the file is pinned at 100%). SYNTHETIC rows only, passed through
// the constructor's `writeTable` seam: no production row is bound.
import { describe, expect, test } from "bun:test";
import {
  SYNTH_PREPARE_IDS,
  SYNTH_REPLY,
  synthBound,
  synthBoundRow,
} from "../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import {
  type ConnectorWriteRow,
  row as makeRow,
  textField,
  withBound,
  withPreview,
} from "../connectors/connector-writes/types.ts";
import { CONFIRM_MISMATCH_REASON, type ExecutorDelegationDep } from "./executor.ts";
import { PREPARE_REFUSALS } from "./prepare-step.ts";
import {
  CONFIRM_TEXT,
  DIGEST,
  DIR,
  FLAT,
  harness,
  inputOf,
  lastAuditJson,
  NESTED,
  rejectedWith,
  writesOf,
} from "./testing/executor-bound.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("a bound write prepares and binds on every door shape", () => {
  for (const [name, action] of [
    ["the act door's nested payload", NESTED],
    ["a flat payload", FLAT],
    ["a model-origin action", { ...NESTED, origin: "model" } as PlannedAction],
  ] as const) {
    test(`${name}: the prepare read runs, the gateway's value is injected, the reply stays out`, async () => {
      const h = harness();
      const r = await h.exec.execute(action);
      expect(r).toEqual({ status: "ok", result: { applied: true } });
      const sent = writesOf(h);
      expect(sent).toHaveLength(1);
      expect(inputOf(sent[0])).toEqual({ dir: DIR, planDigest: DIGEST });
      // The prepare reply (`summary`) is nowhere in the write's input or its result.
      expect(JSON.stringify(sent[0])).not.toContain(SYNTH_REPLY.summary);
      expect(JSON.stringify(r)).not.toContain(SYNTH_REPLY.summary);
    });
  }

  test("the injected action keeps its type, its routing key and its origin", async () => {
    const h = harness();
    await h.exec.execute({ ...NESTED, origin: "model" });
    expect(writesOf(h)[0]).toEqual({
      type: "iac.terraform.apply",
      origin: "model",
      payload: { mcpToolId: "iac_synth_apply", input: { dir: DIR, planDigest: DIGEST } },
    });
  });

  test("the prepare read is audited and ledgered BEFORE the write's own rows (I29)", async () => {
    const h = harness();
    await h.exec.execute(NESTED);
    expect(h.log).toEqual([
      "audit:iac.write.prepare:not_required", // the prepare read's own audit and egress rows...
      "egress:iac:authorized",
      "dispatch:iac.write.prepare",
      "prompt",
      "audit:iac.terraform.apply:approved", // ...then the write's
      "egress:iac:authorized",
      "dispatch:iac.terraform.apply",
    ]);
    expect(h.audits.map((a) => a.actionType)).toEqual(["iac.write.prepare", "iac.terraform.apply"]);
    expect(h.audits.map((a) => a.hitlStatus)).toEqual(["not_required", "approved"]);
  });

  test("the prepare read runs through the executor's own dispatch as <service>.write.prepare", async () => {
    const h = harness();
    await h.exec.execute(NESTED);
    expect(h.dispatched[0]).toEqual({
      type: "iac.write.prepare",
      payload: { mcpToolId: "iac_synth_plan", input: { dir: DIR } },
    });
  });

  test("the prompt shows the prepared facts, never the bound value or the raw reply", async () => {
    const h = harness();
    await h.exec.execute(NESTED);
    expect(h.prompts[0]).toContain("Prepared:");
    expect(h.prompts[0]).toContain(`Plan: ${SYNTH_REPLY.summary}`);
    expect(h.prompts[0]).not.toContain(DIGEST);
    const shown = h.details[0] as { prepared?: { status: string; fields: unknown[] } };
    expect(shown.prepared?.status).toBe("ok");
  });

  test("facts past the display cap are counted in the preview", async () => {
    const many = Array.from({ length: 22 }, (_, i) => ({ label: `f${i}`, value: "v" }));
    const h = harness({ row: synthBoundRow(3, synthBound({ select: () => many })) });
    await h.exec.execute(NESTED);
    expect(h.prompts[0]).toContain("(2 more fields not shown)");
  });

  test("an owner decline dispatches no write, injects nothing; the prepare rows remain", async () => {
    const h = harness({ approve: false });
    const r = await h.exec.execute(NESTED);
    expect(r.status).toBe("rejected");
    expect(writesOf(h)).toEqual([]);
    expect(h.audits.map((a) => `${a.actionType}:${a.hitlStatus}`)).toEqual([
      "iac.write.prepare:not_required",
      "iac.terraform.apply:rejected",
    ]);
    expect(h.egress.at(-1)?.resultStatus).toBe("blocked");
  });

  test("an ordinary (non-bound) write is dispatched as an equal copy of the action", async () => {
    const plain = withPreview(makeRow("plain_apply", "iac.pulumi.up", "write", 3), {
      target: "{dir}",
      summary: "Up {dir}",
      fields: [textField("dir")],
    });
    const h = harness({ row: synthBoundRow(3), extraRows: [plain] });
    const action: PlannedAction = { type: "iac.pulumi.up", payload: { input: { dir: DIR } } };
    await h.exec.execute(action);
    expect(h.dispatched).toEqual([action]);
  });
});

describe("a bound write is never delegated: the local owner sees the prepared facts (I20/I54)", () => {
  function delegationWith(calls: string[]): ExecutorDelegationDep {
    return {
      store: {
        activeDelegateePeer: () => {
          calls.push("store");
          return "peer:bob";
        },
        activeDelegateFor: () => {
          calls.push("store");
          return true;
        },
      },
      isOperatorValid: () => true,
      requestRemote: async () => {
        calls.push("remote");
        return { kind: "answered", peerId: "peer:bob", approved: true };
      },
      requestRemoteConfirmed: async () => {
        calls.push("remote-confirmed");
        return { kind: "answered", peerId: "peer:bob", approved: true, typed: CONFIRM_TEXT };
      },
    };
  }

  for (const wave of [3, 4] as const) {
    test(`wave ${wave}: the delegate stub is never asked; the owner's prompt shows the facts and the write is bound`, async () => {
      const calls: string[] = [];
      const h = harness({ row: synthBoundRow(wave), delegation: delegationWith(calls) });
      const r = await h.exec.execute(NESTED);
      expect(r.status).toBe("ok");
      expect(calls).toEqual([]);
      const owner = wave === 3 ? h.prompts : h.confirmed.map((c) => c.prompt);
      expect(owner).toHaveLength(1);
      expect(owner[0]).toContain("Prepared:");
      expect(inputOf(writesOf(h)[0])["planDigest"]).toBe(DIGEST);
    });
  }

  test("a delegate-eligible ORDINARY write is still delegated (the fallback is scoped to bound rows)", async () => {
    const calls: string[] = [];
    const plain = withPreview(makeRow("plain_apply", "iac.pulumi.up", "write", 3), {
      target: "{dir}",
      summary: "Up {dir}",
      fields: [textField("dir")],
    });
    const h = harness({ extraRows: [plain], delegation: delegationWith(calls) });
    await h.exec.execute({ type: "iac.pulumi.up", payload: { input: { dir: DIR } } });
    expect(calls).toContain("remote");
    expect(h.prompts).toEqual([]);
  });

  test("a failed prepare means nobody is asked, the owner included", async () => {
    const calls: string[] = [];
    const h = harness({
      delegation: delegationWith(calls),
      prepareReply: () => {
        throw new Error("down");
      },
    });
    const r = await h.exec.execute(NESTED);
    rejectedWith(r, PREPARE_REFUSALS.failed);
    expect(calls).toEqual([]);
    expect(h.prompts).toEqual([]);
  });
});

describe("the audit row reconciles what was bound without carrying it (fix 4)", () => {
  test("a SHA-256 of the canonical JSON of the injected values is in the write's audit row", async () => {
    const h = harness();
    await h.exec.execute(NESTED);
    const want = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([["planDigest", DIGEST]]))
      .digest("hex");
    const audit = lastAuditJson(h);
    expect(audit["boundValuesSha256"]).toBe(want);
    expect(h.audits.at(-1)?.actionJson).not.toContain(DIGEST);
  });

  test("the digest is the same whatever order the values were bound in (keys sorted)", async () => {
    const binds = (order: readonly string[]) =>
      order.map((field) => ({ field, from: () => `v-${field}` }));
    const digestFor = async (order: readonly string[]): Promise<unknown> => {
      const h = harness({ row: synthBoundRow(3, { ...synthBound(), binds: binds(order) }) });
      await h.exec.execute(NESTED);
      return lastAuditJson(h)["boundValuesSha256"];
    };
    const want = new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify([
          ["alpha", "v-alpha"],
          ["mid", "v-mid"],
          ["zeta", "v-zeta"],
        ]),
      )
      .digest("hex");
    expect(await digestFor(["zeta", "alpha", "mid"])).toBe(want);
    expect(await digestFor(["alpha", "mid", "zeta"])).toBe(want);
  });

  test("the digest orders keys by code unit, so case and integer-like keys are stable", async () => {
    const binds = (order: readonly string[]) =>
      order.map((field) => ({ field, from: () => `v-${field}` }));
    const digestFor = async (order: readonly string[]): Promise<unknown> => {
      const h = harness({ row: synthBoundRow(3, { ...synthBound(), binds: binds(order) }) });
      await h.exec.execute(NESTED);
      return lastAuditJson(h)["boundValuesSha256"];
    };
    // Code-unit order: "10" < "9" < "B" < "a"; localeCompare would put "a" before "B".
    const want = new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify([
          ["10", "v-10"],
          ["9", "v-9"],
          ["B", "v-B"],
          ["a", "v-a"],
        ]),
      )
      .digest("hex");
    expect(await digestFor(["a", "B", "9", "10"])).toBe(want);
  });

  test("a declined write still records the digest; an ordinary write records none", async () => {
    const declined = harness({ approve: false });
    await declined.exec.execute(NESTED);
    expect(lastAuditJson(declined)["boundValuesSha256"]).toBeString();
    const plain = withPreview(makeRow("plain_apply", "iac.pulumi.up", "write", 3), {
      target: "{dir}",
      summary: "Up {dir}",
      fields: [textField("dir")],
    });
    const h = harness({ extraRows: [plain] });
    await h.exec.execute({ type: "iac.pulumi.up", payload: { input: { dir: DIR } } });
    expect(lastAuditJson(h)["boundValuesSha256"]).toBeUndefined();
  });
});

describe("Wave 4 composes with the bound write (D0a)", () => {
  test("prepare runs before the typed prompt, which shows the facts; the typed check still decides", async () => {
    const h = harness({ row: synthBoundRow(4) });
    const r = await h.exec.execute(NESTED);
    expect(r.status).toBe("ok");
    expect(h.log.indexOf("dispatch:iac.write.prepare")).toBeLessThan(
      h.log.indexOf("prompt:confirmed"),
    );
    expect(h.confirmed[0]?.confirmText).toBe(CONFIRM_TEXT);
    expect(h.confirmed[0]?.prompt).toContain("Prepared:");
    expect(inputOf(writesOf(h)[0])["planDigest"]).toBe(DIGEST);
  });

  test("a wrong typed text: prepared, asked, rejected, nothing bound or dispatched", async () => {
    const h = harness({ row: synthBoundRow(4), typed: "iac/PROD" });
    const r = await h.exec.execute(NESTED);
    rejectedWith(r, CONFIRM_MISMATCH_REASON);
    expect(writesOf(h)).toEqual([]);
    expect(h.dispatched).toHaveLength(1);
  });

  test("an unrenderable confirm target is refused AFTER the prepare read ran, before any prompt", async () => {
    const h = harness({ row: synthBoundRow(4) });
    const r = await h.exec.execute({
      type: "iac.terraform.apply",
      payload: { input: { dir: "" } },
    });
    expect(r.status).toBe("rejected");
    expect(h.confirmed).toEqual([]);
    expect(writesOf(h)).toEqual([]);
  });
});

describe("a bound write with a diff shows it and records its digest (D1c)", () => {
  const FILES_INPUT = {
    dir: DIR,
    files: [
      { path: "a.txt", content: "A2\n" },
      { path: "b.txt", content: "fresh\n" },
    ],
  };
  const DIFF_ACTION: PlannedAction = {
    type: "iac.terraform.apply",
    payload: { mcpToolId: "iac_synth_apply", input: FILES_INPUT },
  };
  const diffReply = () => ({
    ...SYNTH_REPLY,
    files: [
      { path: "a.txt", exists: true, oldContent: "A1\n" },
      { path: "b.txt", exists: false },
    ],
    diff: "FORGED-BY-CONNECTOR",
  });
  function diffRow(): ConnectorWriteRow {
    const base = withPreview(makeRow("synth_apply", "iac.terraform.apply", "write", 3), {
      target: "{dir}",
      summary: "Apply {dir}",
      fields: [textField("dir"), { key: "files", label: "Files", kind: "diff" }],
    });
    const bound = synthBound({
      argKeys: ["dir", "files"],
      args: (input) => ({ dir: input["dir"], files: input["files"] }),
      maxReplyBytes: 100_000,
      maxInputBytes: 100_000,
      diff: {
        maxOldBytes: 1000,
        maxDiffBytes: 5000,
        files: (picked, reply) => {
          const inFiles = picked["files"] as Array<{ path: string; content: string }>;
          const got = (reply as ReturnType<typeof diffReply>).files;
          if (got.length !== inFiles.length) return undefined;
          return inFiles.map((f, i) => ({
            path: f.path,
            oldContent: got[i]?.exists === true ? got[i]?.oldContent : undefined,
            newContent: f.content,
          }));
        },
      },
    });
    return withBound(base, bound, SYNTH_PREPARE_IDS);
  }

  test("the preview carries the gateway's diff, and the prompt text contains it", async () => {
    const h = harness({ row: diffRow(), prepareReply: diffReply });
    const r = await h.exec.execute(DIFF_ACTION);
    expect(r.status).toBe("ok");
    const shown = h.details[0] as { diff?: { files: Array<{ path: string; state: string }> } };
    expect(shown.diff?.files.map((f) => [f.path, f.state])).toEqual([
      ["a.txt", "modified"],
      ["b.txt", "new"],
    ]);
    expect(h.prompts[0]).toContain("=== a.txt (modified)");
    expect(h.prompts[0]).toContain("-A1");
    expect(h.prompts[0]).toContain("+A2");
    expect(h.prompts[0]).toContain("+fresh");
    expect(h.prompts[0]).toContain("End of diff: 2 files, +2 -1");
    expect(h.prompts[0]).not.toContain("FORGED-BY-CONNECTOR");
    // The diff is the last thing in the prompt body.
    expect(h.prompts[0]?.trimEnd().endsWith("End of diff: 2 files, +2 -1")).toBe(true);
  });

  test("the audit row carries diffSha256 of the rendered diff; the diff itself is not stored", async () => {
    const h = harness({ row: diffRow(), prepareReply: diffReply });
    await h.exec.execute(DIFF_ACTION);
    const shown = h.details[0] as { diff?: { sha256: string } };
    const audit = lastAuditJson(h);
    expect(audit["diffSha256"]).toBe(shown.diff?.sha256);
    expect(audit["diffSha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(h.audits.at(-1)?.actionJson).not.toContain("-A1");
  });

  test("a declined write still records the digest of what was shown", async () => {
    const h = harness({ row: diffRow(), prepareReply: diffReply, approve: false });
    await h.exec.execute(DIFF_ACTION);
    expect(lastAuditJson(h)["diffSha256"]).toBeString();
  });

  test("a row without a diff shows none and records no digest", async () => {
    const h = harness();
    await h.exec.execute(NESTED);
    expect(h.details[0]).not.toHaveProperty("diff");
    expect(h.prompts[0]).not.toContain("End of diff");
    expect(lastAuditJson(h)["diffSha256"]).toBeUndefined();
  });

  test("a diff the step cannot make refuses before any prompt", async () => {
    const h = harness({ row: diffRow(), prepareReply: () => ({ ...diffReply(), files: [] }) });
    const r = await h.exec.execute(DIFF_ACTION);
    expect(r.status).toBe("rejected");
    expect(h.prompts).toEqual([]);
    expect(writesOf(h)).toEqual([]);
  });
});
