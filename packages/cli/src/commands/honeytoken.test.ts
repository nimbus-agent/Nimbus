import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { honeytokenNoticeLines, readHoneytokenNotice } from "../lib/honeytoken-notice.ts";
import type { WithGatewayIpcOptions } from "../lib/with-gateway-ipc.ts";
import {
  DETECTION_OFF_LINE,
  HONEYTOKEN_USAGE,
  parseHoneytokenArgv,
  runHoneytoken,
} from "./honeytoken.ts";

let saved: typeof process.exitCode;
beforeEach(() => {
  saved = process.exitCode;
  process.exitCode = 0;
});
afterEach(() => {
  process.exitCode = saved;
});

type Call = { method: string; params: unknown };

/** Runs the command against a gateway that answers `replies[method]`; an `Error` is thrown. */
async function run(argv: string[], replies: Record<string, unknown> = {}, tty = true) {
  const calls: Call[] = [];
  let out = "";
  let err = "";
  let opts: WithGatewayIpcOptions = {};
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      const reply = replies[method];
      if (reply instanceof Error) throw reply;
      return reply ?? {};
    },
  } as unknown as IPCClient;
  await runHoneytoken(argv, {
    withIpc: async (fn, o) => {
      opts = o;
      return fn(client);
    },
    io: { out: (s) => (out += s), err: (s) => (err += s) },
    tty: { stdin: tty, stdout: tty, stderr: tty } as never,
    cwd: "/work",
  });
  return { calls, out, err, opts, code: process.exitCode };
}

const alert = {
  id: 3,
  honeytokenId: "0a1b2c3d",
  kind: "github",
  file: "/w/.env.local",
  place: "ipc",
  detail: "tools.call\u001b[31m",
  firstSeenAt: 0,
  lastSeenAt: 1,
  count: 2,
  ackedAt: null,
};

test("arguments", () => {
  expect(parseHoneytokenArgv(["plant"])).toEqual({
    sub: "plant",
    file: ".env.local",
    kinds: ["github", "aws"],
  });
  expect(parseHoneytokenArgv(["plant", "--kind", "aws", "--file", "x"])).toEqual({
    sub: "plant",
    file: "x",
    kinds: ["aws"],
  });
  expect(parseHoneytokenArgv(["alerts", "--json", "--all"])).toEqual({
    sub: "alerts",
    all: true,
    json: true,
  });
  const bad = [
    [],
    ["nope"],
    ["plant", "x"],
    ["plant", "--file"],
    ["plant", "--file", "a", "--file", "b"],
    ["plant", "--kind", "toString"],
    ["list", "--all"],
    ["alerts", "--json", "--json"],
    ["ack"],
    ["ack", "0"],
    ["ack", "1", "--yes"],
    ["remove", "zz"],
  ];
  for (const argv of bad) expect(parseHoneytokenArgv(argv)).toBeUndefined();
});

test("a wrong command prints the usage and calls nothing", async () => {
  const r = await run(["ack", "x"]);
  expect([r.err, r.code, r.calls]).toEqual([`${HONEYTOKEN_USAGE}\n`, 2, []]);
});

test("plant sends the absolute path and says what was planted, and what is not seen", async () => {
  const r = await run(["plant"], {
    "honeytoken.plant": {
      file: "/work/.env.local",
      planted: [{ id: "0a1b2c3d", kind: "github", names: ["GITHUB_TOKEN_BACKUP"] }],
    },
  });
  expect(r.calls).toEqual([
    { method: "session.declareKind", params: { kind: "cli" } },
    {
      method: "honeytoken.plant",
      params: { file: resolve("/work", ".env.local"), kinds: ["github", "aws"] },
    },
  ]);
  expect(r.out).toContain("Planted 0a1b2c3d (GITHUB_TOKEN_BACKUP) in /work/.env.local");
  expect(r.out).toContain("only when it passes through Nimbus");
});

describe("list and alerts", () => {
  test("list: nothing planted, one planted, detection off, JSON", async () => {
    const list = async (reply: unknown, ...flags: string[]) =>
      (await run(["list", ...flags], { "honeytoken.list": reply })).out;
    expect(await list({ detection: "none_planted", honeytokens: [] })).toBe(
      "No honeytokens are planted.\n",
    );
    const one = {
      detection: "off",
      honeytokens: [{ id: "0a1b2c3d", kind: "aws", file: "/f", plantedAt: 0, lastSeenAt: null }],
    };
    const text = await list(one);
    expect(text.startsWith(DETECTION_OFF_LINE)).toBe(true);
    expect(text).toContain("0a1b2c3d  aws  /f  planted");
    expect(text).toContain("never seen");
    expect(JSON.parse(await list(one, "--json"))).toEqual(one);
  });

  test("alerts say where, how often and what to do; a control character is not printed", async () => {
    const r = await run(["alerts"], { "honeytoken.alerts": { alerts: [alert] } });
    expect(r.out).toContain(
      "Alert 3: the planted github credential 0a1b2c3d was seen in a request",
    );
    expect(r.out).toContain("seen 2 times");
    expect(r.out).toContain("nimbus panic");
    expect(r.out).not.toContain("\u001b");
    const acked = await run(["alerts", "--all"], {
      "honeytoken.alerts": { alerts: [{ ...alert, ackedAt: 5, count: 1 }] },
    });
    expect(acked.calls.at(-1)?.params).toEqual({ all: true });
    expect(acked.out).toContain("(acknowledged)");
    expect(acked.out).not.toContain("nimbus panic");
    const none = await run(["alerts"], { "honeytoken.alerts": { alerts: [] } });
    expect(none.out).toBe("No honeytoken alerts.\n");
  });
});

describe("ack", () => {
  const ack = (reply: unknown, tty = true) => run(["ack", "3"], { "honeytoken.ack": reply }, tty);

  test("needs a terminal", async () => {
    const r = await ack({ acknowledged: true }, false);
    expect([r.calls, r.code]).toEqual([[], 2]);
  });

  test("asks as a person, and says how it ended", async () => {
    const yes = await ack({ acknowledged: true });
    expect(yes.opts.consent).toEqual({ kind: "human" });
    expect([yes.out.startsWith("Alert 3 acknowledged"), yes.code]).toEqual([true, 0]);
    for (const reason of ["declined", "no_answer", "not_a_person"]) {
      const no = await ack({ acknowledged: false, reason });
      expect(no.err).not.toBe("");
      expect(no.out).toBe("");
      expect(no.code).not.toBe(0);
      process.exitCode = 0;
    }
  });
});

test("remove says what it took out, what it left, and a file it could not change", async () => {
  const remove = (reply: object) =>
    run(["remove", "0a1b2c3d"], { "honeytoken.remove": { file: "/f", ...reply } });
  const ok = await remove({ removedLines: 1, keptNames: ["AWS_ACCESS_KEY_ID"] });
  expect(ok.out).toContain("Lines taken out of /f: 1");
  expect(ok.out).toContain("their value was changed: AWS_ACCESS_KEY_ID");
  const bad = await remove({ removedLines: 0, keptNames: [], fileProblem: "locked" });
  expect([bad.err.includes("locked"), bad.code]).toEqual([true, 1]);
});

test("a refusal by the gateway is printed, exit 1", async () => {
  const r = await run(["list"], { "honeytoken.list": new Error("ERR_X: no") });
  expect([r.err, r.code]).toEqual(["nimbus honeytoken: ERR_X: no\n", 1]);
});

describe("the notice in status and doctor", () => {
  const read = (reply: unknown) =>
    readHoneytokenNotice({
      call: async (m: string) => {
        if (m === "honeytoken.status" && reply instanceof Error) throw reply;
        return m === "honeytoken.status" ? reply : {};
      },
    } as unknown as IPCClient);

  test("an older gateway, or an odd reply, says nothing", async () => {
    expect(await read(new Error("Method not found"))).toBeNull();
    expect(await read({ detection: "on" })).toBeNull();
    expect(await read(null)).toBeNull();
    expect(honeytokenNoticeLines(null)).toEqual([]);
  });

  test("open alerts and detection off are said; a quiet state is not", async () => {
    const quiet = await read({ detection: "on", planted: 1, openAlerts: 0 });
    expect(honeytokenNoticeLines(quiet)).toEqual([]);
    const lines = honeytokenNoticeLines({ detection: "off", planted: 1, openAlerts: 2 });
    expect(lines[0]).toContain("HONEYTOKEN ALERT");
    expect(lines[0]).toContain("2 open");
    expect(lines[1]).toContain("OFF");
  });
});
