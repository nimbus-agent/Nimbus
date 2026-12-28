/**
 * Edge paths of `cu-gate.ts` (invariant I35) that `cu-gate.test.ts` does not reach: how a seam's
 * refusal code survives the gate's outer catch, the post-`await` liveness re-checks on BOTH lanes,
 * an action queued behind one whose session ended meanwhile, and the record a non-`Error` throw
 * leaves behind.
 *
 * Every session id here is unique to this file. The gate's live-session map is module-private and
 * shared by every test file in the same `bun test` process, so a fixed id like `cu-gate.test.ts`'s
 * `"id-1"` would let this file evict another file's live session through the collision path.
 */
import { describe, expect, test } from "bun:test";
import { type OpenSessionRequest, openSession } from "./cu-gate.ts";
import {
  auditRows,
  expectNoLiveSession,
  ORIGIN,
  PLAIN_OBJECT_THROW,
  sessionRow,
  setupCuGateCoverageTests,
} from "./testing/cu-gate.coverage.test-helpers.ts";

const BARE_STRING_THROW: unknown = "seam threw a bare string";
const NULL_THROW: unknown = null;

const { harness } = setupCuGateCoverageTests();

describe("openSession — a seam's refusal reaches the caller and the audit row", () => {
  test("a launch-policy throw with no code of its own falls back to ERR_CU_BAD_LAUNCH", async () => {
    const h = harness({
      mutate: (d) => ({
        ...d,
        lanes: {
          ...d.lanes,
          terminal: {
            ...d.lanes.terminal,
            buildLaunchPolicy: () => {
              throw new Error("cwd must be absolute");
            },
          },
        },
      }),
    });
    const out = await openSession({ lane: "terminal", cwd: "work" }, h.deps);
    expect(out).toEqual({ status: "refused", code: "ERR_CU_BAD_LAUNCH" });
    // Decided before consent: the owner is never asked about a session that could not start.
    expect(h.prompts).toHaveLength(0);
    const [row] = auditRows(h.db, "computer.session");
    expect(row?.hitl_status).toBe("rejected");
    expect(row?.payload["outcome"]).toBe("refused_before_consent");
    expect(row?.payload["code"]).toBe("ERR_CU_BAD_LAUNCH");
  });

  test.each([
    ["an empty-string code", Object.assign(new Error("blank code"), { code: "" })],
    ["a non-string code", Object.assign(new Error("numeric code"), { code: 7 })],
    ["a bare string", BARE_STRING_THROW],
    ["null", NULL_THROW],
  ])("%s never becomes the refusal code — the fallback does", async (_label, thrown) => {
    const h = harness({
      mutate: (d) => ({
        ...d,
        lanes: {
          ...d.lanes,
          terminal: {
            ...d.lanes.terminal,
            buildLaunchPolicy: () => {
              throw thrown;
            },
          },
        },
      }),
    });
    const out = await openSession({ lane: "terminal", cwd: "/work" }, h.deps);
    expect(out).toEqual({ status: "refused", code: "ERR_CU_BAD_LAUNCH" });
    expect(h.prompts).toHaveLength(0);
    expect(h.calls).toEqual([]); // no lane was ever opened
  });

  test("a lane that config allows but the gate cannot prepare is refused before consent", async () => {
    // `screen` is a config-forward lane name with no implementation. The RPC transport refuses it
    // first; this is the gate's own second line, for a caller that skipped the transport.
    const h = harness({ allowedLanes: ["screen"] });
    const req = { lane: "screen" } as unknown as OpenSessionRequest;
    const out = await openSession(req, h.deps);
    expect(out).toEqual({ status: "refused", code: "ERR_CU_LANE_NOT_ALLOWED" });
    expect(h.prompts).toHaveLength(0);
    expect(h.calls).toEqual([]);
    const [row] = auditRows(h.db, "computer.session");
    expect(row?.payload["outcome"]).toBe("refused_before_consent");
  });

  test("an openLane rejection that is not an Error is still recorded by its text", async () => {
    const h = harness({
      mutate: (d) => ({
        ...d,
        lanes: {
          ...d.lanes,
          browser: {
            ...d.lanes.browser,
            openLane: async () => {
              throw PLAIN_OBJECT_THROW;
            },
          },
        },
      }),
    });
    const out = await openSession(
      { lane: "browser", navigateOrigins: [ORIGIN], scriptOrigins: [] },
      h.deps,
    );
    expect(out).toEqual({ status: "refused", code: "ERR_CU_LAUNCH_FAILED" });
    const rows = auditRows(h.db, "computer.session");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("approved"); // the owner DID approve the envelope
    expect(rows[0]?.payload["outcome"]).toBe("failed_after_approval");
    expect(rows[0]?.payload["error"]).toBe("driver threw a plain object");
  });

  test("a non-Error thrown while registering the session closes the lane and records its text", async () => {
    // The first clock read after the lane launched is the "opened" audit append; making that read
    // throw a bare string drives the registration catch with a value that is not an Error.
    let armed = false;
    const h = harness({
      now: () => {
        if (armed) {
          armed = false;
          throw BARE_STRING_THROW;
        }
        return 1000;
      },
      mutate: (d) => ({
        ...d,
        lanes: {
          ...d.lanes,
          browser: {
            ...d.lanes.browser,
            openLane: async (opts) => {
              armed = true;
              return d.lanes.browser.openLane(opts);
            },
          },
        },
      }),
    });
    const sessionId = h.deps.newId();
    const out = await openSession(
      { lane: "browser", navigateOrigins: [ORIGIN], scriptOrigins: [] },
      h.deps,
    );
    expect(out).toEqual({ status: "refused", code: "ERR_CU_LAUNCH_FAILED" });
    expect(h.calls).toEqual(["close"]); // the launched lane was torn down, not leaked
    const rows = auditRows(h.db, "computer.session");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload["stage"]).toBe("register_session");
    expect(rows[0]?.payload["error"]).toBe("seam threw a bare string");
    expect(sessionRow(h.db, sessionId)?.close_reason).toBe("failed_after_approval");
    await expectNoLiveSession(sessionId, h.deps);
  });
});
