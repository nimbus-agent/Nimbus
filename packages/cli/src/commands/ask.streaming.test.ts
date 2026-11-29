import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";

const { runAsk } = await import("./ask.ts");

const {
  stdoutChunks,
  install: installStreamCapture,
  restore: restoreStreams,
} = createStreamCapture();

afterAll(() => {
  restoreStreams();
});

/** A gateway that streams `chunks` as `agent.chunk` notifications during `agent.invoke`. */
function streamingFixture(chunks: string[]): void {
  let handler: ((params: unknown) => void) | undefined;
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (method: string) => {
        if (method === "connector.listStatus") return [{ serviceId: "github" }];
        if (method === "agent.invoke") {
          for (const text of chunks) handler?.({ text });
          return { reply: chunks.join("") };
        }
        return undefined;
      },
      connect: async () => {},
      disconnect: async () => {},
      onNotification: (m: string, h: (params: unknown) => void) => {
        if (m === "agent.chunk") handler = h;
      },
    },
  });
}

describe("runAsk streamed output ends on a newline", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    installStreamCapture();
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
  });

  it("adds a newline when the stream stops mid-line (the indexed-items footer)", async () => {
    streamingFixture(["Answer.\n\n", "_Note: this answer was given 3 indexed items._"]);
    await runAsk(["q"]);
    expect(stdoutChunks.join("")).toBe(
      "Answer.\n\n_Note: this answer was given 3 indexed items._\n",
    );
  });

  it("adds no extra newline when the stream already ended on one", async () => {
    streamingFixture(["Answer.\n"]);
    await runAsk(["q"]);
    expect(stdoutChunks.join("")).toBe("Answer.\n");
  });

  it("writes nothing extra when nothing was streamed", async () => {
    streamingFixture([]);
    await runAsk(["q"]);
    expect(stdoutChunks.join("")).toBe("");
  });
});
