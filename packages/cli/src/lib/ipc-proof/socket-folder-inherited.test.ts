/**
 * IPC secrets S5: every CLI gateway connection is a `ProvingIpcClient`, which extends
 * `@nimbus-dev/client`'s `IPCClient`; from client 0.22 that class checks the private socket folder
 * before each Unix dial. This pins that the CLI really inherits the check, so a pin regression or
 * an override of the dial would turn it red.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createIpcClient } from "../rpc-timeouts.ts";

describe.skipIf(process.platform === "win32")(
  "the CLI inherits the private socket folder check",
  () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-cli-inherit-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const euid = process.geteuid?.() ?? 0;

    test("a CLI connection refuses a socket in a nimbus-<euid> folder another user could write", async () => {
      const dir = join(root, `nimbus-${euid}`);
      mkdirSync(dir);
      chmodSync(dir, 0o755);
      const err = await createIpcClient(join(dir, "nimbus-gateway.sock"))
        .connect()
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("SocketDirUnsafeError");
      expect(String(err)).toContain("(mode 755)");
    });
  },
);
