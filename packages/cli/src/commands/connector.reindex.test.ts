import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { BATCH_RPC_TIMEOUT_MS, INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { flush, runConnector, setupConnectorTests } from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector reindex", () => {
  // The prompt handler declines with no interactive terminal (OR-P2-NOTTY backstop); these tests
  // stand in for a person at one.
  let restoreOwnerTty: () => void = () => {};
  beforeEach(() => {
    restoreOwnerTty = forceOwnerTty();
  });
  afterEach(() => {
    restoreOwnerTty();
  });
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls connector.reindex with default depth metadata_only", async () => {
    const ipc = createMockIpcClient([{ itemsAffected: 7, mode: "metadata_only" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["reindex", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.reindex",
      params: { service: "github", depth: "metadata_only" },
    });
    expect(out.stdout).toContain("7 items affected");
  });

  it.each([
    [true, "Later syncs of github store text at depth summary."],
    [false, "github is not a configured connector, so no depth was saved for later syncs."],
    [undefined, "[ok] github reindex shallow — 2 items affected"],
  ])("says what later syncs do (depthSaved %p)", async (depthSaved, last) => {
    const ipc = createMockIpcClient([{ itemsAffected: 2, mode: "shallow", depthSaved }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["reindex", "github", "--depth", "summary"]);
    expect(out.stdout.trimEnd().split("\n").at(-1)).toBe(last);
  });

  it("passes --depth full", async () => {
    const ipc = createMockIpcClient([{ itemsAffected: 0, mode: "full" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["reindex", "github", "--depth", "full"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.reindex",
      params: { service: "github", depth: "full" },
    });
  });

  it("reindex throws when service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["reindex"])).rejects.toThrow(
      "Usage: nimbus connector reindex <name>",
    );
  });

  // `--depth full` is HITL-gated in `ipc/reindex-rpc.ts`, so the Gateway raises
  // `consent.request` and blocks on `consent.respond`. The two tests above cannot
  // catch a missing handler: their mock resolves `call` immediately and never raises
  // the notification, so they passed while the command failed 100% of the time in
  // production. These pin the handler itself.
  it("registers a consent.request handler, so a HITL-gated reindex can be approved", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    const ipc = createMockIpcClient([{ itemsAffected: 0, mode: "full" }], handlers);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });
    await runConnector(["reindex", "github", "--depth", "full"]);
    expect(handlers.has("consent.request")).toBe(true);
  });

  it("answers consent WHILE the gated reindex is still in flight", async () => {
    // Ordering is the property under test, not just registration. The Gateway raises
    // `consent.request` from INSIDE the pending `connector.reindex` call and blocks on
    // `consent.respond`, so a handler registered after the call was issued would never
    // be reached. Emitting the notification after the command had already returned —
    // as an earlier version of this test did — cannot tell those apart.
    const handlers = new Map<string, (params: unknown) => void>();
    let releaseReindex = (): void => {};
    const reindexPending = new Promise<{ itemsAffected: number; mode: string }>((resolve) => {
      releaseReindex = () => {
        resolve({ itemsAffected: 3, mode: "full" });
      };
    });
    const ipc = createMockIpcClient([reindexPending, { ok: true }], handlers);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: true,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });

    const done = runConnector(["reindex", "github", "--depth", "full"]);
    // Drain to the in-flight `connector.reindex`. A macrotask tick, not a microtask:
    // `withIpc` awaits `readGatewayState` and `connect()` before issuing the call, so a
    // single `Promise.resolve()` lands before the call has been made at all.
    await flush();
    expect(ipc.calls.map((c) => c.method)).toEqual(["connector.reindex"]);

    const onConsent = handlers.get("consent.request");
    expect(onConsent).toBeDefined();
    onConsent?.({ requestId: "req-1", prompt: "Reindex github at full depth?" });
    // The handler awaits the clack confirm before responding.
    await flush();

    // The approval reached the Gateway BEFORE the gated call resolved — the ordering
    // the Gateway's gate actually requires.
    const respond = ipc.calls.find((c) => c.method === "consent.respond");
    expect(respond?.params).toEqual({
      requestId: "req-1",
      approved: true,
      answerSource: "human",
    });

    releaseReindex();
    await done;
    expect(out.stdout).toContain("3 items affected");
  });

  it("relays a DENIED consent decision rather than approving by default", async () => {
    // `clackAnswer: false` is the user answering "n". The CLI must forward that, not
    // silently approve — the auto-approve handler is a different, opt-in code path.
    const handlers = new Map<string, (params: unknown) => void>();
    const ipc = createMockIpcClient([{ itemsAffected: 0, mode: "full" }, { ok: true }], handlers);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: false,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });
    await runConnector(["reindex", "github", "--depth", "full"]);
    handlers.get("consent.request")?.({ requestId: "req-2", prompt: "Reindex?" });
    await Promise.resolve();
    await Promise.resolve();
    expect(ipc.calls.find((c) => c.method === "consent.respond")?.params).toEqual({
      requestId: "req-2",
      approved: false,
      answerSource: "human",
    });
  });

  it("opts into the batch budget rather than the transport's 30s default", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createMockIpcClient([{ itemsAffected: 0, mode: "full" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["reindex", "github", "--depth", "full"]);
    expect(constructions[0]?.opts).toEqual({ requestTimeoutMs: BATCH_RPC_TIMEOUT_MS });
  });
});

describe("runConnector sync — request budget", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("opts into the batch budget, since the Gateway awaits the whole sync run", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["sync", "github"]);
    expect(constructions[0]?.opts).toEqual({ requestTimeoutMs: BATCH_RPC_TIMEOUT_MS });
  });

  it("leaves fast connector RPCs on the tight default", async () => {
    // `requestTimeoutMs` is per-client, so the budget must be opted into per command.
    // If a future refactor moves it onto the shared `withIpc` helper, this fails.
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["history", "github"]);
    expect(constructions[0]?.opts).toBeUndefined();
  });
});

describe("runConnector flag-value validation edges", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when a value-taking flag is given no value", async () => {
    await expect(runConnector(["auth", "github", "--token"])).rejects.toThrow(
      /Missing value for --token/,
    );
  });

  it("throws when --token is whitespace-only", async () => {
    await expect(runConnector(["auth", "github", "--token", "   "])).rejects.toThrow(
      /Invalid --token \(empty\)/,
    );
  });
});

describe("runConnector writes", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("enable dispatches over IPC with the interactive budget and the consent handler", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createMockIpcClient([{ service: "github", maxWave: 3, writes: 5 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
      clientConstructions: constructions,
    });
    await runConnector(["writes", "enable", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.writesEnable",
      params: { service: "github" },
    });
    expect(constructions[0]?.opts?.requestTimeoutMs).toBe(INTERACTIVE_RPC_TIMEOUT_MS);
    expect(out.stdout).toContain("Model writes enabled for github up to wave 3 (5 writes)");
  });

  it("help lists the three writes subcommands", async () => {
    await runConnector(["help"]);
    expect(out.stdout).toContain("nimbus connector writes enable <service> [--wave 2|3|4]");
    expect(out.stdout).toContain("nimbus connector writes disable <service>");
    expect(out.stdout).toContain("nimbus connector writes status [--json]");
    expect(out.stdout).toContain("nimbus connector writes enable <service> --door agent");
    expect(out.stdout).toContain("nimbus connector writes disable <service> [--door agent]");
  });
});
