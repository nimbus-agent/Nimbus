import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { fakePerson, runPeople } from "./testing/people.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runPeople — help & dispatch", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("prints help when no subcommand is given", async () => {
    await runPeople([]);
    expect(out.stdout).toContain("nimbus people");
    expect(out.stdout).toContain("Usage:");
  });

  it("prints help for 'help' / '--help' / '-h'", async () => {
    await runPeople(["help"]);
    expect(out.stdout).toContain("nimbus people");
    out.reset();
    await runPeople(["--help"]);
    expect(out.stdout).toContain("nimbus people");
    out.reset();
    await runPeople(["-h"]);
    expect(out.stdout).toContain("nimbus people");
  });

  it("prints error and sets exitCode=1 for unknown subcommand", async () => {
    await runPeople(["bogus"]);
    expect(out.stderr).toContain("Unknown people subcommand: bogus");
    expect(out.stderr).toContain("nimbus people help");
    expect(process.exitCode).toBe(1);
  });
});

describe("runPeople — list", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls people.list with default unlinkedOnly=false, limit=100", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(mock.calls[0]).toEqual({
      method: "people.list",
      params: { unlinkedOnly: false, limit: 100 },
    });
    expect(out.stdout).toContain("p1");
    expect(out.stdout).toContain("Alice");
    expect(out.stdout).toContain("github=alice");
    expect(out.stdout).toContain("linked");
  });

  it("honours --unlinked and --limit flags", async () => {
    const mock = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--unlinked", "--limit", "10"]);
    expect(mock.calls[0]).toEqual({
      method: "people.list",
      params: { unlinkedOnly: true, limit: 10 },
    });
  });

  it("prints '—' placeholders when name + email are null", async () => {
    const mock = createMockIpcClient([
      [fakePerson({ displayName: null, canonicalEmail: null, githubLogin: null, linked: false })],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).toContain("unlinked");
    expect(out.stdout).toContain("—");
  });
});

describe("runPeople — search", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls people.search with query + default limit 25", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["search", "alice"]);
    expect(mock.calls[0]).toEqual({
      method: "people.search",
      params: { query: "alice", limit: 25 },
    });
  });

  it("throws usage when query missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["search"])).rejects.toThrow(/Usage: nimbus people search/);
  });
});

describe("runPeople — search: empty-string query + --limit flag", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("throws usage when query is empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["search", ""])).rejects.toThrow(/Usage: nimbus people search/);
  });

  it("honours --limit flag in search", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["search", "bob", "--limit", "5"]);
    expect(mock.calls[0]).toEqual({
      method: "people.search",
      params: { query: "bob", limit: 5 },
    });
  });

  it("ignores trailing --limit with no value in search (uses default)", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["search", "bob", "--limit"]);
    expect(mock.calls[0]).toEqual({
      method: "people.search",
      params: { query: "bob", limit: 25 },
    });
  });
});

describe("runPeople — get: empty-string id", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("throws usage when id is empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["get", ""])).rejects.toThrow(/Usage: nimbus people get/);
  });
});

describe("runPeople — items: empty-string id + --limit flag", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("throws usage when id is empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["items", ""])).rejects.toThrow(/Usage: nimbus people items/);
  });

  it("honours --limit flag in items", async () => {
    const mock = createMockIpcClient([[{ id: "github:pr_1", service: "github", name: "Fix bug" }]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["items", "p1", "--limit", "10"]);
    expect(mock.calls[0]).toEqual({
      method: "people.items",
      params: { personId: "p1", limit: 10 },
    });
  });

  it("ignores trailing --limit with no value in items (uses default)", async () => {
    const mock = createMockIpcClient([[{ id: "github:pr_1", service: "github", name: "Fix bug" }]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["items", "p1", "--limit"]);
    expect(mock.calls[0]).toEqual({
      method: "people.items",
      params: { personId: "p1", limit: 50 },
    });
  });
});

describe("runPeople — list: trailing --limit with no value", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("ignores trailing --limit with no value in list (uses default 100)", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--limit"]);
    expect(mock.calls[0]).toEqual({
      method: "people.list",
      params: { unlinkedOnly: false, limit: 100 },
    });
  });
});
