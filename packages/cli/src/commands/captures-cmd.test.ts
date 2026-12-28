import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { CliExit } from "../lib/cli-exit.ts";
import { CAPTURES_USAGE, runCapturesCmd } from "./captures.ts";

// runCapturesCmd is the argv → IPC wrapper; runCapturesWith's behaviour is covered in
// captures.test.ts. These pin the wrapper's own contract: usage → exit 2, a gateway refusal
// → exit 1, success → no throw, with output on the real process streams.

function streams(): { out: () => string; err: () => string; restore: () => void } {
  let out = "";
  let err = "";
  const o = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    out += String(s);
    return true;
  });
  const e = spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
    err += String(s);
    return true;
  });
  return {
    out: () => out,
    err: () => err,
    restore: () => {
      o.mockRestore();
      e.mockRestore();
    },
  };
}

function useIpc(responses: ReadonlyArray<unknown>): ReturnType<typeof createMockIpcClient> {
  const ipc = createMockIpcClient(responses);
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
  });
  return ipc;
}

afterEach(() => clearFixture());

describe("runCapturesCmd", () => {
  test("bad argv prints usage and exits 2 without calling the gateway", async () => {
    const s = streams();
    try {
      const err = await runCapturesCmd(["show"]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliExit);
      expect((err as CliExit).code).toBe(2);
      expect(s.err()).toBe(`${CAPTURES_USAGE}\n`);
    } finally {
      s.restore();
    }
  });

  test("a successful revoke writes to stdout and does not throw", async () => {
    const ipc = useIpc([{ ok: true }]);
    const s = streams();
    try {
      await runCapturesCmd(["revoke", "cap_1"]);
      expect(ipc.calls).toEqual([{ method: "captures.revoke", params: { id: "cap_1" } }]);
      expect(s.out()).toContain("Revoked cap_1");
    } finally {
      s.restore();
    }
  });

  test("a gateway refusal writes to stderr and exits 1", async () => {
    useIpc([new Error("ERR_CAPTURE_NOT_FOUND")]);
    const s = streams();
    try {
      const err = await runCapturesCmd(["revoke", "cap_missing"]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliExit);
      expect((err as CliExit).code).toBe(1);
      expect(s.err()).toContain("ERR_CAPTURE_NOT_FOUND");
    } finally {
      s.restore();
    }
  });

  test("accept succeeds through the IPC fixture; bare accept exits 2", async () => {
    const ipc = useIpc([
      { kind: "decision", payload: {} },
      { id: "cap_1", state: "accepted", nativeRef: "capture:x" },
    ]);
    const s = streams();
    try {
      await runCapturesCmd(["accept", "cap_1"]);
      expect(ipc.calls).toEqual([
        { method: "captures.get", params: { id: "cap_1" } },
        { method: "captures.accept", params: { id: "cap_1" } },
      ]);
      expect(s.out()).toContain("Accepted cap_1");
      const err = await runCapturesCmd(["accept"]).catch((e: unknown) => e);
      expect((err as CliExit).code).toBe(2);
      expect(s.err()).toContain(CAPTURES_USAGE);
    } finally {
      s.restore();
    }
  });
});

describe("runCapturesCmd accept: who answers the approval", () => {
  test("a person at the prompt, even with a consent script set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-captures-consent-"));
    const script = join(dir, "consent.jsonl");
    writeFileSync(script, '{"approved":true}\n');
    const saved = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = script;
    const restoreTty = forceOwnerTty(true);
    const s = streams();
    const answered: unknown[] = [];
    let onConsent: ((p: unknown) => unknown) | undefined;
    try {
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        clackAnswer: false,
        ipcClient: {
          connect: () => {},
          disconnect: () => {},
          onNotification: (method: string, handler: (p: unknown) => unknown) => {
            if (method === "consent.request") onConsent = handler;
          },
          call: async (method: string, params: unknown) => {
            if (method === "captures.get") return { kind: "decision", payload: {} };
            if (method === "consent.respond") {
              answered.push(params);
              return {};
            }
            await onConsent?.({ requestId: "q1", prompt: "Allow?" });
            return { id: "cap_1", state: "accepted", nativeRef: "capture:x" };
          },
        },
      });
      await runCapturesCmd(["accept", "cap_1"]);
      expect(answered).toEqual([{ requestId: "q1", approved: false, answerSource: "human" }]);
    } finally {
      s.restore();
      restoreTty();
      if (saved === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
