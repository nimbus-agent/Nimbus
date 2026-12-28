import { describe, expect, test } from "bun:test";
import type { AppendAuditEntryFields } from "../db/audit-chain.ts";
import { deps } from "./testing/toolgen-invoke-gate.test-helpers.ts";
import { invokeSavedTool, type ToolgenInvokeDeps } from "./toolgen-invoke-gate.ts";

describe("invokeSavedTool audit", () => {
  test("a model call's row names the owner approval it ran under, on success and on refusal (I60)", async () => {
    const rows: AppendAuditEntryFields[] = [];
    const audit = (row: AppendAuditEntryFields): void => {
      rows.push(row);
    };
    const ok = deps({
      audit,
      spawn: async () => ({
        call: async () => "r",
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    });
    expect(
      (await invokeSavedTool({ toolId: "t1", input: { q: "x" }, approvalAuditId: 42 }, ok)).status,
    ).toBe("executed");
    await invokeSavedTool({ toolId: "t1", input: {}, approvalAuditId: 43 }, deps({ audit }));
    await invokeSavedTool({ toolId: "t1", input: { q: "x" } }, ok);
    expect(rows.map((r) => JSON.parse(r.actionJson)["approvedBy"])).toEqual([42, 43, undefined]);
    // The second call is a pre-spawn refusal (missing required input), not a failed spawn.
    expect(JSON.parse(rows[1]?.actionJson ?? "{}")).toMatchObject({
      outcome: "refused",
      code: "ERR_TOOLGEN_INPUT_INVALID",
      approvedBy: 43,
    });
  });

  test("exactly one row per outcome, and neither input nor output appears in it", async () => {
    const rows: AppendAuditEntryFields[] = [];
    const d = deps({
      audit: (row) => {
        rows.push(row);
      },
      spawn: async () => ({
        call: async () => "SECRET-OUTPUT",
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    });
    const out = await invokeSavedTool({ toolId: "t1", input: { q: "SECRET-INPUT" } }, d);
    expect(out.status).toBe("executed");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actionType).toBe("tool.invoke");
    expect(rows[0]?.hitlStatus).toBe("not_required");
    expect(rows[0]?.timestamp).toBe(1_000);
    // Spec §5: the audit trail must not become a second copy of the user's data.
    expect(rows[0]?.actionJson).not.toContain("SECRET-INPUT");
    expect(rows[0]?.actionJson).not.toContain("SECRET-OUTPUT");
  });

  test("a refusal writes exactly one row, and the row says it was refused", async () => {
    const rows: AppendAuditEntryFields[] = [];
    const out = await invokeSavedTool(
      { toolId: "t1", input: {} },
      deps({
        audit: (r) => {
          rows.push(r);
        },
      }),
    );
    // Asserted, not assumed: without these two the test passes even if `{}` SUCCEEDS, since the
    // row count is one either way.
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.code).toBe("ERR_TOOLGEN_INPUT_INVALID");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.actionJson ?? "{}")).toMatchObject({
      outcome: "refused",
      code: "ERR_TOOLGEN_INPUT_INVALID",
    });
  });

  test("a failed execution writes exactly one row", async () => {
    const rows: AppendAuditEntryFields[] = [];
    const out = await invokeSavedTool(
      { toolId: "t1", input: { q: "x" } },
      deps({
        audit: (r) => {
          rows.push(r);
        },
        spawn: async () => ({
          call: async () => {
            throw new Error("boom");
          },
          close: async () => {},
          describe: async () => ({ name: "", description: "", inputSchema: {} }),
        }),
      }),
    );
    expect(out.status).toBe("failed");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.actionJson ?? "{}")).toMatchObject({ outcome: "failed" });
  });

  test("the row carries the caller's session id when one was supplied", async () => {
    const rows: AppendAuditEntryFields[] = [];
    await invokeSavedTool(
      { toolId: "t1", input: { q: "x" }, sessionId: "sess-9" },
      deps({
        audit: (r) => {
          rows.push(r);
        },
        spawn: async () => ({
          call: async () => "ok",
          close: async () => {},
          describe: async () => ({ name: "", description: "", inputSchema: {} }),
        }),
      }),
    );
    expect(rows[0]?.sessionId).toBe("sess-9");
  });

  test("the row OMITS sessionId entirely when the caller supplied none", async () => {
    const rows: AppendAuditEntryFields[] = [];
    await invokeSavedTool(
      { toolId: "t1", input: { q: "x" } },
      deps({
        audit: (r) => {
          rows.push(r);
        },
        spawn: async () => ({
          call: async () => "ok",
          close: async () => {},
          describe: async () => ({ name: "", description: "", inputSchema: {} }),
        }),
      }),
    );
    // `exactOptionalPropertyTypes`: the key must be ABSENT, not present-and-undefined.
    expect(rows[0] !== undefined && "sessionId" in rows[0]).toBe(false);
  });
});

test("a long error is capped in the row but NOT in the returned outcome", async () => {
  // The row should not store the full 2000 characters; the returned outcome should keep them.
  const rows: AppendAuditEntryFields[] = [];
  const longError = "x".repeat(2000);
  const out = await invokeSavedTool(
    { toolId: "t1", input: { q: "x" } },
    deps({
      audit: (r) => {
        rows.push(r);
      },
      spawn: async () => ({
        call: async () => {
          throw new Error(longError);
        },
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    }),
  );
  expect(out.status).toBe("failed");
  // The returned outcome MUST carry the full error message for the operator to read.
  expect(out.status === "failed" && out.error).toContain(longError);
  // The audit row's actionJson must be shorter and have truncation marker.
  const actionJson = JSON.parse(rows[0]?.actionJson ?? "{}");
  expect(actionJson.error).toBeDefined();
  expect(actionJson.error.length).toBeLessThan(longError.length);
  expect(actionJson.error).toContain("[truncated]");
});

test("a short error is stored verbatim with no truncation marker", async () => {
  const rows: AppendAuditEntryFields[] = [];
  const out = await invokeSavedTool(
    { toolId: "t1", input: { q: "x" } },
    deps({
      audit: (r) => {
        rows.push(r);
      },
      spawn: async () => ({
        call: async () => {
          throw new Error("boom");
        },
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    }),
  );
  expect(out.status).toBe("failed");
  const actionJson = JSON.parse(rows[0]?.actionJson ?? "{}");
  expect(actionJson.error).toBe("boom");
  expect(actionJson.error).not.toContain("[truncated]");
});

test("a multi-byte message is not corrupted when capped", async () => {
  // Verifies that we slice on code points, not bytes, so emojis don't get split and create U+FFFD.
  const rows: AppendAuditEntryFields[] = [];
  const emojiError = "🙂".repeat(600); // 600 emojis, each 4 bytes in UTF-8
  const out = await invokeSavedTool(
    { toolId: "t1", input: { q: "x" } },
    deps({
      audit: (r) => {
        rows.push(r);
      },
      spawn: async () => ({
        call: async () => {
          throw new Error(emojiError);
        },
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    }),
  );
  expect(out.status).toBe("failed");
  const actionJson = JSON.parse(rows[0]?.actionJson ?? "{}");
  // The stored error should be shorter (capped at 512 code points).
  expect(actionJson.error.length).toBeLessThan(emojiError.length);
  // Most importantly, it should NOT contain the replacement character U+FFFD.
  expect(actionJson.error).not.toContain("\uFFFD");
  // It should still parse as valid JSON (already done by JSON.parse above).
  expect(typeof actionJson.error).toBe("string");
});

describe("a throwing audit sink cannot double-write or reclassify the outcome", () => {
  // The defect this pins: `succeed()` used to be called INSIDE the `try`, so a `deps.audit` that
  // threw was caught by the surrounding `catch`, seen as a plain `Error` (not a `ToolgenError`),
  // routed to `fail()` -- and audited AGAIN. Two reachable consequences:
  //
  //   - a DETERMINISTIC throw (the DB closed at shutdown, a full disk): the second append threw
  //     too, escaped the catch and propagated, so a tool that RAN, made real brokered network
  //     requests and produced a result yielded a JSON-RPC error, exit 127, and ZERO audit rows.
  //   - a TRANSIENT throw (SQLITE_BUSY -- reachable; the embedding backfill writes constantly):
  //     the second append SUCCEEDED and the chain permanently recorded `outcome: "failed"` for an
  //     execution that succeeded, with the audit subsystem's own error text in the tool's `error`.
  //
  // The write is hoisted out of the `try` now, so this is structural rather than a swallowed catch.
  test("a deterministically throwing audit sink is called ONCE and does not turn a success into a failure", async () => {
    let calls = 0;
    let toolRan = 0;
    const d = deps({
      audit: () => {
        calls += 1;
        throw new Error("audit sink is down");
      },
      spawn: async () => ({
        call: async () => {
          toolRan += 1;
          return { ok: 1 };
        },
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    });

    // The failure surfaces to the caller rather than being swallowed -- but it surfaces ONCE, and
    // never as a `failed` outcome, which would be a false statement about an execution that
    // succeeded.
    await expect(invokeSavedTool({ toolId: "t1", input: { q: "x" } }, d)).rejects.toThrow(
      "audit sink is down",
    );

    // Asserted, not assumed: without this the call-count assertion would hold vacuously if a
    // future change made this path refuse before ever spawning.
    expect(toolRan).toBe(1);
    expect(calls).toBe(1);
  });

  test("a TRANSIENT audit failure cannot rewrite a success as `failed` on a retry row", async () => {
    // The SQLITE_BUSY shape: the first append throws, a second would succeed. If a second append
    // ever happens, it lands here -- and it must not, so `rows` must stay empty.
    const rows: AppendAuditEntryFields[] = [];
    let calls = 0;
    const d = deps({
      audit: (r) => {
        calls += 1;
        if (calls === 1) throw new Error("SQLITE_BUSY: database is locked");
        rows.push(r);
      },
      spawn: async () => ({
        call: async () => ({ ok: 1 }),
        close: async () => {},
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    });

    await expect(invokeSavedTool({ toolId: "t1", input: { q: "x" } }, d)).rejects.toThrow(
      "SQLITE_BUSY",
    );
    expect(calls).toBe(1);
    expect(rows).toHaveLength(0);
  });

  test("the handle is still closed when the audit write throws", async () => {
    // The close lives in the `finally`, which now runs BEFORE the audit write rather than
    // alongside it -- so a throwing sink must not strand a live child process.
    let closed = 0;
    const d = deps({
      audit: () => {
        throw new Error("audit sink is down");
      },
      spawn: async () => ({
        call: async () => ({ ok: 1 }),
        close: async () => {
          closed += 1;
        },
        describe: async () => ({ name: "", description: "", inputSchema: {} }),
      }),
    });
    await expect(invokeSavedTool({ toolId: "t1", input: { q: "x" } }, d)).rejects.toThrow();
    expect(closed).toBe(1);
  });
});

describe("ERR_TOOLGEN_NOT_SAVED distinguishes 'never saved' from 'saved but disabled'", () => {
  // Registry absence has TWO causes that a bare `ERR_TOOLGEN_NOT_SAVED` conflates: the tool was
  // never saved at all, and the tool IS saved but was skipped at boot because its signature no
  // longer verifies. In the second case `nimbus tool list` shows the tool WITH a `disabledReason`,
  // so "not saved" reads as a contradiction of what the user was just told.
  test("a saved-but-disabled row's reason is carried into the refusal", async () => {
    const out = await invokeSavedTool(
      { toolId: "t1" },
      deps({
        registry: { savedTools: () => [] } as unknown as ToolgenInvokeDeps["registry"],
        disabledReasonFor: () => "signature_mismatch",
      }),
    );
    expect(out.status === "refused" && out.code).toBe("ERR_TOOLGEN_NOT_SAVED");
    expect(out.status === "refused" && out.reason).toContain("signature_mismatch");
  });

  test("a genuinely unsaved tool still refuses with NO reason attached", async () => {
    // The negative control: without it the assertion above would pass for a change that always
    // attached some text, which would put "disabled" language in front of a tool that was simply
    // never saved.
    const out = await invokeSavedTool(
      { toolId: "t1" },
      deps({
        registry: { savedTools: () => [] } as unknown as ToolgenInvokeDeps["registry"],
        disabledReasonFor: () => null,
      }),
    );
    expect(out.status === "refused" && out.code).toBe("ERR_TOOLGEN_NOT_SAVED");
    expect(out.status === "refused" && out.reason).toBeUndefined();
  });
});
