import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { dispatchHoneytokenRpc, type HoneytokenRpcDeps } from "../ipc/honeytoken-rpc.ts";
import type { NotificationService } from "../platform/types.ts";
import { createMockVault } from "../vault/mock.ts";
import { findHoneytokensIn } from "./match.ts";
import { caughtHoneytoken } from "./report.ts";
import { HONEYTOKEN_SALT } from "./salt.ts";
import { HONEYTOKEN_NOTIFY_EVERY_MS, HoneytokenService } from "./service.ts";

let dir: string;
let dataDir: string;
let file: string;
let db: Database;
let vault: ReturnType<typeof createMockVault>;
let service: HoneytokenService;

const make = (over: object = {}): HoneytokenService =>
  new HoneytokenService({ db, vault, dataDir, git: async () => 1, ...over });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-honeytoken-")));
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-honeytoken-data-")));
  file = join(dir, ".env.local");
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  service = make();
  await service.start();
});
afterEach(() => {
  service.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const read = (): string => readFileSync(file, "utf8");
const planted = (): string[] =>
  read()
    .split("\n")
    .filter((l) => /^(?:GITHUB|AWS)_/.test(l));

describe("plant", () => {
  test("appends the lines, keeps what was there, and each line is found from then on", async () => {
    writeFileSync(file, "PORT=1\r\nNAME=x"); // no line end at the end
    expect(service.detection()).toBe("none_planted");
    const out = await service.plant(file, ["github", "aws"]);
    expect(out.planted.map((p) => p.kind)).toEqual(["github", "aws"]);
    expect(read().startsWith("PORT=1\r\nNAME=x\n")).toBe(true);
    expect(planted()).toHaveLength(3);
    const secretLines = planted().filter((l) => !l.startsWith("AWS_ACCESS_KEY_ID"));
    for (const line of secretLines) expect(findHoneytokensIn(line)).toHaveLength(1);
    expect(service.detection()).toBe("on");
    expect(service.list().map((t) => [t.kind, t.file, t.lastSeenAt])).toEqual(
      expect.arrayContaining([
        ["github", file, null],
        ["aws", file, null],
      ]),
    );
  });

  test("a new file is the owner's alone", async () => {
    await service.plant(file, ["github"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    expect(planted()).toHaveLength(1);
  });

  test("refuses a UTF-16 file, and one that would grow past the limit", async () => {
    writeFileSync(file, Buffer.from("\ufeffPORT=1\r\n", "utf16le"));
    await expect(service.plant(file, ["github"])).rejects.toThrow("not a plain text file");
    writeFileSync(file, "x".repeat(1024 * 1024 - 10));
    await expect(service.plant(file, ["github"])).rejects.toThrow("too large to add to");
    expect(service.list()).toEqual([]);
  });

  test("two first plants at once share one key", async () => {
    await Promise.all([
      service.plant(file, ["github"]),
      service.plant(join(dir, "other"), ["github"]),
    ]);
    expect(findHoneytokensIn(read())).toHaveLength(1);
    expect(findHoneytokensIn(readFileSync(join(dir, "other"), "utf8"))).toHaveLength(1);
    service.stop();
    expect(await make().start()).toBe("on");
  });

  test("the database holds no value", async () => {
    await service.plant(file, ["github", "aws"]);
    const rows = JSON.stringify([
      db.query("SELECT id, kind, file, hex(salt_check) FROM honeytoken").all(),
      db.query("SELECT honeytoken_id, part, hex(hash) FROM honeytoken_value").all(),
    ]);
    for (const line of planted()) expect(rows).not.toContain(line.split("=")[1] ?? "?");
  });

  test("in a repository only where git ignores the file", async () => {
    mkdirSync(join(dir, ".git"));
    const asked: string[] = [];
    const answer = (code: number) =>
      make({
        git: async (_dir: string, args: readonly string[]) => {
          asked.push(args.join(" "));
          return code;
        },
      });
    // 1: not ignored, or tracked. 128: git failed. -1: git could not run.
    for (const code of [1, 128, -1]) {
      await expect(answer(code).plant(file, ["github"])).rejects.toThrow("git does not ignore");
    }
    await Bun.sleep(0);
    expect(existsSync(file)).toBe(false);
    expect(service.list()).toEqual([]);
    await answer(0).plant(file, ["github"]);
    expect(planted()).toHaveLength(1);
    expect(asked[0]).toBe(`check-ignore -q -- ${file}`);
  });

  test("with the real git: refused for a tracked file, taken for an ignored one", async () => {
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
    if (git("init", "-q").exitCode !== 0) throw new Error("git is needed for this test");
    writeFileSync(join(dir, ".gitignore"), ".env*\n");
    writeFileSync(join(dir, ".env.shared"), "A=1\n");
    git("add", "-f", ".env.shared");
    const real = new HoneytokenService({ db, vault, dataDir });
    await expect(real.plant(join(dir, ".env.shared"), ["github"])).rejects.toThrow(
      "git does not ignore",
    );
    await real.plant(file, ["github"]);
    expect(planted()).toHaveLength(1);
  }, 30_000);

  test("refuses a relative path, a missing folder, a folder, a link, a large file and a name in use", async () => {
    const refused = async (path: string, why: string): Promise<void> => {
      await expect(service.plant(path, ["github"])).rejects.toThrow(why);
      await Bun.sleep(0);
    };
    await refused(".env.local", "absolute");
    await refused(join(dir, "no", "x"), "does not exist");
    mkdirSync(join(dir, "folder"));
    await refused(join(dir, "folder"), "not a regular file");
    if (process.platform !== "win32") {
      writeFileSync(join(dir, "target"), "");
      symlinkSync(join(dir, "target"), join(dir, "link"));
      await refused(join(dir, "link"), "is a link");
    }
    writeFileSync(join(dir, "large"), "x".repeat(1024 * 1024 + 1));
    await refused(join(dir, "large"), "larger than 1 MB");
    writeFileSync(file, "  export GITHUB_TOKEN_BACKUP = real\n");
    await refused(file, "already sets GITHUB_TOKEN_BACKUP");
    expect(read()).toBe("  export GITHUB_TOKEN_BACKUP = real\n");
    // A write that failed leaves no decoy behind.
    expect(service.list()).toEqual([]);
    expect(service.detection()).toBe("none_planted");
  });
});

describe("remove", () => {
  test("takes out its own lines only, and it is no longer looked for", async () => {
    writeFileSync(file, "PORT=1\r\n");
    const [github, aws] = (await service.plant(file, ["github", "aws"])).planted;
    const before = planted();
    const out = await service.remove(github?.id ?? "");
    expect(out).toMatchObject({ removedLines: 1, keptNames: [] });
    expect(planted()).toEqual(before.filter((l) => !l.startsWith("GITHUB_")));
    expect(read().startsWith("PORT=1\r\n")).toBe(true);
    expect(findHoneytokensIn(before[0])).toEqual([]);
    expect(service.list().map((t) => t.id)).toEqual([aws?.id ?? ""]);
    expect(await service.remove(github?.id ?? "")).toBeUndefined();
    expect(readdirSync(dir)).toEqual([".env.local"]);
    expect(readdirSync(dataDir)).toEqual([]); // no copy left
  });

  test("a line whose value the owner changed stays; a file that is gone is no problem", async () => {
    const [first] = (await service.plant(file, ["github"])).planted;
    writeFileSync(file, "GITHUB_TOKEN_BACKUP=mine\n");
    expect(await service.remove(first?.id ?? "")).toMatchObject({
      removedLines: 0,
      keptNames: ["GITHUB_TOKEN_BACKUP"],
    });
    expect(read()).toBe("GITHUB_TOKEN_BACKUP=mine\n");
    rmSync(file);
    const [second] = (await service.plant(file, ["github"])).planted;
    rmSync(file);
    expect(await service.remove(second?.id ?? "")).toMatchObject({
      removedLines: 0,
      keptNames: [],
    });
  });

  test("the rest of the file comes back byte for byte, with the permissions it had", async () => {
    const own = Buffer.from("NAME=caf\xe9\r\nX=\x80\n", "latin1");
    const twin = join(dir, "twin");
    for (const f of [file, twin]) {
      writeFileSync(f, own);
      if (process.platform !== "win32") chmodSync(f, 0o664);
    }
    const [t] = (await service.plant(file, ["github"])).planted;
    expect(await service.remove(t?.id ?? "")).toMatchObject({ removedLines: 1 });
    expect(readFileSync(file).equals(own)).toBe(true);
    expect(statSync(file).mode).toBe(statSync(twin).mode);
  });

  test("an exported or quoted decoy is still its own line", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    const value = read().trim().split("=")[1] ?? "";
    writeFileSync(file, `A=1\n  export GITHUB_TOKEN_BACKUP = "${value}" \r\nB='2'\n`);
    expect(await service.remove(t?.id ?? "")).toMatchObject({ removedLines: 1, keptNames: [] });
    expect(read()).toBe("A=1\nB='2'\n");
  });

  test("when the copy cannot be made the file is untouched and nothing points at a copy", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    const before = read();
    rmSync(dataDir, { recursive: true });
    const problem = (await service.remove(t?.id ?? ""))?.fileProblem;
    expect(problem).toBeDefined();
    expect(problem).not.toContain("its new content is in");
    expect(read()).toBe(before);
  });

  test("a file that cannot be changed is said, and the decoy is forgotten all the same", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    rmSync(file);
    mkdirSync(file);
    expect((await service.remove(t?.id ?? ""))?.fileProblem).toContain("not a regular file");
    expect(service.list()).toEqual([]);
  });
});

describe("start", () => {
  test("a restarted gateway finds what was planted before", async () => {
    await service.plant(file, ["github"]);
    service.stop();
    expect(findHoneytokensIn(read())).toEqual([]);
    expect(await make().start()).toBe("on");
    expect(findHoneytokensIn(read())).toHaveLength(1);
  });

  test("off, and said so, when the Vault's key is gone, replaced or unreadable", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    const key = (await vault.get(HONEYTOKEN_SALT)) ?? "";
    await vault.delete(HONEYTOKEN_SALT);
    expect(await make().start()).toBe("off");
    await vault.set(HONEYTOKEN_SALT, Buffer.alloc(32, 1).toString("base64"));
    const off = make();
    expect(await off.start()).toBe("off");
    expect(findHoneytokensIn(read())).toEqual([]);
    await expect(off.plant(join(dir, "other"), ["github"])).rejects.toThrow("detection is off");
    await vault.set(HONEYTOKEN_SALT, key);
    const get = vault.get;
    vault.get = () => Promise.reject(new Error("locked"));
    expect(await make().start()).toBe("off");
    vault.get = get;
    // Removing the decoy that cannot be looked for ends the state, and planting works again.
    const removed = await off.remove(t?.id ?? "");
    expect(removed).toMatchObject({ removedLines: 0, keptNames: [] });
    expect(removed?.fileProblem).toContain("delete GITHUB_TOKEN_BACKUP by hand");
    expect(off.detection()).toBe("none_planted");
    await off.plant(join(dir, "other"), ["github"]);
    expect(off.detection()).toBe("on");
  });
});

describe("a Vault that could not be read", () => {
  test("is read again on the next request, and nothing is lost in between", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    const id = t?.id ?? "";
    service.stop();
    const get = vault.get;
    vault.get = () => Promise.reject(new Error("locked"));
    const again = make();
    expect(await again.start()).toBe("off");
    await expect(again.plant(join(dir, "other"), ["github"])).rejects.toThrow("Unlock it");
    const call = (method: string) =>
      dispatchHoneytokenRpc(method, method === "honeytoken.remove" ? { id } : {}, "cli", {
        service: again,
        approve: async () => "approved",
      });
    await expect(call("honeytoken.remove")).rejects.toThrow("ERR_HONEYTOKEN_NOT_REMOVED");
    expect(again.list()).toHaveLength(1);
    vault.get = get;
    expect(await call("honeytoken.status")).toMatchObject({ value: { detection: "on" } });
    expect(findHoneytokensIn(read())).toHaveLength(1);
  });
});

describe("a sighting", () => {
  test("raises one open alert per place, audited each time, with one notification in ten minutes", async () => {
    const shown: string[] = [];
    const notifications = {
      show: async (title: string, body: string) => {
        shown.push(`${title} ${body}`);
        throw new Error("no notifier");
      },
    } as unknown as NotificationService;
    service.bindNotifications(notifications);
    await service.plant(file, ["github"]);
    const value = read();
    expect(caughtHoneytoken({ deep: [value] }, "ipc", "tools.call")).toBe(true);
    caughtHoneytoken(value, "ipc", "tools.call");
    caughtHoneytoken(value, "log", value);
    expect(service.openAlertCount()).toBe(2);
    const alerts = service.alerts(false);
    expect(alerts.map((a) => [a.place, a.count])).toEqual(
      expect.arrayContaining([
        ["ipc", 2],
        ["log", 1],
      ]),
    );
    const token = value.split("=")[1]?.trim() ?? "?";
    expect(JSON.stringify(alerts)).not.toContain(token);
    const audited = db
      .query<{ action_json: string }, []>(
        "SELECT action_json FROM audit_log WHERE action_type = 'honeytoken.hit'",
      )
      .all();
    expect(audited).toHaveLength(3);
    expect(JSON.stringify(audited)).not.toContain(token);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("nimbus honeytoken alerts");
    expect(shown[0]).not.toContain(token);
    expect(HONEYTOKEN_NOTIFY_EVERY_MS).toBe(600_000);

    const first = alerts[0];
    if (first === undefined) throw new Error("no alert");
    expect(service.acknowledge(first)).toBe(true);
    expect(service.openAlertCount()).toBe(1);
    expect(service.alerts(true)).toHaveLength(2);
    // After an acknowledgement the same place raises a new alert.
    caughtHoneytoken(value, first.place as "ipc", first.detail);
    expect(service.openAlertCount()).toBe(2);
  });

  test("an alert outlives its decoy", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    caughtHoneytoken(read(), "model", "m");
    expect(service.alerts(false)).toHaveLength(1);
    await service.remove(t?.id ?? "");
    expect(service.alerts(false)).toMatchObject([{ honeytokenId: t?.id, kind: "github" }]);
  });
});

describe("honeytoken.*", () => {
  const call = async (method: string, params: unknown, over: Partial<HoneytokenRpcDeps> = {}) => {
    const out = await dispatchHoneytokenRpc(method, params, "cli", {
      service,
      approve: async () => "approved",
      ...over,
    });
    return out.kind === "hit" ? out.value : "miss";
  };

  test("only the owner's CLI and desktop are served", async () => {
    for (const kind of ["mcp", "editor", "unknown"] as const) {
      await expect(
        dispatchHoneytokenRpc("honeytoken.list", {}, kind as "unknown", {
          service,
          approve: async () => "approved",
        }),
      ).rejects.toThrow("ERR_HONEYTOKEN_FORBIDDEN_CLIENT");
    }
    await Bun.sleep(0);
    expect(await call("honeytoken.nope", {})).toBe("miss");
  });

  test("plant, list, status and remove; bad parameters are refused", async () => {
    const plantedReply = await call("honeytoken.plant", { file, kinds: ["github", "github"] });
    const token = read().split("=")[1]?.trim() ?? "?";
    const list = await call("honeytoken.list", {});
    expect(list).toMatchObject({ detection: "on", honeytokens: [{ kind: "github" }] });
    expect(JSON.stringify([plantedReply, list])).not.toContain(token);
    expect(await call("honeytoken.status", undefined)).toEqual({
      detection: "on",
      planted: 1,
      openAlerts: 0,
    });
    const bad: [string, unknown, string][] = [
      ["honeytoken.plant", { file: "", kinds: ["github"] }, "absolute path"],
      ["honeytoken.plant", { file, kinds: [] }, "kinds must list"],
      ["honeytoken.plant", { file, kinds: ["gcp"] }, "kinds must list"],
      ["honeytoken.plant", { file, kinds: ["github"], value: "x" }, "unknown parameter: value"],
      ["honeytoken.plant", { file, kinds: ["github"] }, "ERR_HONEYTOKEN_NOT_PLANTED"],
      ["honeytoken.remove", {}, "id must be"],
      ["honeytoken.remove", { id: "00000000" }, "ERR_HONEYTOKEN_UNKNOWN"],
      ["honeytoken.ack", { alertId: 1.5 }, "alertId must be"],
      ["honeytoken.ack", { alertId: 9 }, "no open alert"],
      ["honeytoken.alerts", { all: 1 }, "all must be"],
      ["honeytoken.list", [], "must be an object"],
    ];
    for (const [method, params, why] of bad) {
      await expect(call(method, params)).rejects.toThrow(why);
      await Bun.sleep(0);
    }
    const id = service.list()[0]?.id;
    expect(await call("honeytoken.remove", { id })).toMatchObject({ removedLines: 1 });
  });

  test("ack ends the alert only when the owner approved", async () => {
    await service.plant(file, ["github"]);
    caughtHoneytoken(read(), "http", "POST /v1/clips");
    const [alert] = service.alerts(false);
    const asked: unknown[] = [];
    const answer = (outcome: "approved" | "not_a_person") =>
      call(
        "honeytoken.ack",
        { alertId: alert?.id },
        {
          approve: async (payload) => {
            asked.push(payload);
            return outcome;
          },
        },
      );
    expect(await answer("not_a_person")).toEqual({ acknowledged: false, reason: "not_a_person" });
    expect(service.openAlertCount()).toBe(1);
    expect(await answer("approved")).toEqual({ acknowledged: true });
    expect(service.openAlertCount()).toBe(0);
    expect(asked[0]).toMatchObject({ seen: "http: POST /v1/clips", times: 1 });
    await expect(answer("approved")).rejects.toThrow("no open alert");
  });

  test("a decoy that was used again while the owner was asked keeps its alert", async () => {
    await service.plant(file, ["github"]);
    caughtHoneytoken(read(), "http", "POST /v1/clips");
    const alertId = service.alerts(false)[0]?.id;
    const approve = async () => {
      caughtHoneytoken(read(), "http", "POST /v1/clips");
      return "approved" as const;
    };
    await expect(call("honeytoken.ack", { alertId }, { approve })).rejects.toThrow("SEEN_AGAIN");
    await Bun.sleep(0);
    expect(service.alerts(false)).toMatchObject([{ id: alertId, count: 2 }]);
  });
});
