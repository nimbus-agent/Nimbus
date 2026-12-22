import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runAllowRemoteCmd, runGrantsCmd } from "./media-grants-cmd.ts";

const out = captureOutput();
afterAll(() => out.restore());

describe("runAllowRemoteCmd", () => {
  afterEach(() => clearFixture());

  test("REFUSES to preview or grant when any explicit item id could not be resolved", async () => {
    const ipc = createMockIpcClient([
      // index.queryItems: only "i1" is found; "missing-id" is not in the scan.
      {
        items: [
          {
            indexPrimaryKey: "i1",
            name: "chart.png",
            service: "google_photos",
            sizeBytes: 100,
            modifiedAt: 42,
          },
        ],
        meta: { limit: 1000, total: 1 },
      },
      // media.grants.list, fetched in parallel with the scan above.
      { grants: [] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    await expect(runAllowRemoteCmd(["i1", "missing-id", "--vendor", "openai"])).rejects.toThrow(
      /missing-id/,
    );

    // The refusal must happen before any write: media.allowRemote is never called.
    expect(ipc.calls.some((c) => c.method === "media.allowRemote")).toBe(false);
  });

  test("pluralizes the refusal message when MULTIPLE explicit item ids could not be resolved", async () => {
    const ipc = createMockIpcClient([
      { items: [], meta: { limit: 1000, total: 0 } },
      { grants: [] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    await expect(
      runAllowRemoteCmd(["missing-1", "missing-2", "--vendor", "openai"]),
    ).rejects.toThrow(/2 item ids \(missing-1, missing-2\)/);
  });

  test("REFUSES --vendor entirely missing", async () => {
    // Fails inside extractVendorFlag, before withGatewayIpc ever runs — no fixture needed.
    await expect(runAllowRemoteCmd(["item_1"])).rejects.toThrow(/--vendor.*required/);
  });

  test("REFUSES a --vendor flag with no value", async () => {
    await expect(runAllowRemoteCmd(["item_1", "--vendor"])).rejects.toThrow(
      /--vendor requires a value/,
    );
  });

  test("REFUSES to grant without confirmation in non-TTY mode, once candidates DO resolve", async () => {
    const ipc = createMockIpcClient([
      {
        items: [
          {
            indexPrimaryKey: "i1",
            name: "chart.png",
            service: "google_photos",
            sizeBytes: 100,
            modifiedAt: 42,
          },
        ],
        meta: { limit: 1000, total: 1 },
      },
      { grants: [] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    await expect(runAllowRemoteCmd(["i1", "--vendor", "openai"])).rejects.toThrow(
      /refusing to grant without confirmation in non-TTY mode/,
    );
    expect(ipc.calls.some((c) => c.method === "media.allowRemote")).toBe(false);
  });

  test("selector form with zero matching candidates reports nothing to grant, without prompting", async () => {
    const ipc = createMockIpcClient([
      { items: [], meta: { limit: 5, total: 0 } }, // index.queryItems
      { grants: [] }, // media.grants.list
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();

    await runAllowRemoteCmd(["--service", "google_photos", "--limit", "5", "--vendor", "openai"]);

    expect(out.stdout).toContain("No matching artifacts found");
    expect(ipc.calls.map((c) => c.method)).toEqual(["index.queryItems", "media.grants.list"]);
  });

  test("TTY 'y' answer grants a single item, using singular phrasing, and calls media.allowRemote", async () => {
    const ipc = createMockIpcClient([
      {
        items: [
          {
            indexPrimaryKey: "i1",
            name: "chart.png",
            service: "google_photos",
            sizeBytes: 100,
            modifiedAt: 42,
          },
        ],
        meta: { limit: 1000, total: 1 },
      },
      { grants: [] },
      { granted: 1, alreadyGranted: 0 },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    const origIsTTY = process.stdin.isTTY;
    const origRead = process.stdin.read.bind(process.stdin);
    process.stdin.isTTY = true;
    process.stdin.read = (): Buffer => Buffer.from("y\n");
    out.reset();
    try {
      await runAllowRemoteCmd(["i1", "--vendor", "openai"]);
    } finally {
      process.stdin.isTTY = origIsTTY;
      process.stdin.read = origRead;
    }

    expect(out.stdout).toContain("Granted 1 new, 0 already granted.");
    const write = ipc.calls.find((c) => c.method === "media.allowRemote");
    expect(write?.params).toEqual({ itemIds: ["i1"], vendor: "openai" });
  });

  test("TTY 'n' answer aborts a multi-item grant without calling media.allowRemote, and distinguishes already-granted-by-a-DIFFERENT-vendor from a real match", async () => {
    const ipc = createMockIpcClient([
      {
        items: [
          { indexPrimaryKey: "i1", name: "chart.png", service: "google_photos", modifiedAt: 1 },
          { indexPrimaryKey: "i2", name: "diagram.png", service: "google_photos", modifiedAt: 2 },
        ],
        meta: { limit: 1000, total: 2 },
      },
      // i1 already granted to "openai" (the vendor we're granting now); i2 granted only to a
      // DIFFERENT vendor, which must NOT count as already-granted for this run.
      {
        grants: [
          { itemId: "i1", title: "chart.png", modelVendor: "openai", grantedAt: 1 },
          { itemId: "i2", title: "diagram.png", modelVendor: "anthropic", grantedAt: 2 },
        ],
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    const origIsTTY = process.stdin.isTTY;
    const origRead = process.stdin.read.bind(process.stdin);
    process.stdin.isTTY = true;
    process.stdin.read = (): Buffer => Buffer.from("n\n");
    out.reset();
    try {
      await runAllowRemoteCmd(["i1", "i2", "--vendor", "openai"]);
    } finally {
      process.stdin.isTTY = origIsTTY;
      process.stdin.read = origRead;
    }

    expect(out.stdout).toContain("1 new, 1 already granted");
    expect(out.stdout).toContain("Aborted.");
    expect(ipc.calls.some((c) => c.method === "media.allowRemote")).toBe(false);
  });

  test("REFUSES a malformed media.allowRemote response", async () => {
    const ipc = createMockIpcClient([
      {
        items: [{ indexPrimaryKey: "i1", name: "chart.png", service: "google_photos" }],
        meta: { limit: 1000, total: 1 },
      },
      { grants: [] },
      { alreadyGranted: 0 }, // missing `granted`
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    const origIsTTY = process.stdin.isTTY;
    const origRead = process.stdin.read.bind(process.stdin);
    process.stdin.isTTY = true;
    process.stdin.read = (): Buffer => Buffer.from("y\n");
    try {
      await expect(runAllowRemoteCmd(["i1", "--vendor", "openai"])).rejects.toThrow(
        /malformed media\.allowRemote response/,
      );
    } finally {
      process.stdin.isTTY = origIsTTY;
      process.stdin.read = origRead;
    }
  });

  test("REFUSES a media.allowRemote response missing only `alreadyGranted`", async () => {
    const ipc = createMockIpcClient([
      {
        items: [{ indexPrimaryKey: "i1", name: "chart.png", service: "google_photos" }],
        meta: { limit: 1000, total: 1 },
      },
      { grants: [] },
      { granted: 1 }, // missing `alreadyGranted`
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    const origIsTTY = process.stdin.isTTY;
    const origRead = process.stdin.read.bind(process.stdin);
    process.stdin.isTTY = true;
    process.stdin.read = (): Buffer => Buffer.from("y\n");
    try {
      await expect(runAllowRemoteCmd(["i1", "--vendor", "openai"])).rejects.toThrow(
        /malformed media\.allowRemote response/,
      );
    } finally {
      process.stdin.isTTY = origIsTTY;
      process.stdin.read = origRead;
    }
  });

  test("readAnswer() waits for a 'data' event when read() first returns null (TTY, no buffered input yet)", async () => {
    const ipc = createMockIpcClient([
      {
        items: [{ indexPrimaryKey: "i1", name: "chart.png", service: "google_photos" }],
        meta: { limit: 1000, total: 1 },
      },
      { grants: [] },
      { granted: 1, alreadyGranted: 0 },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    const origIsTTY = process.stdin.isTTY;
    const origRead = process.stdin.read.bind(process.stdin);
    process.stdin.isTTY = true;
    process.stdin.read = (): null => null;
    const emitTimer = setTimeout(() => {
      process.stdin.emit("data", Buffer.from("yes\n"));
    }, 20);
    out.reset();
    try {
      await runAllowRemoteCmd(["i1", "--vendor", "openai"]);
    } finally {
      clearTimeout(emitTimer);
      process.stdin.isTTY = origIsTTY;
      process.stdin.read = origRead;
    }
    expect(out.stdout).toContain("Granted 1 new, 0 already granted.");
  });
});

describe("runGrantsCmd", () => {
  afterEach(() => clearFixture());

  test("REFUSES an unknown subcommand", async () => {
    await expect(runGrantsCmd(["bogus"])).rejects.toThrow(/unknown subcommand "bogus"/);
  });

  test("REFUSES with no subcommand at all", async () => {
    await expect(runGrantsCmd([])).rejects.toThrow(/unknown subcommand ""/);
  });

  test("'list' prints every grant, substituting a placeholder for a null title", async () => {
    const ipc = createMockIpcClient([
      {
        grants: [
          { itemId: "i1", title: "chart.png", modelVendor: "openai", grantedAt: 1 },
          { itemId: "i2", title: null, modelVendor: "anthropic", grantedAt: 2 },
        ],
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();

    await runGrantsCmd(["list"]);

    expect(out.stdout).toContain("chart.png");
    expect(out.stdout).toContain("(item no longer indexed)");
  });

  test("'list' drops a malformed grant entry and tolerates a missing `grants` array", async () => {
    const ipc = createMockIpcClient([
      {
        grants: [
          { itemId: "i1", title: "ok.png" /* missing modelVendor/grantedAt */ },
          { title: "no-item-id.png", modelVendor: "openai", grantedAt: 3 } /* missing itemId */,
          { itemId: "i2", title: "good.png", modelVendor: "openai", grantedAt: 2 },
        ],
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();
    await runGrantsCmd(["list"]);
    expect(out.stdout).toContain("good.png");
    expect(out.stdout).not.toContain("ok.png");

    const ipc2 = createMockIpcClient([{}]); // no `grants` field at all
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc2.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();
    await runGrantsCmd(["list"]);
    expect(out.stdout).toMatch(/no active grants/i);
  });

  test("'revoke' with --vendor narrows the request and reports the count with correct pluralization", async () => {
    const ipc = createMockIpcClient([{ revoked: 1 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();

    await runGrantsCmd(["revoke", "i1", "--vendor", "openai"]);

    expect(ipc.calls[0]).toEqual({
      method: "media.grants.revoke",
      params: { itemId: "i1", modelVendor: "openai" },
    });
    expect(out.stdout).toContain("Revoked 1 grant.");
  });

  test("'revoke' with no --vendor omits modelVendor from the request", async () => {
    const ipc = createMockIpcClient([{ revoked: 2 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    out.reset();

    await runGrantsCmd(["revoke", "i1"]);

    expect(ipc.calls[0]?.params).toEqual({ itemId: "i1" });
    expect(out.stdout).toContain("Revoked 2 grants.");
  });

  test("REFUSES a malformed media.grants.revoke response", async () => {
    const ipc = createMockIpcClient([{}]); // missing `revoked`
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });

    await expect(runGrantsCmd(["revoke", "i1"])).rejects.toThrow(
      /malformed media\.grants\.revoke response/,
    );
  });
});
