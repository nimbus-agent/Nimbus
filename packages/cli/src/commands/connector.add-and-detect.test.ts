import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { flush, runConnector, setupConnectorTests } from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector add", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("rejects bare 'add' without --mcp", async () => {
    await expect(runConnector(["add"])).rejects.toThrow(
      /Usage: nimbus connector add --mcp <mcp_id> \[--read/,
    );
  });

  it("dispatches add --mcp <id> <command>", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["add", "--mcp", "mcp_test", "npx", "-y", "@some/mcp-server"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.addMcp",
      params: {
        serviceId: "mcp_test",
        argv: ["npx", "-y", "@some/mcp-server"],
        readPaths: [],
        netHosts: [],
        modelAccess: false,
      },
    });
    expect(out.stdout).toContain("Registered user MCP connector: mcp_test");
  });
});

describe("runConnector add --mcp — the Gateway's HITL gate (F16)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("answers the consent.request that connector.addMcp blocks on", async () => {
    // `connector.addMcp` is in the HITL frozen set and `ipc/connector-rpc.ts` runs it through
    // `toolExecutor.gate()` before registering anything — the owner is asked to authorize
    // spawning an arbitrary local process. `runConnectorAddMcp` passes no `onConnect`, so before
    // `withGatewayIpc` registered a consent handler by default this call could only time out.
    const calls: Array<{ method: string; params: unknown }> = [];
    let consentHandler: ((params: unknown) => void | Promise<void>) | undefined;
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: true,
      ipcClient: {
        connect: (): void => {},
        disconnect: (): void => {},
        onNotification: (event: string, handler: (params: unknown) => void | Promise<void>) => {
          if (event === "consent.request") consentHandler = handler;
        },
        call: async (method: string, params: unknown): Promise<unknown> => {
          calls.push({ method, params });
          if (method === "consent.respond") return { ok: true };
          if (consentHandler === undefined) {
            throw new Error(
              "gateway is blocked on consent.request: the CLI registered no consent.request handler",
            );
          }
          await consentHandler({ requestId: "req-addmcp", prompt: "Approve connector.addMcp?" });
          return { ok: true };
        },
      },
    });

    await runConnector(["add", "--mcp", "mcp_brave", "npx", "-y", "@some/mcp-server"]);
    await flush();

    expect(calls.map((c) => c.method)).toEqual(["connector.addMcp", "consent.respond"]);
    expect(calls[0]?.params).toEqual({
      serviceId: "mcp_brave",
      argv: ["npx", "-y", "@some/mcp-server"],
      readPaths: [],
      netHosts: [],
      modelAccess: false,
    });
    expect(out.stdout).toContain("Registered user MCP connector: mcp_brave");
  });
});

describe("runConnector detect — the production local-auth wiring", () => {
  // `connector detect` builds `connector-detect.ts`'s PRODUCTION deps, so these pin the wire it
  // speaks: which RPC method each step calls and with exactly which params. `toStrictEqual`, not
  // `toEqual`: the latter treats `{ sources: undefined }` as equal to `{}`, so it cannot see a
  // stray undefined-valued key — the exact difference the no-`--source` case below exists to pin.
  const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

  function setTty(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
  }

  beforeEach(() => {
    out.reset();
    setTty(false);
  });
  afterEach(() => {
    clearFixture();
    for (const [stream, desc] of [
      [process.stdin, origStdinTty],
      [process.stdout, origStdoutTty],
    ] as const) {
      if (desc === undefined) delete (stream as unknown as { isTTY?: boolean }).isTTY;
      else Object.defineProperty(stream, "isTTY", desc);
    }
  });

  const GH_FINDING = {
    source: "gh",
    status: "available",
    alreadyConfigured: false,
    host: "github.com",
    accounts: ["octocat"],
    activeAccount: "octocat",
  };

  it("--json --source gh asks connector.detectLocalAuth for exactly that source and prints the findings", async () => {
    const ipc = createMockIpcClient([[GH_FINDING]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["detect", "--json", "--source", "gh"]);
    expect(ipc.calls).toStrictEqual([
      { method: "connector.detectLocalAuth", params: { sources: ["gh"] } },
    ]);
    expect(JSON.parse(out.stdout)).toEqual([GH_FINDING]);
  });

  it("with no --source, connector.detectLocalAuth gets EMPTY params — not sources: undefined", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["detect", "--json"]);
    expect(ipc.calls).toStrictEqual([{ method: "connector.detectLocalAuth", params: {} }]);
    expect(JSON.parse(out.stdout)).toEqual([]);
  });

  it("on a terminal, an adoptable gcloud login is adopted over connector.adoptLocalAuth", async () => {
    // gcloud with a known default project needs no answer typed, so the adopt step runs without a
    // line ever being read from the real stdin.
    setTty(true);
    const ipc = createMockIpcClient([
      [
        {
          source: "gcloud",
          status: "available",
          alreadyConfigured: false,
          account: "me@example.com",
          project: "acme-prod",
        },
      ],
      { ok: true, source: "gcloud", service: "gcp", verified: "verified", scopes: [] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["detect"]);
    expect(ipc.calls).toStrictEqual([
      { method: "connector.detectLocalAuth", params: {} },
      {
        method: "connector.adoptLocalAuth",
        params: { source: "gcloud", project: "acme-prod", replace: false },
      },
    ]);
    expect(out.stdout).toContain("  ✓ gcp connected (verified).");
  });

  it("the adopt connection answers the gateway's consent prompt by ASKING the owner, never by auto-approving", async () => {
    // `connector.adoptLocalAuth` is HITL-gated: the gateway raises `consent.request` while the call
    // is in flight, and whatever answers it IS the approval. The owner declines here, so a
    // connection registered with an auto-approving handler would send `approved: true` — adopting a
    // credential the owner just refused — and the recorded `consent.respond` below would differ.
    setTty(true);
    const savedScriptSource = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"]; // which would route `prompt` to a file
    const handlers = new Map<string, (params: unknown) => void>();
    const ipc = createMockIpcClient(
      [
        [
          {
            source: "gcloud",
            status: "available",
            alreadyConfigured: false,
            account: "me@example.com",
            project: "acme-prod",
          },
        ],
        { status: "rejected" },
        { ok: true },
      ],
      handlers,
    );
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: false,
      ipcClient: {
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
        call: async (method: string, params: unknown): Promise<unknown> => {
          const reply = await ipc.client.call(method, params);
          if (method === "connector.adoptLocalAuth") {
            ipc.emit("consent.request", { requestId: "consent-1", prompt: "Adopt gcloud?" });
            await flush(); // the gateway answers the adopt only once the prompt is answered
          }
          return reply;
        },
      },
    });
    try {
      await runConnector(["detect"]);
    } finally {
      if (savedScriptSource === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = savedScriptSource;
    }
    expect(ipc.calls).toStrictEqual([
      { method: "connector.detectLocalAuth", params: {} },
      {
        method: "connector.adoptLocalAuth",
        params: { source: "gcloud", project: "acme-prod", replace: false },
      },
      {
        method: "consent.respond",
        params: { requestId: "consent-1", approved: false, answerSource: "human" },
      },
    ]);
    expect(out.stdout).toContain("  Skipped — not approved.");
  });
});
