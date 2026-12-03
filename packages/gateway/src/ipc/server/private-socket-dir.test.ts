/**
 * IPC secrets S5: the server creates and checks the private socket folder before it binds, when
 * its listen path's folder is named `nimbus-<euid>` (`platform/socket-dir.ts`), on Linux and macOS
 * alike. POSIX only: Windows listens on a named pipe.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SocketDirUnsafeError } from "../../platform/socket-dir.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function setup(): { tmp: string; dir: string; listenPath: string; server: IPCServer } {
  const tmp = mkdtempSync(join(tmpdir(), "nimbus-s5-srv-"));
  roots.push(tmp);
  const dir = join(tmp, `nimbus-${process.geteuid?.() ?? 0}`);
  const listenPath = join(dir, "nimbus-gateway.sock");
  const server = createIpcServer({
    listenPath,
    vault: createMockVault(),
    version: "0.0.0-test",
    dataDir: join(tmp, "data"),
    proofLog: () => {},
  });
  servers.push(server);
  return { tmp, dir, listenPath, server };
}

describe.skipIf(process.platform === "win32")("the private socket folder at listen (S5)", () => {
  test("a missing folder is created 0700 and the server binds inside it", async () => {
    const { dir, listenPath, server } = setup();
    await server.start();
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(existsSync(listenPath)).toBe(true);
  });

  test("a restart after a crash (our 0700 folder, a stale socket file) binds", async () => {
    const { dir, listenPath, server } = setup();
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(listenPath, "");
    await server.start();
    expect(lstatSync(listenPath).isSocket()).toBe(true);
  });

  test("a folder someone else could write is refused, and no socket is created", async () => {
    const { dir, listenPath, server } = setup();
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const err = await server.start().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SocketDirUnsafeError);
    expect(String(err)).toContain("(mode 755)");
    expect(existsSync(listenPath)).toBe(false);
    expect(lstatSync(dir).mode & 0o777).toBe(0o755);
  });
});
