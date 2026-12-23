import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { dispatchHoneytokenRpc } from "../ipc/honeytoken-rpc.ts";
import { createMockVault } from "../vault/mock.ts";
import { findHoneytokensIn } from "./match.ts";
import { HoneytokenService } from "./service.ts";

let dir: string;
let file: string;
let db: Database;
let vault: ReturnType<typeof createMockVault>;
let service: HoneytokenService;

const make = (over: object = {}): HoneytokenService =>
  new HoneytokenService({ db, vault, dataDir: join(dir, "data"), git: async () => 1, ...over });
const read = (): string => readFileSync(file, "utf8");

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-honeytoken-vault-")));
  mkdirSync(join(dir, "data"));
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

  test("is read again by itself, with nobody asking", async () => {
    await service.plant(file, ["github"]);
    service.stop();
    const get = vault.get;
    let reads = 0;
    vault.get = (key) => {
      reads += 1;
      return reads < 3 ? Promise.reject(new Error("locked")) : get.call(vault, key);
    };
    const again = make({ retryMs: 1 });
    expect(await again.start()).toBe("off");
    for (let i = 0; i < 200 && again.detection() !== "on"; i += 1) await Bun.sleep(5);
    expect(reads).toBe(3);
    expect(findHoneytokensIn(read())).toHaveLength(1);
    again.stop();
  });

  test("two removals at once wait for the same read, and neither forgets a decoy", async () => {
    const [t] = (await service.plant(file, ["github"])).planted;
    const id = t?.id ?? "";
    service.stop();
    const get = vault.get;
    vault.get = () => Promise.reject(new Error("locked"));
    const again = make();
    await again.start();
    const held = Promise.withResolvers<null>();
    let reads = 0;
    vault.get = () => {
      reads += 1;
      return held.promise;
    };
    const both = Promise.allSettled([again.remove(id), again.remove(id)]);
    await Bun.sleep(1);
    held.reject(new Error("locked"));
    expect((await both).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(reads).toBe(1);
    expect(again.list()).toHaveLength(1);
    vault.get = get;
    expect(await again.remove(id)).toMatchObject({ removedLines: 1 });
    again.stop();
  });
});
