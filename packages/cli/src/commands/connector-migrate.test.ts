import { describe, expect, test } from "bun:test";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import {
  formatMigrationRows,
  type MigrateIo,
  type MigrationRowCli,
  runConnectorMigrate,
} from "./connector-migrate.ts";

const ROW: MigrationRowCli = {
  id: "m-1",
  legacyServiceId: "fixturewise",
  extensionId: "com.example.fixturewise",
  version: "1.0.0",
  state: "awaiting_approval",
  error: null,
  updatedAt: 1,
};

function harness(
  responses: ReadonlyArray<unknown>,
  tty: { stdin: boolean; stdout: boolean } = { stdin: true, stdout: true },
  answer: boolean | undefined = undefined,
) {
  const mock = createMockIpcClient(responses);
  const lines: string[] = [];
  const opened: Array<number | undefined> = [];
  let disconnected = 0;
  const client = {
    ...(mock.client as unknown as Record<string, unknown>),
    disconnect: async () => {
      disconnected += 1;
    },
  } as unknown as IPCClient;
  const io: MigrateIo = {
    stdinIsTty: tty.stdin,
    stdoutIsTty: tty.stdout,
    open: async (t) => {
      opened.push(t);
      return client;
    },
    ...(answer === undefined ? {} : { confirm: async () => answer }),
    log: (l) => lines.push(l),
  };
  return { io, lines, calls: mock.calls, emit: mock.emit, opened, disconnects: () => disconnected };
}

describe("nimbus connector migrate", () => {
  test("list prints each row with its next step", async () => {
    const h = harness([{ migrations: [ROW] }]);
    await runConnectorMigrate(["list"], h.io);
    expect(h.calls).toEqual([{ method: "migration.list", params: {} }]);
    expect(h.lines.join("\n")).toContain("m-1  fixturewise -> com.example.fixturewise 1.0.0");
    expect(h.lines.join("\n")).toContain("nimbus connector migrate accept m-1");
    expect(h.disconnects()).toBe(1);
  });

  test("list --json prints the rows verbatim", async () => {
    const h = harness([{ migrations: [ROW] }]);
    await runConnectorMigrate(["list", "--json"], h.io);
    expect(JSON.parse(h.lines.join("\n"))).toEqual([ROW]);
  });

  test("accept with a piped stdin refuses at the CLI, before any connection", async () => {
    const h = harness([], { stdin: false, stdout: true });
    await expect(runConnectorMigrate(["accept", "m-1"], h.io)).rejects.toThrow(
      /non-TTY mode: the approval must be answered at a terminal/,
    );
    expect(h.opened).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  test("accept with stdout redirected refuses too", async () => {
    const h = harness([], { stdin: true, stdout: false });
    await expect(runConnectorMigrate(["accept", "m-1"], h.io)).rejects.toThrow(/non-TTY/);
    expect(h.opened).toEqual([]);
  });

  test("accept has no --yes", async () => {
    const h = harness([]);
    await expect(runConnectorMigrate(["accept", "m-1", "--yes"], h.io)).rejects.toThrow(/no --yes/);
    expect(h.opened).toEqual([]);
  });

  test("accept requires an id", async () => {
    const h = harness([]);
    await expect(runConnectorMigrate(["accept"], h.io)).rejects.toThrow(/migrate accept <id>/);
  });

  test("accept answers the gateway's prompt at the terminal and reports the move", async () => {
    const h = harness(
      [{ ...ROW, state: "approved" }, [], undefined],
      { stdin: true, stdout: true },
      true,
    );
    await runConnectorMigrate(["accept", "m-1"], h.io);
    expect(h.calls[0]).toEqual({ method: "migration.accept", params: { id: "m-1" } });
    expect(h.lines.join("\n")).toContain("fixturewise now runs as the extension");
    // The consent prompt handler is registered on the connection: a request is answered.
    h.emit("consent.request", { requestId: "r1", prompt: "extension.migrate …" });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.calls[2]).toEqual({
      method: "consent.respond",
      params: { requestId: "r1", approved: true, answerSource: "human" },
    });
  });

  test("ignores NIMBUS_SCRIPT_CONSENT_SOURCE: the prompt handler answers, never the script", async () => {
    const prior = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = "approve-all";
    try {
      const h = harness([{ ...ROW, state: "approved" }, [], undefined], undefined, false);
      await runConnectorMigrate(["accept", "m-1"], h.io);
      h.emit("consent.request", { requestId: "r2", prompt: "p" });
      await new Promise((r) => setTimeout(r, 0));
      expect(h.calls[2]).toEqual({
        method: "consent.respond",
        params: { requestId: "r2", approved: false, answerSource: "human" },
      });
    } finally {
      if (prior === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = prior;
    }
  });

  test("a 'no' says the migration is still awaiting approval and names decline", async () => {
    const h = harness([
      new Error("ERR_EXTENSION_MIGRATION_NOT_APPROVED: moving fixturewise was not approved"),
    ]);
    const err = await runConnectorMigrate(["accept", "m-1"], h.io).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("still awaiting approval");
    expect(msg).toContain("nimbus connector migrate decline m-1");
    expect(h.disconnects()).toBe(1);
  });

  test("accept says sync carried over only when the legacy service is not paused", async () => {
    const h = harness(
      [
        { ...ROW, state: "approved" },
        [{ serviceId: "fixturewise", status: "ok", healthState: "healthy", lastError: null }],
      ],
      { stdin: true, stdout: true },
      true,
    );
    await runConnectorMigrate(["accept", "m-1"], h.io);
    expect(h.calls[1]).toEqual({ method: "connector.listStatus", params: {} });
    const out = h.lines.join("\n");
    expect(out).toContain("its items, sync position and credential carried over");
    expect(out).not.toContain("paused");
  });

  test("accept says sync is paused, and why, when the gateway reports the service paused", async () => {
    const h = harness(
      [
        { ...ROW, state: "approved" },
        [
          {
            serviceId: "fixturewise",
            status: "paused",
            healthState: "paused",
            lastError: "sync will stay paused until the sandbox is fixed: helper missing",
          },
        ],
      ],
      { stdin: true, stdout: true },
      true,
    );
    await runConnectorMigrate(["accept", "m-1"], h.io);
    const out = h.lines.join("\n");
    expect(out).toContain("sync is paused");
    expect(out).toContain("sandbox is fixed: helper missing");
    expect(out).not.toContain("carried over");
    expect(out).toContain("your items and credential are kept");
  });

  test("accept does not claim sync is running when the status cannot be read", async () => {
    const h = harness(
      [{ ...ROW, state: "approved" }, new Error("boom")],
      { stdin: true, stdout: true },
      true,
    );
    await runConnectorMigrate(["accept", "m-1"], h.io);
    const out = h.lines.join("\n");
    expect(out).toContain("fixturewise now runs as the extension");
    expect(out).toContain("nimbus connector status fixturewise");
  });

  test.each([
    ["accept", null],
    ["accept", { id: "m-1", state: "approved" }],
    ["decline", { ok: true }],
  ])("%s reports nothing done when the reply is not a migration row: %j", async (verb, reply) => {
    const h = harness([reply]);
    await expect(runConnectorMigrate([verb, "m-1"], h.io)).rejects.toThrow(
      `malformed migration.${verb} response`,
    );
    expect(h.lines).toEqual([]);
    expect(h.disconnects()).toBe(1);
  });

  test("accept does not claim sync is running when the status reply is not a list", async () => {
    const h = harness([{ ...ROW, state: "approved" }, { services: [] }]);
    await runConnectorMigrate(["accept", "m-1"], h.io);
    expect(h.lines.join("\n")).toContain("to confirm it is syncing");
    expect(h.lines.join("\n")).not.toContain("carried over");
  });

  test("any other accept failure propagates unchanged", async () => {
    const h = harness([new Error("ERR_EXTENSION_MIGRATION_FAILED: the staged package is missing")]);
    await expect(runConnectorMigrate(["accept", "m-1"], h.io)).rejects.toThrow(
      /ERR_EXTENSION_MIGRATION_FAILED/,
    );
  });

  test("decline is its own verb and names retry as the way back", async () => {
    const h = harness([{ ...ROW, state: "declined" }]);
    await runConnectorMigrate(["decline", "m-1"], h.io);
    expect(h.calls).toEqual([{ method: "migration.decline", params: { id: "m-1" } }]);
    expect(h.lines.join("\n")).toContain("nimbus connector migrate retry");
  });

  test("retry calls migration.retry and prints the rows", async () => {
    const h = harness([{ migrations: [{ ...ROW, state: "failed", error: "offline" }] }]);
    await runConnectorMigrate(["retry"], h.io);
    expect(h.calls).toEqual([{ method: "migration.retry", params: {} }]);
    expect(h.lines.join("\n")).toContain("error: offline");
  });

  test("an unknown verb prints the usage", async () => {
    const h = harness([]);
    await expect(runConnectorMigrate(["frobnicate"], h.io)).rejects.toThrow(
      /nimbus connector migrate list/,
    );
  });

  test("a malformed list response is refused", async () => {
    const h = harness([{ migrations: [{ id: 1 }] }]);
    await expect(runConnectorMigrate(["list"], h.io)).rejects.toThrow(/malformed/);
  });
});

describe("formatMigrationRows", () => {
  test("strips control characters and escape sequences from every printed row field", () => {
    const esc = String.fromCharCode(27);
    const c1 = String.fromCharCode(0x9b);
    const nul = String.fromCharCode(0);
    const lines = formatMigrationRows([
      {
        ...ROW,
        id: `m-${esc}[2J1`,
        legacyServiceId: `fixture${c1}wise`,
        extensionId: `com.example${nul}.x`,
        version: `1.0${esc}]0;evil`,
        state: "failed",
        error: `bad${esc}[31m red${c1} text${nul}`,
      },
    ]);
    const out = lines.join("\n");
    for (const code of [0, 27, 0x9b]) {
      expect(out.includes(String.fromCharCode(code))).toBe(false);
    }
    expect(out).toContain("bad[31m red text");
  });

  test("no rows", () => {
    expect(formatMigrationRows([])).toEqual(["No connector migrations."]);
  });

  test("an approved row has no next step; a declined one names retry", () => {
    const lines = formatMigrationRows([
      { ...ROW, state: "approved" },
      { ...ROW, id: "m-2", state: "declined" },
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("to change your mind");
  });

  test("a stale-grant failure shows only the approve step, not migrate retry", () => {
    const error =
      "com.example.x is installed, but its run approval is missing or out of date; run `nimbus extension approve com.example.x` to resume sync";
    const out = formatMigrationRows([{ ...ROW, state: "failed", error }]).join("\n");
    expect(out).toContain("nimbus extension approve com.example.x");
    expect(out).toContain("sync resumes after it");
    expect(out).not.toContain("migrate retry");
  });

  test("a failure that does not name approve still names migrate retry", () => {
    const out = formatMigrationRows([{ ...ROW, state: "failed", error: "offline" }]).join("\n");
    expect(out).toContain("run `nimbus connector migrate retry`");
  });
});
