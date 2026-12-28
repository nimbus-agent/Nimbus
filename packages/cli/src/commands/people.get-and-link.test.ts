import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { fakePerson, runPeople } from "./testing/people.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runPeople — get", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls people.get and prints person row", async () => {
    const mock = createMockIpcClient([fakePerson()]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["get", "p1"]);
    expect(mock.calls[0]).toEqual({ method: "people.get", params: { id: "p1" } });
    expect(out.stdout).toContain("p1");
  });

  it("prints '(not found)' and fails when null returned", async () => {
    const before = process.exitCode;
    const mock = createMockIpcClient([null]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["get", "missing"]);
    const code = process.exitCode;
    process.exitCode = before ?? 0;
    expect(out.stdout).toContain("(not found)");
    expect(code).toBe(1);
  });

  it("throws usage when id missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["get"])).rejects.toThrow(/Usage: nimbus people get/);
  });
});

describe("runPeople — items", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls people.items with personId and prints tab-delimited rows", async () => {
    const mock = createMockIpcClient([[{ id: "github:pr_1", service: "github", name: "Fix bug" }]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["items", "p1"]);
    expect(mock.calls[0]).toEqual({
      method: "people.items",
      params: { personId: "p1", limit: 50 },
    });
    expect(out.stdout).toContain("github\tgithub:pr_1\tFix bug");
  });

  it("throws usage when id missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["items"])).rejects.toThrow(/Usage: nimbus people items/);
  });
});

describe("runPeople — link", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls people.merge with both ids and prints 'Merged into <id>'", async () => {
    const mock = createMockIpcClient([{ survivorId: "p1", person: fakePerson() }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["link", "p1", "p2"]);
    expect(mock.calls[0]).toEqual({
      method: "people.merge",
      params: { personIdA: "p1", personIdB: "p2" },
    });
    expect(out.stdout).toContain("Merged into p1");
  });

  it("throws usage when ids missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["link"])).rejects.toThrow(/Usage: nimbus people link/);
    await expect(runPeople(["link", "p1"])).rejects.toThrow(/Usage: nimbus people link/);
  });

  it("throws usage when id-a is empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["link", "", "p2"])).rejects.toThrow(/Usage: nimbus people link/);
  });

  it("throws usage when id-b is empty string", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runPeople(["link", "p1", ""])).rejects.toThrow(/Usage: nimbus people link/);
  });
});

describe("runPeople — printPerson: all handle fields + itemCount", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("prints all handle fields when present", async () => {
    const mock = createMockIpcClient([
      [
        fakePerson({
          githubLogin: "gh-user",
          gitlabLogin: "gl-user",
          slackHandle: "sl-user",
          linearMemberId: "lin-id",
          jiraAccountId: "jira-id",
          notionUserId: "notion-id",
        }),
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).toContain("github=gh-user");
    expect(out.stdout).toContain("gitlab=gl-user");
    expect(out.stdout).toContain("slack=sl-user");
    expect(out.stdout).toContain("linear=lin-id");
    expect(out.stdout).toContain("jira=jira-id");
    expect(out.stdout).toContain("notion=notion-id");
  });

  it("prints the monday handle last, and nothing for an empty or absent one", async () => {
    const mock = createMockIpcClient([
      [
        fakePerson({ id: "a", githubLogin: "gh", mondayUserId: "42" }),
        fakePerson({ id: "b", githubLogin: null, mondayUserId: "" }),
        fakePerson({ id: "c", githubLogin: null, mondayUserId: null }),
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).toContain("   github=gh  monday=42");
    expect(out.stdout.match(/monday=/g)).toHaveLength(1);
  });

  it("prints itemCount when present", async () => {
    const mock = createMockIpcClient([[fakePerson({ itemCount: 42 })]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).toContain("items=42");
  });

  it("omits items= when itemCount is not present", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).not.toContain("items=");
  });

  it("omits handle line when all handle fields are null or empty", async () => {
    const mock = createMockIpcClient([
      [
        fakePerson({
          githubLogin: null,
          gitlabLogin: null,
          slackHandle: null,
          linearMemberId: null,
          jiraAccountId: null,
          notionUserId: null,
        }),
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    // The handle line (starting with 3 spaces) should not appear
    expect(out.stdout).not.toContain("   github=");
  });

  it("omits empty-string handle fields from handle line", async () => {
    const mock = createMockIpcClient([
      [
        fakePerson({
          githubLogin: "",
          gitlabLogin: "",
          slackHandle: "my-slack",
        }),
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list"]);
    expect(out.stdout).not.toContain("github=");
    expect(out.stdout).not.toContain("gitlab=");
    expect(out.stdout).toContain("slack=my-slack");
  });
});
