import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explainStartFailure } from "./start-failure.ts";

function failure(message: string, more: Record<string, unknown>): Error {
  return Object.assign(new Error(message), more);
}

function halve(file: string): void {
  const db = new Database(file, { create: true });
  db.run("CREATE TABLE t (v TEXT)");
  for (let i = 0; i < 200; i++) db.run("INSERT INTO t VALUES (?)", ["y".repeat(500)]);
  db.close();
  truncateSync(file, Math.floor(statSync(file).size / 2 / 4096) * 4096);
}

const RUN = { socketPath: "/run/nimbus.sock", dataDir: join("home", "nimbus") };

describe("explainStartFailure", () => {
  test("the real error of a second listener on the same socket is a plain sentence", async () => {
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\nimbus-start-failure-${process.pid}`
        : join("/tmp", `nimbus-start-failure-${process.pid}.sock`); // cross-platform-ok
    const first = createServer();
    await new Promise<void>((resolve) => first.listen(path, resolve));
    try {
      const err = await new Promise<Error>((resolve) => {
        createServer().once("error", resolve).listen(path);
      });
      const said = explainStartFailure(err, { socketPath: path, dataDir: "data" });
      expect(said).toBeString();
      expect(said).toContain("already running");
      expect(said).toContain("nimbus status");
    } finally {
      await new Promise((resolve) => first.close(resolve));
    }
  });

  test("the refusal of a live unix socket, which names the path in its text, is one too", () => {
    const err = failure("another process is listening on /run/nimbus.sock", { code: "EADDRINUSE" });
    expect(explainStartFailure(err, RUN)).toContain("already running");
  });

  test.each([
    ["not a database at all", (file: string) => writeFileSync(file, "x".repeat(8192))],
    ["cut in half", halve],
  ])("a database file that is %s names the snapshots and the restore command", (_what, damage) => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-damaged-"));
    try {
      const file = join(dir, "nimbus.db");
      damage(file);
      let real: unknown;
      try {
        const db = new Database(file);
        try {
          db.run("PRAGMA journal_mode = WAL");
          db.query("SELECT count(*) FROM t").get();
        } finally {
          db.close();
        }
      } catch (e) {
        real = e;
      }
      // As the gateway's platform setup wraps it.
      const wrapped = failure(`Failed to initialize platform services. Cause: ${String(real)}`, {});
      const said = explainStartFailure(wrapped, RUN);
      expect(said).toStartWith(
        `The index database ${join("home", "nimbus", "nimbus.db")} is damaged (`,
      );
      expect(said).toContain(join("home", "nimbus", "snapshots"));
      expect(said).toContain(join("home", "nimbus", "backups"));
      expect(said).toContain("nimbus db restore <file> --yes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("another port in use, another error and a thrown value stay as they are", () => {
    const port = failure("listen EADDRINUSE: address already in use 127.0.0.1:7475", {
      code: "EADDRINUSE",
      address: "127.0.0.1",
    });
    const other = failure("disk full", { code: "ENOSPC" });
    expect(explainStartFailure(port, RUN)).toBe(port);
    expect(explainStartFailure(other, RUN)).toBe(other);
    expect(explainStartFailure("boom", RUN)).toBe("boom");
  });
});
