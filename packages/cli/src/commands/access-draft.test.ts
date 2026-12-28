import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the command builds the fake client.
const { parseAccessDraftArgs, runAccessDraftCommand, runAccessDraftWith } = await import(
  "./access-draft.ts"
);
const { runAccessCli } = await import("./access.ts");

afterEach(() => {
  clearFixture();
});

function sink() {
  const said = { out: "", err: "" };
  return {
    said,
    io: {
      out: (s: string) => {
        said.out += s;
      },
      err: (s: string) => {
        said.err += s;
      },
    },
  };
}

const OPENED = {
  outcome: "opened",
  policy: "deploy",
  repo: "acme/infra",
  branch: "nimbus/x",
  pullRequest: "https://github.com/acme/infra/pull/7",
  removed: ["s3:Put*", "sqs:*"],
};

async function run(reply: unknown, json = false) {
  const s = sink();
  const calls: { method: string; params: unknown }[] = [];
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "session.declareKind") return { kind: "cli" };
      if (reply instanceof Error) throw reply;
      return reply;
    },
  } as unknown as Parameters<typeof runAccessDraftWith>[0];
  const code = await runAccessDraftWith(client, { policy: "deploy", only: ["sqs:*"], json }, s.io);
  return { code, calls, ...s.said };
}

describe("nimbus access draft", () => {
  test("a policy, and any number of --only", () => {
    expect(parseAccessDraftArgs(["--only", "s3:*", "--", "-deploy"])).toEqual({
      policy: "-deploy",
      only: ["s3:*"],
      json: false,
    });
    expect(parseAccessDraftArgs(["--", "a", "b"])).toEqual({ error: "Unexpected argument: b" });
    for (const flag of ["--json", "--only", "-x"]) {
      expect(parseAccessDraftArgs(["p", "--only", flag])).toEqual({
        error: "--only needs a permission",
      });
    }
    expect(parseAccessDraftArgs(["p", "--only", "s3:*", "--json"])).toMatchObject({ json: true });
    expect(parseAccessDraftArgs(["deploy"])).toEqual({ policy: "deploy", only: [], json: false });
    expect(parseAccessDraftArgs(["--only", "s3:*", "deploy", "--json", "--only", "sqs:*"])).toEqual(
      { policy: "deploy", only: ["s3:*", "sqs:*"], json: true },
    );
  });

  test.each([
    [[], "a policy is needed"],
    [["a", "b"], "Unexpected argument: b"],
    [["a", "--only"], "--only needs a permission"],
    [["a", "--only", "--only", "x"], "--only needs a permission"],
    [["a", "--merge"], "Unknown flag: --merge"],
    [["a", "--yes"], "a person approves each step"],
    [["a", "--script-consent-source=x"], "a person approves each step"],
  ])("%j is refused, with exit code 2 and no call", async (args, message) => {
    const s = sink();
    expect(await runAccessDraftCommand(args, { sink: s.io, terminal: true })).toBe(2);
    expect(s.said.err).toContain(message);
  });

  test("with no io given it writes to the process's own streams", async () => {
    const said: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      said.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await runAccessDraftCommand([])).toBe(2);
    } finally {
      process.stderr.write = write;
    }
    expect(said.join("")).toContain("a policy is needed");
  });

  test("without a terminal the gateway is not called", async () => {
    const s = sink();
    expect(await runAccessDraftCommand(["deploy"], { sink: s.io, terminal: false })).toBe(2);
    expect(s.said.err).toContain("needs an interactive terminal");
  });

  test("declares its kind, then says what was opened", async () => {
    const { code, calls, out } = await run(OPENED);
    expect(code).toBe(0);
    expect(calls.map((c) => c.method)).toEqual(["session.declareKind", "access.draft"]);
    expect(calls[1]?.params).toEqual({ policy: "deploy", only: ["sqs:*"] });
    expect(out).toContain("Opened: https://github.com/acme/infra/pull/7");
    expect(out).toContain("Takes s3:Put*, sqs:* out of deploy.");
    expect((await run({ ...OPENED, pullRequest: null })).out).toContain("the branch nimbus/x");
  });

  test("a stop says why, and names a branch it left", async () => {
    const stopped = { outcome: "stopped", reason: "no\u001b[2J", repo: "acme/infra", branch: null };
    const first = await run(stopped);
    expect([first.code, first.err]).toEqual([1, "No pull request: no[2J\n"]);
    const left = await run({ ...stopped, branch: "nimbus/x" });
    expect(left.err).toContain("delete it if you do not want it: nimbus/x in acme/infra");
  });

  test("--json prints the answer as it came", async () => {
    const { code, out } = await run(OPENED, true);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(OPENED);
    expect((await run({ outcome: "stopped", reason: "x" }, true)).code).toBe(1);
  });

  test("an error of the gateway is shown", async () => {
    const { code, err } = await run(new Error("ERR_ACCESS_DRAFT_UNAVAILABLE: x"));
    expect([code, err]).toEqual([1, "ERR_ACCESS_DRAFT_UNAVAILABLE: x\n"]);
  });

  test("the whole command, over a connection where a person answers", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
        call: async (method: string) =>
          method === "session.declareKind" ? { kind: "cli" } : OPENED,
      },
    });
    const s = sink();
    expect(await runAccessDraftCommand(["deploy"], { sink: s.io, terminal: true })).toBe(0);
    expect(s.said.out).toContain("pull/7");
  });

  test("nimbus access draft reaches it, with the arguments after draft", async () => {
    const seen: (readonly string[])[] = [];
    await runAccessCli(["draft", "deploy", "--json"], async (args) => {
      seen.push(args);
      return 0;
    });
    expect(seen).toEqual([["deploy", "--json"]]);
    await expect(runAccessCli(["draft", "--help"])).rejects.toThrow("nimbus access draft <policy>");
    const ran: (readonly string[])[] = [];
    await runAccessCli(["draft", "--", "--help"], async (args) => {
      ran.push(args);
      return 0;
    });
    expect(ran).toEqual([["--", "--help"]]);
  });
});
