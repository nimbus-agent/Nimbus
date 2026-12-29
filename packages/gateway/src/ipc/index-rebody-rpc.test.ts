import { describe, expect, test } from "bun:test";
import { loadSchedulerState, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import {
  clearedWatermarkWarning,
  dispatchIndexRebodyRpc,
  IndexRebodyRpcError,
  parseRebodyParams,
} from "./index-rebody-rpc.ts";
import { freshCtx, seedComplete, seedIncomplete } from "./testing/index-rebody-rpc.test-helpers.ts";

describe("dispatchIndexRebodyRpc", () => {
  test("returns { kind: 'miss' } for unknown methods", async () => {
    const { ctx } = freshCtx();
    const out = await dispatchIndexRebodyRpc("foo.bar", null, ctx);
    expect(out.kind).toBe("miss");
  });

  test("dry run reports the remaining incomplete count per service without fetching", async () => {
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "slack", "1");
    seedIncomplete(db, "slack", "2");
    seedIncomplete(db, "slack", "3");
    seedComplete(db, "slack", "4");
    seedComplete(db, "slack", "5");

    const out = await dispatchIndexRebodyRpc("index.rebody", { dryRun: true }, ctx);
    expect(out.kind).toBe("hit");
    const hit = (out as { kind: "hit"; value: { jobId: string } }).value;
    expect(hit.jobId).toMatch(/^rebody_/);

    await new Promise((r) => setTimeout(r, 50));
    const done = events.find((e) => e.method === "index.rebodyDone");
    expect(done).toBeDefined();
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["pending"]).toEqual({ slack: 3 });
    // slack genuinely recovers on rebody, so it must not be flagged as unrecoverable.
    expect(payload?.["cannotImprove"]).toEqual([]);
    // No progress notifications and no other-service side effects: dry-run never targets anything.
    expect(events.find((e) => e.method === "index.rebodyProgress")).toBeUndefined();
  });

  test("dry run flags whole cannot-improve services and per-type unrecoverable rows before any walk", async () => {
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "figma", "1", "file");
    seedIncomplete(db, "zoom", "1", "meeting");
    seedIncomplete(db, "slack", "1", "message");

    await dispatchIndexRebodyRpc("index.rebody", { dryRun: true }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["cannotImprove"]).toEqual(["figma", "zoom:meeting"]);
  });

  test("dry run names outlook:event and jira:alert (not outlook/jira) and omits firehydrant", async () => {
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "outlook", "1", "event");
    seedIncomplete(db, "outlook", "2", "email");
    seedIncomplete(db, "jira", "1", "alert");
    seedIncomplete(db, "jira", "2", "issue");
    seedIncomplete(db, "firehydrant", "1", "response_incident");

    await dispatchIndexRebodyRpc("index.rebody", { dryRun: true }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["pending"]).toEqual({ firehydrant: 1, jira: 2, outlook: 2 });
    expect(payload?.["cannotImprove"]).toEqual(["jira:alert", "outlook:event"]);
  });

  test("dry run flags a service merely ABSENT from REBODY_IMPROVABLE_TYPES, not only the pre-inversion hardcoded three", async () => {
    // "brand-new-saas" is not in REBODY_IMPROVABLE_TYPES — under the inverted,
    // correct-by-construction list it must still be reported as cannot-improve, with zero
    // maintenance action required.
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "brand-new-saas", "1");
    seedIncomplete(db, "slack", "1");

    await dispatchIndexRebodyRpc("index.rebody", { dryRun: true }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["pending"]).toEqual({ "brand-new-saas": 1, slack: 1 });
    expect(payload?.["cannotImprove"]).toEqual(["brand-new-saas"]);
  });

  test("params reject a non-object and an empty service", async () => {
    const { ctx } = freshCtx();
    await expect(dispatchIndexRebodyRpc("index.rebody", "nope", ctx)).rejects.toBeInstanceOf(
      IndexRebodyRpcError,
    );
    await expect(
      dispatchIndexRebodyRpc("index.rebody", { service: "" }, ctx),
    ).rejects.toBeInstanceOf(IndexRebodyRpcError);
  });

  test("params reject an empty type", async () => {
    const { ctx } = freshCtx();
    await expect(dispatchIndexRebodyRpc("index.rebody", { type: "" }, ctx)).rejects.toBeInstanceOf(
      IndexRebodyRpcError,
    );
  });

  test("params reject a malformed limit (typo'd string instead of a number)", async () => {
    const { ctx } = freshCtx();
    await expect(
      dispatchIndexRebodyRpc("index.rebody", { limit: "3" }, ctx),
    ).rejects.toBeInstanceOf(IndexRebodyRpcError);
  });

  test("params reject a malformed dryRun (would otherwise silently become a real run)", async () => {
    const { ctx } = freshCtx();
    await expect(
      dispatchIndexRebodyRpc("index.rebody", { dryRun: "true" }, ctx),
    ).rejects.toBeInstanceOf(IndexRebodyRpcError);
  });

  test("cancel for unknown jobId returns { cancelled: false }", async () => {
    const { ctx } = freshCtx();
    const out = await dispatchIndexRebodyRpc(
      "index.rebodyCancel",
      { jobId: "rebody_does_not_exist" },
      ctx,
    );
    expect(out.kind).toBe("hit");
    expect((out as { kind: "hit"; value: { cancelled: boolean } }).value.cancelled).toBe(false);
  });

  test("cancel rejects a non-string jobId", async () => {
    const { ctx } = freshCtx();
    await expect(
      dispatchIndexRebodyRpc("index.rebodyCancel", { jobId: 42 }, ctx),
    ).rejects.toBeInstanceOf(IndexRebodyRpcError);
  });

  test("cancel rejects null params (rec falls back to {})", async () => {
    const { ctx } = freshCtx();
    await expect(dispatchIndexRebodyRpc("index.rebodyCancel", null, ctx)).rejects.toBeInstanceOf(
      IndexRebodyRpcError,
    );
  });

  test("real run with an unknown/typo'd service emits index.rebodyError (-32602) and clears no watermark", async () => {
    const { ctx, db, events } = freshCtx();
    upsertSchedulerRegistration(db, "typo-service", 60_000, Date.now(), true);
    db.query(`UPDATE scheduler_state SET cursor = ? WHERE service_id = ?`).run(
      "existing-cursor",
      "typo-service",
    );

    const out = await dispatchIndexRebodyRpc("index.rebody", { service: "typo-service" }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    // Nothing was touched: no forceSync, no watermark clear, no wasted API quota.
    expect(loadSchedulerState(db, "typo-service")?.cursor).toBe("existing-cursor");
    const err = events.find((e) => e.method === "index.rebodyError");
    expect(err).toBeDefined();
    const errPayload = err?.params as Record<string, unknown> | undefined;
    expect(errPayload?.["code"]).toBe(-32602);
    expect(errPayload?.["message"]).toMatch(/typo-service/);
    expect(events.find((e) => e.method === "index.rebodyDone")).toBeUndefined();
  });

  test("real run with explicit service clears the watermark and, with no scheduler wired, still succeeds — but a cannot-improve service's pending count never moves", async () => {
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "figma", "p1");
    upsertSchedulerRegistration(db, "figma", 60_000, Date.now(), true);
    // Simulate an existing watermark that rebody must clear.
    db.query(`UPDATE scheduler_state SET cursor = ? WHERE service_id = ?`).run(
      "some-cursor",
      "figma",
    );
    expect(loadSchedulerState(db, "figma")?.cursor).toBe("some-cursor");

    const out = await dispatchIndexRebodyRpc("index.rebody", { service: "figma" }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    expect(loadSchedulerState(db, "figma")?.cursor).toBeNull();
    const progressEvents = events.filter((e) => e.method === "index.rebodyProgress");
    expect(progressEvents).toHaveLength(1);
    const done = events.find((e) => e.method === "index.rebodyDone");
    expect(done).toBeDefined();
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["targeted"]).toEqual(["figma"]);
    // succeeded=1 (the watermark clear + no-scheduler path "succeeded") coexists with an
    // UNMOVED pending count — that is the honesty requirement this test is pinning down.
    expect(payload?.["succeeded"]).toBe(1);
    expect(payload?.["failed"]).toBe(0);
    expect(payload?.["pendingBefore"]).toEqual({ figma: 1 });
    expect(payload?.["pendingAfter"]).toEqual({ figma: 1 });
    expect(payload?.["cannotImprove"]).toEqual(["figma"]);
  });

  test("real run auto-targets every service with pending rows, respecting limit", async () => {
    const { ctx, db, events } = freshCtx();
    seedIncomplete(db, "confluence", "1");
    seedIncomplete(db, "jira", "1");
    seedComplete(db, "github", "1");

    const out = await dispatchIndexRebodyRpc("index.rebody", { limit: 1 }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect((payload?.["targeted"] as string[] | undefined)?.length).toBe(1);
  });
});

describe("parseRebodyParams", () => {
  test("null params throws", () => {
    expect(() => parseRebodyParams(null)).toThrow(IndexRebodyRpcError);
  });

  test("array params throws", () => {
    expect(() => parseRebodyParams([])).toThrow(IndexRebodyRpcError);
  });

  test("primitive params throws", () => {
    expect(() => parseRebodyParams("x")).toThrow(IndexRebodyRpcError);
    expect(() => parseRebodyParams(1)).toThrow(IndexRebodyRpcError);
  });

  test("empty object yields all-undefined params", () => {
    expect(parseRebodyParams({})).toEqual({});
  });

  test("service present and non-empty is accepted", () => {
    expect(parseRebodyParams({ service: "slack" })).toEqual({ service: "slack" });
  });

  test("service present but not a string throws", () => {
    expect(() => parseRebodyParams({ service: 5 })).toThrow(IndexRebodyRpcError);
  });

  test("type present and non-empty is accepted", () => {
    expect(parseRebodyParams({ type: "issue" })).toEqual({ type: "issue" });
  });

  test("type present but not a string throws", () => {
    expect(() => parseRebodyParams({ type: 5 })).toThrow(IndexRebodyRpcError);
  });

  // `limit` bounds how many connectors get an unbounded full-account network
  // re-walk, so — unlike index.reembed — a malformed value is a hard error,
  // never a silent fallback to "target everything".
  test("limit non-number throws", () => {
    expect(() => parseRebodyParams({ limit: "10" })).toThrow(IndexRebodyRpcError);
  });

  test("limit NaN throws", () => {
    expect(() => parseRebodyParams({ limit: Number.NaN })).toThrow(IndexRebodyRpcError);
  });

  test("limit <= 0 throws", () => {
    expect(() => parseRebodyParams({ limit: 0 })).toThrow(IndexRebodyRpcError);
    expect(() => parseRebodyParams({ limit: -3 })).toThrow(IndexRebodyRpcError);
  });

  test("limit Infinity throws (finite check)", () => {
    expect(() => parseRebodyParams({ limit: Number.POSITIVE_INFINITY })).toThrow(
      IndexRebodyRpcError,
    );
  });

  test("valid positive limit is floored", () => {
    expect(parseRebodyParams({ limit: 4.9 }).limit).toBe(4);
  });

  test("limit omitted entirely is fine", () => {
    expect(parseRebodyParams({}).limit).toBeUndefined();
  });

  // `dryRun` mistyped-into-a-real-run is the worst version of the same
  // failure mode, so a non-boolean is rejected rather than coerced.
  test("dryRun non-boolean throws", () => {
    expect(() => parseRebodyParams({ dryRun: "yes" })).toThrow(IndexRebodyRpcError);
    expect(() => parseRebodyParams({ dryRun: 1 })).toThrow(IndexRebodyRpcError);
  });

  test("dryRun false is accepted and yields dryRun undefined", () => {
    expect(parseRebodyParams({ dryRun: false }).dryRun).toBeUndefined();
  });

  test("dryRun true is accepted", () => {
    expect(parseRebodyParams({ dryRun: true }).dryRun).toBe(true);
  });

  test("dryRun omitted entirely is fine", () => {
    expect(parseRebodyParams({}).dryRun).toBeUndefined();
  });
});

describe("clearedWatermarkWarning", () => {
  test("names the service and states the watermark/next-sync consequence", () => {
    const msg = clearedWatermarkWarning("confluence");
    expect(msg).toContain("confluence");
    expect(msg).toMatch(/watermark was already cleared/);
    expect(msg).toMatch(/next scheduled sync/);
  });
});
