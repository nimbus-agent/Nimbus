import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PENDING_RESTORE_NAME } from "../../commands/data-import-index.ts";
import { openGatewaySqlite } from "./index-boot.ts";
import { applyPendingIndexRestore, IndexRestoreUnrecoveredError } from "./index-restore.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function dataDir(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-index-restore-"));
  dirs.push(d);
  return d;
}

describe("the pending index restore at boot", () => {
  it("openGatewaySqlite opens the staged index, not the one it replaced", () => {
    const dir = dataDir();
    const first = openGatewaySqlite(dir, []);
    first.db.run(`INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
      VALUES ('live-1', 'github', 'test', 'e1', 'live', 1, 1, 0)`);
    // The staged copy holds one item; the live index is then emptied.
    first.db.run("VACUUM INTO ?", [join(dir, PENDING_RESTORE_NAME)]);
    first.db.run("DELETE FROM item");
    first.db.close();

    const infos: string[] = [];
    const logger = { info: (m: string) => infos.push(m), error: () => undefined };
    const second = openGatewaySqlite(dir, [], logger);
    try {
      expect(second.db.query("SELECT id FROM item").all()).toEqual([{ id: "live-1" }]);
    } finally {
      second.db.close();
    }
    expect(existsSync(join(dir, PENDING_RESTORE_NAME))).toBe(false);
    expect(infos.join("\n")).toContain("index restored from a backup");
    expect(readdirSync(join(dir, "backups")).some((f) => f.startsWith("nimbus-pre-restore-"))).toBe(
      true,
    );
  });

  it("does nothing when no restore is staged", () => {
    expect(applyPendingIndexRestore(dataDir()).kind).toBe("none");
  });

  const NOW = new Date("2026-12-12T10:00:00.000Z");
  const asideName = "nimbus-pre-restore-2026-12-12T10-00-00.000Z.db";

  it("moves the current index and its WAL and SHM aside before swapping", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "nimbus.db"), "live");
    writeFileSync(join(dir, "nimbus.db-wal"), "wal");
    writeFileSync(join(dir, "nimbus.db-shm"), "shm");
    writeFileSync(join(dir, PENDING_RESTORE_NAME), "restored");

    const out = applyPendingIndexRestore(dir, NOW);
    expect(out).toEqual({ kind: "applied", previousIndex: join(dir, "backups", asideName) });
    expect(readFileSync(join(dir, "nimbus.db"), "utf8")).toBe("restored");
    expect(existsSync(join(dir, "nimbus.db-wal"))).toBe(false);
    expect(existsSync(join(dir, "nimbus.db-shm"))).toBe(false);
    expect(readFileSync(join(dir, "backups", `${asideName}-wal`), "utf8")).toBe("wal");
    expect(existsSync(join(dir, PENDING_RESTORE_NAME))).toBe(false);
  });

  it("puts the current index back and keeps the staged file when a rename fails", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "nimbus.db"), "live");
    writeFileSync(join(dir, "nimbus.db-wal"), "wal");
    writeFileSync(join(dir, PENDING_RESTORE_NAME), "restored");
    // A non-empty directory where the WAL must go makes the second rename fail, after the
    // index itself has already moved aside.
    mkdirSync(join(dir, "backups", `${asideName}-wal`), { recursive: true });
    writeFileSync(join(dir, "backups", `${asideName}-wal`, "blocker"), "x");

    const out = applyPendingIndexRestore(dir, NOW);
    expect(out.kind).toBe("kept-current");
    expect(readFileSync(join(dir, "nimbus.db"), "utf8")).toBe("live");
    expect(readFileSync(join(dir, "nimbus.db-wal"), "utf8")).toBe("wal");
    expect(existsSync(join(dir, PENDING_RESTORE_NAME))).toBe(true);
  });

  it("moves a hot rollback journal aside with the index it belongs to", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "nimbus.db"), "live");
    writeFileSync(join(dir, "nimbus.db-journal"), "journal");
    writeFileSync(join(dir, PENDING_RESTORE_NAME), "restored");

    expect(applyPendingIndexRestore(dir, NOW).kind).toBe("applied");
    expect(existsSync(join(dir, "nimbus.db-journal"))).toBe(false);
    expect(readFileSync(join(dir, "backups", `${asideName}-journal`), "utf8")).toBe("journal");
  });

  it("refuses to start when the current index cannot be put back, naming where it is", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "nimbus.db"), "live");
    writeFileSync(join(dir, PENDING_RESTORE_NAME), "restored");
    const aside = join(dir, "backups", asideName);
    // The index moves aside, the swap fails, and so does moving the index back.
    const rename = (from: string, to: string): void => {
      if (from === join(dir, "nimbus.db") && to === aside) {
        renameSync(from, to);
        return;
      }
      throw new Error(`EBUSY ${from}`);
    };

    let thrown: unknown;
    try {
      applyPendingIndexRestore(dir, NOW, rename);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(IndexRestoreUnrecoveredError);
    expect(String(thrown)).toContain(`${aside} -> ${join(dir, "nimbus.db")}`);
    expect(readFileSync(aside, "utf8")).toBe("live");
    expect(existsSync(join(dir, PENDING_RESTORE_NAME))).toBe(true);
  });
});
