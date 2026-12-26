import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runQuery, setupMock } from "./testing/query.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runQuery — help & validation", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("with no args it is a usage error: the help on stderr, nothing on stdout, exit 1", async () => {
    await runQuery([]);
    expect(out.stderr).toContain("nimbus query");
    expect(out.stderr).toContain("--service");
    expect(out.stderr).toContain("--sql");
    // A script reads stdout as the result; the help must not be one.
    expect(out.stdout).toBe("");
    expect(process.exitCode).toBe(1);
  });

  it("prints usage for 'help' / '--help' / '-h' on stdout, exit 0", async () => {
    await runQuery(["help"]);
    expect(out.stdout).toContain("nimbus query");
    out.reset();
    await runQuery(["--help"]);
    expect(out.stdout).toContain("nimbus query");
    out.reset();
    await runQuery(["-h"]);
    expect(out.stdout).toContain("nimbus query");
    expect(process.exitCode).toBe(0);
  });

  it("throws when neither --service nor --sql is provided", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runQuery(["--type", "pr"])).rejects.toThrow(/Missing --service/);
  });

  it("throws when gateway is not running for an --sql path", async () => {
    setFixture({});
    await expect(runQuery(["--sql", "SELECT 1"])).rejects.toThrow(
      /Gateway is not running\. Start with: nimbus start/,
    );
  });

  it("throws when gateway is not running for a --service path", async () => {
    setFixture({});
    await expect(runQuery(["--service", "github"])).rejects.toThrow(
      /Gateway is not running\. Start with: nimbus start/,
    );
  });
});

describe("runQuery — --sql path", () => {
  beforeEach(() => {
    out.reset();
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls index.querySql with the supplied sql and prints JSON when --json", async () => {
    const mock = createMockIpcClient([{ rows: [{ id: 1, title: "hi" }], meta: { count: 1 } }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--sql", "SELECT * FROM items", "--json"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({
      method: "index.querySql",
      params: { sql: "SELECT * FROM items" },
    });
    expect(out.stdout).toContain('"id": 1');
    expect(out.stdout).toContain('"title": "hi"');
  });
});

describe("runQuery — --service path", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls index.queryItems with services + clamped limit; renders --json", async () => {
    const mock = createMockIpcClient([
      {
        items: [
          {
            id: "pr-1",
            indexPrimaryKey: "github:pr-1",
            service: "github",
            itemType: "pr",
            name: "foo",
            modifiedAt: 1700000000000,
          },
        ],
        meta: { limit: 50, total: 1 },
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--service", "github", "--limit", "5000", "--json"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({
      method: "index.queryItems",
      params: { services: ["github"], limit: 1000 }, // clamped from 5000 → 1000
    });
    expect(out.stdout).toContain('"name": "foo"');
  });

  it("includes types + sinceMs when --type and --since are present", async () => {
    const mock = createMockIpcClient([{ items: [], meta: { limit: 50, total: 0 } }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--service", "slack", "--type", "message", "--since", "1d", "--json"]);
    expect(mock.calls).toHaveLength(1);
    const p = mock.calls[0]?.params as Record<string, unknown>;
    expect(p["services"]).toEqual(["slack"]);
    expect(p["types"]).toEqual(["message"]);
    expect(typeof p["sinceMs"]).toBe("number");
    expect(p["limit"]).toBe(50);
  });

  it("default-limits to 50 when --limit is missing or invalid", async () => {
    const mock = createMockIpcClient([{ items: [], meta: { limit: 50, total: 0 } }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--service", "github", "--limit", "garbage", "--json"]);
    expect(mock.calls[0]?.params).toMatchObject({ limit: 50 });
  });

  it("prints '(no rows)' when no items returned and pretty is set", async () => {
    const mock = createMockIpcClient([{ items: [], meta: { limit: 50, total: 0 } }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--service", "github", "--pretty"]);
    expect(out.stdout).toContain("(no rows)");
  });

  it("renders item cards in --pretty mode", async () => {
    const mock = createMockIpcClient([
      {
        items: [
          {
            id: "pr-1",
            indexPrimaryKey: "github:pr-1",
            service: "github",
            itemType: "pr",
            name: "My PR",
            modifiedAt: 1700000000000,
            url: "https://example.test/pr/1",
          },
        ],
        meta: { limit: 50, total: 1 },
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--service", "github", "--pretty"]);
    expect(out.stdout).toContain("My PR");
    expect(out.stdout).toContain("github");
    expect(out.stdout).toContain("https://example.test/pr/1");
    expect(out.stdout).toMatch(/1 row/);
  });

  it("renders kv blocks in --pretty mode when rows are not item-like", async () => {
    const mock = createMockIpcClient([
      { rows: [{ id: 1, label: "x", created_at: 1700000000000 }], meta: { count: 1 } },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runQuery(["--sql", "SELECT id, label, created_at FROM other", "--pretty"]);
    expect(out.stdout).toContain("#1");
    expect(out.stdout).toContain("id:");
    expect(out.stdout).toContain("label:");
  });
});

describe("runQuery — output formatting branches", () => {
  let origIsTTY: PropertyDescriptor | undefined;
  beforeEach(() => {
    out.reset();
    // Force a deterministic non-TTY stdout so the compact-JSON branch is exercised
    // regardless of the runner or global isTTY pollution from other test files in the
    // combined `bun test packages/cli/src` run (the --pretty tests force cards via the flag).
    origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      writable: true,
      value: false,
    });
  });
  afterEach(() => {
    clearFixture();
    if (origIsTTY) {
      Object.defineProperty(process.stdout, "isTTY", origIsTTY);
    } else {
      // No own descriptor existed, so restore that ABSENCE rather than defining
      // an own `undefined` property — the latter leaves process.stdout with a
      // property it never had, which shadows the prototype and can leak into
      // any later test sharing this process.
      Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  // compact JSON path: no --json, no --pretty, process.stdout.isTTY is falsy in tests
  it("emits compact JSON for --sql when neither --json nor --pretty is given (non-TTY)", async () => {
    const mock = setupMock([{ rows: [{ id: 42 }], meta: { count: 1 } }]);
    await runQuery(["--sql", "SELECT id FROM t"]);
    expect(mock.calls[0]?.method).toBe("index.querySql");
    // compact JSON: no indentation
    expect(out.stdout).toContain('[{"id":42}]');
  });

  it("emits compact JSON for --service when neither --json nor --pretty is given (non-TTY)", async () => {
    const mock = setupMock([{ items: [{ id: 7 }], meta: { limit: 50, total: 1 } }]);
    await runQuery(["--service", "github"]);
    expect(mock.calls[0]?.method).toBe("index.queryItems");
    expect(out.stdout).toContain('[{"id":7}]');
  });

  // singular vs plural row count
  it("shows '1 row' (singular) for exactly one result in --pretty mode", async () => {
    setupMock([{ items: [{ name: "A", service: "svc" }], meta: { limit: 50, total: 1 } }]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\(1 row ·/);
  });

  it("shows 'N rows' (plural) for multiple results in --pretty mode", async () => {
    setupMock([
      {
        items: [
          { name: "A", service: "svc" },
          { name: "B", service: "svc" },
        ],
        meta: { limit: 50, total: 2 },
      },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\(2 rows ·/);
  });

  // --limit 0 → defaults to 50
  it("defaults limit to 50 when --limit is 0", async () => {
    const mock = setupMock([{ items: [], meta: { limit: 50, total: 0 } }]);
    await runQuery(["--service", "github", "--limit", "0", "--json"]);
    expect(mock.calls[0]?.params).toMatchObject({ limit: 50 });
  });

  // --limit negative → defaults to 50
  it("defaults limit to 50 when --limit is negative", async () => {
    const mock = setupMock([{ items: [], meta: { limit: 50, total: 0 } }]);
    await runQuery(["--service", "github", "--limit", "-5", "--json"]);
    expect(mock.calls[0]?.params).toMatchObject({ limit: 50 });
  });

  // --service "" (empty string) → throws
  it("throws when --service is provided but its value is an empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runQuery(["--service", ""])).rejects.toThrow(/Missing --service/);
  });

  // takeFlag: flag present but is the LAST argument (no value after it) → returns undefined → service=undefined → throws
  it("throws when --service flag appears last with no value (takeFlag i+1>=args.length)", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    // --service with no following arg → takeFlag returns undefined → Missing --service
    await expect(runQuery(["--service"])).rejects.toThrow(/Missing --service/);
  });

  // --type "" (empty string) → type param omitted from IPC call
  it("omits types param when --type value is an empty string", async () => {
    const mock = setupMock([{ items: [], meta: { limit: 50, total: 0 } }]);
    await runQuery(["--service", "github", "--type", "", "--json"]);
    const p = mock.calls[0]?.params as Record<string, unknown>;
    expect(p["types"]).toBeUndefined();
  });
});

describe("runQuery — TTY card regression for the new index.queryItems shape", () => {
  let origIsTTY: PropertyDescriptor | undefined;
  beforeEach(() => {
    out.reset();
    // Force a deterministic TTY stdout so the default (non-flagged) card-rendering
    // branch is exercised: this is the regression path for the bug where the new
    // camelCase queryItems shape (name/itemType/modifiedAt) fell through to
    // key/value blocks instead of numbered cards because isItemLikeRow only
    // recognized the old `title` field.
    origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      writable: true,
      value: true,
    });
  });
  afterEach(() => {
    clearFixture();
    if (origIsTTY) {
      Object.defineProperty(process.stdout, "isTTY", origIsTTY);
    } else {
      // No own descriptor existed, so restore that ABSENCE rather than defining
      // an own `undefined` property — the latter leaves process.stdout with a
      // property it never had, which shadows the prototype and can leak into
      // any later test sharing this process.
      Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it("renders a numbered card (not a key/value block) with a relative timestamp for a camelCase queryItems row", async () => {
    const ms = Date.now() - 5 * 60 * 1000; // 5 min ago
    setupMock([
      {
        items: [
          {
            id: "pr-42",
            indexPrimaryKey: "github:pr-42",
            service: "github",
            itemType: "pr",
            name: "Fix the thing",
            modifiedAt: ms,
          },
        ],
        meta: { limit: 50, total: 1 },
      },
    ]);
    await runQuery(["--service", "github"]);
    // Card path: a numbered line with the item name, not a "── #1 ──" kv block.
    expect(out.stdout).toMatch(/^1\.\s+Fix the thing/m);
    expect(out.stdout).not.toContain("── #1 ──");
    // The timestamp must render relative ("...m ago"), not a bare epoch integer.
    expect(out.stdout).toMatch(/\d+m ago/);
    expect(out.stdout).not.toContain(String(ms));
  });
});

describe("runQuery — agent-authored tag", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("tags a nimbus capture card and not a github one", async () => {
    setupMock([
      {
        rows: [
          { title: "cap note", service: "nimbus", type: "capture" },
          { title: "gh thing", service: "github", type: "capture" },
        ],
        meta: { count: 2 },
      },
    ]);
    await runQuery(["--sql", "SELECT title, service, type FROM items", "--pretty"]);
    const lines = out.stdout.split("\n");
    const cap = lines.findIndex((l) => l.includes("cap note"));
    const gh = lines.findIndex((l) => l.includes("gh thing"));
    expect(lines[cap + 1]).toContain("agent-authored");
    expect(lines[gh + 1]).not.toContain("agent-authored");
  });
});
