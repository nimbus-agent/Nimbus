import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../../test/helpers/stream-capture.ts";

// Imported AFTER cli-mocks: the gateway state and the IPC client are the in-process fakes.
const { readGatewayState } = await import("../../lib/gateway-process.ts");
const { getCliBasePaths } = await import("../../paths.ts");
const { COLLEAGUE_RPC_TIMEOUT_MS, INTERACTIVE_RPC_TIMEOUT_MS } = await import(
  "../../lib/rpc-timeouts.ts"
);
const { runTeam } = await import("../team.ts");
const { askPerson } = await import("./ask-person.ts");

const streams = createStreamCapture({ captureExit: true });

beforeEach(async () => {
  // `runTeam` binds the real gateway seams: prove that they are the fakes before anything runs.
  setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
  const seen: unknown = await readGatewayState(getCliBasePaths());
  expect(seen).toEqual({ socketPath: FAKE_SOCKET_PATH });
  clearFixture();
  streams.stdoutChunks.length = 0;
  streams.stderrChunks.length = 0;
  streams.install();
});

afterEach(() => {
  streams.restore();
  clearFixture();
});

describe("how long a team command waits for its gateway", () => {
  async function limitOf(argv: string[]): Promise<number | undefined> {
    const constructions: RecordedClientConstruction[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        connect: async (): Promise<void> => {},
        disconnect: async (): Promise<void> => {},
        call: async (): Promise<unknown> => ({ kind: "ok" }),
      },
    });
    await runTeam(argv);
    expect(constructions).toHaveLength(1);
    return constructions[0]?.opts?.requestTimeoutMs;
  }

  test.each([
    ["query", ["query", "incidents", "peer:b", "open incidents"]],
    ["invoke", ["invoke", "peer:b", "prod-aws", "aws.ec2.instance.stop", "--purpose", "idle"]],
  ])("%s: long enough for a person at the colleague's computer", async (_name, argv) => {
    expect(await limitOf(argv)).toBe(COLLEAGUE_RPC_TIMEOUT_MS);
  });

  test("vault put: long enough for your own approval", async () => {
    expect(await limitOf(["vault", "put", "eng", "jira", "--secret", "jira.api_token=x"])).toBe(
      INTERACTIVE_RPC_TIMEOUT_MS,
    );
  });

  test("a command that no person has to answer keeps the usual limit", async () => {
    expect(await limitOf(["who-knows", "peer:b", "auth.ts"])).toBeUndefined();
    expect(await limitOf(["delegations"])).toBeUndefined();
  });
});

test("vault put can show the approval that the gateway asks for before it stores a secret", async () => {
  const listening: string[] = [];
  const calls: string[] = [];
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      onNotification: (method: string): void => {
        listening.push(method);
      },
      call: async (method: string): Promise<unknown> => {
        calls.push(`${method} after ${listening.join()}`);
        return { ok: true };
      },
    },
  });
  await runTeam(["vault", "put", "eng", "jira", "--secret", "jira.api_token=x"]);
  expect(calls).toEqual(["teamvault.put after consent.request"]);
});

describe("askPerson", () => {
  test("a quick answer prints nothing extra", async () => {
    expect(await askPerson(async () => "answer", 5)).toBe("answer");
    await Bun.sleep(15);
    expect(streams.stderrChunks).toEqual([]);
  });

  test("a slow answer says once, on the error output, what it is waiting for", async () => {
    const answer = await askPerson(async () => {
      await Bun.sleep(40);
      return "late answer";
    }, 5);
    expect(answer).toBe("late answer");
    expect(streams.stdoutChunks).toEqual([]);
    expect(streams.stderrChunks).toHaveLength(1);
    expect(streams.stderrChunks[0]).toContain("somebody there may have to approve it");
  });

  test("a failed request keeps its error and prints nothing afterwards", async () => {
    await expect(askPerson(() => Promise.reject(new Error("no_grant")), 5)).rejects.toThrow(
      "no_grant",
    );
    await Bun.sleep(15);
    expect(streams.stderrChunks).toEqual([]);
  });
});
