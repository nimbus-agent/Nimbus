import { FAKE_SOCKET_PATH, setFixture } from "../../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../../test/helpers/mock-ipc-client.ts";

const queryMod = await import("../query.ts");
export const { runQuery, CORRELATION_WINDOW_MS_CLI_MIRROR, formatDurationMs } = queryMod;

/** Helper: set up fixture with a mock IPC client and return calls array. */
export function setupMock(
  responseQueue: ReadonlyArray<unknown>,
): ReturnType<typeof createMockIpcClient> {
  const mock = createMockIpcClient(responseQueue);
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: mock.client,
  });
  return mock;
}
