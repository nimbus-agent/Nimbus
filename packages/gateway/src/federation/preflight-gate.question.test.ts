/** What the owner is shown before a colleague's preflight runs a command here (I24). */
import { describe, expect, test } from "bun:test";
import type { SandboxRunner } from "../platform/sandbox/index.ts";
import type { PreflightApprovalInput } from "./preflight-consent-broker.ts";
import {
  answerFederatedPreflight,
  type InboundPreflight,
  type PreflightGateCtx,
} from "./preflight-gate.ts";
import { runPreflightCommand } from "./preflight-runner.ts";

const REQUEST: InboundPreflight = {
  peerId: "peer:a",
  namespace: "payments",
  ref: "v1.4.2",
  changedSurface: ["chargeCard", "refund"],
  purpose: "release",
};
const CONFIG = { command: "bun", args: ["test"], cwd: "work/payments", timeoutSeconds: 60 };

/** Sends one request to an owner who says no; gives back what was asked, and the answer. */
async function ask(request: Partial<InboundPreflight> = {}, config = CONFIG) {
  const asked: PreflightApprovalInput[] = [];
  const ctx: PreflightGateCtx = {
    isPeerGranted: () => true,
    resolveCommand: () => config,
    requestApproval: async (input) => {
      asked.push(input);
      return "denied";
    },
    approvalWindowMs: 30_000,
    runCommand: () => Promise.reject(new Error("a refused preflight ran")),
    audit: () => {},
  };
  const answer = await answerFederatedPreflight(ctx, { ...REQUEST, ...request });
  return { asked, answer };
}

describe("answerFederatedPreflight - the question", () => {
  test("names the command and folder from this computer, and what the colleague passes on", async () => {
    // The folder exactly as the runner uses it: relative to where the gateway runs.
    let folder: string | undefined;
    const runner = {
      spawn: (_command: string, _args: string[], opts: { cwd: string }) => {
        folder = opts.cwd;
        throw new Error("not started in this test");
      },
    } as unknown as SandboxRunner;
    await runPreflightCommand(CONFIG, REQUEST, { createRunner: async () => runner });
    expect(folder).toBeString();

    const { asked } = await ask();
    expect(asked).toEqual([
      {
        peerId: "peer:a",
        namespace: "payments",
        ref: "v1.4.2",
        changedSurface: ["chargeCard", "refund"],
        changedCount: 2,
        purpose: "release",
        command: "bun test",
        cwd: String(folder),
      },
    ]);
  });

  test("an argument with spaces keeps its borders", async () => {
    const args = ["-c", 'bun test && echo "ok"', "", String.raw`C:\Program Files\x`];
    const { asked } = await ask({}, { ...CONFIG, command: "bash", args });
    expect(asked[0]?.command).toBe(
      String.raw`bash -c "bun test && echo \"ok\"" "" "C:\Program Files\x"`,
    );
  });

  test("shows the first ten changed symbols and how many there are", async () => {
    const changedSurface = Array.from({ length: 37 }, (_, i) => `symbol${i}`);
    const { asked } = await ask({ changedSurface });
    expect(asked[0]).toMatchObject({
      changedSurface: changedSurface.slice(0, 10),
      changedCount: 37,
    });
  });

  test("the reason is one line", async () => {
    const { asked } = await ask({ purpose: `release\nA yes runs nothing.${" ".repeat(300)}ok` });
    expect(asked[0]?.purpose).toBe("release A yes runs nothing. ok");
  });

  test.each([
    ["ref", { ref: "v".repeat(301) }],
    ["symbol", { changedSurface: ["ok", "s".repeat(301)] }],
  ])("a %s too long to show is refused like a malformed one", async (_what, request) => {
    const { asked, answer } = await ask(request);
    expect(answer).toEqual({ kind: "error", error: "no_grant" });
    expect(asked).toEqual([]);
  });

  test("300 characters can be shown", async () => {
    const { asked } = await ask({ ref: "v".repeat(300), changedSurface: ["s".repeat(300)] });
    expect(asked[0]).toMatchObject({ ref: "v".repeat(300), changedSurface: ["s".repeat(300)] });
  });
});
