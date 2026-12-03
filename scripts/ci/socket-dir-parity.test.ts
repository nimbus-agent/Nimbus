/**
 * IPC secrets S5: the private socket folder is derived four times — the gateway
 * (`platform/socket-dir.ts`), the CLI (`lib/socket-dir.ts`), the desktop bridge (Rust,
 * `gateway_endpoint.rs`) and `@nimbus-dev/client` (`src/socket-dir.ts`). A gateway listening in one
 * folder and a client dialling another is the failure this table prevents; the Rust tests carry
 * every expected path verbatim. The `@nimbus-dev/client` copy is held to the CLI's by
 * `packages/cli/src/lib/client-socket-dir-parity.test.ts` (the package installs under the CLI).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as cli from "../../packages/cli/src/lib/socket-dir.ts";
import * as gw from "../../packages/gateway/src/platform/socket-dir.ts";

type Row = {
  platform: "linux" | "darwin";
  env: Record<string, string>;
  euid: number;
  tmp: string;
  dir: string;
};

/** Default socket folders. */
const DEFAULT_DIR_ROWS: readonly Row[] = [
  { platform: "linux", env: {}, euid: 1000, tmp: "/tmp", dir: "/tmp/nimbus-1000" },
  {
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "" },
    euid: 1000,
    tmp: "/var/tmp",
    dir: "/var/tmp/nimbus-1000",
  },
  {
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    euid: 1000,
    tmp: "/tmp",
    dir: "/run/user/1000",
  },
  { platform: "darwin", env: {}, euid: 501, tmp: "/var/x", dir: "/tmp/nimbus-501" },
  { platform: "darwin", env: { TMPDIR: "" }, euid: 501, tmp: "/var/x", dir: "/tmp/nimbus-501" },
  {
    platform: "darwin",
    env: { TMPDIR: "/var/folders/ab/T/" },
    euid: 501,
    tmp: "/var/x",
    dir: "/var/folders/ab/T/",
  },
];

/** Which socket paths are checked: a folder named exactly `nimbus-<euid>` (`undefined`: not checked). */
const CHECKED_ROWS: readonly ["linux" | "darwin", string, number, string | undefined][] = [
  ["linux", "/tmp/nimbus-1000/nimbus-gateway.sock", 1000, "/tmp/nimbus-1000"],
  ["linux", "/var/tmp/nimbus-1000/nimbus-gateway.sock", 1000, "/var/tmp/nimbus-1000"],
  ["linux", "/home/u/nimbus-1000/x.sock", 1000, "/home/u/nimbus-1000"],
  ["linux", "/run/user/1000/nimbus-gateway.sock", 1000, undefined],
  ["linux", "/tmp/nimbus-1000/./x.sock", 1000, "/tmp/nimbus-1000"],
  ["linux", "/tmp/nimbus-1000/../nimbus-1000/x.sock", 1000, "/tmp/nimbus-1000"],
  ["linux", "/tmp/nimbus-1000/nimbus-gateway-demo-abc123.sock", 1000, "/tmp/nimbus-1000"],
  ["linux", "/tmp/nimbus-1001/x.sock", 1000, undefined],
  ["linux", "/tmp/nimbus-10000/x.sock", 1000, undefined],
  ["linux", "/tmp/NIMBUS-1000/x.sock", 1000, undefined],
  ["darwin", "/tmp/nimbus-501/nimbus-gateway.sock", 501, "/tmp/nimbus-501"],
  ["darwin", "/private/tmp/nimbus-501/x.sock", 501, "/private/tmp/nimbus-501"],
  ["darwin", "/var/folders/ab/T/nimbus-gateway.sock", 501, undefined],
  ["darwin", "/tmp/NIMBUS-501/x.sock", 501, "/tmp/NIMBUS-501"],
];

const get =
  (o: Record<string, string>) =>
  (k: string): string | undefined =>
    o[k];

describe("socket folder parity (gateway, CLI)", () => {
  test("every default-folder row", () => {
    for (const r of DEFAULT_DIR_ROWS) {
      const label = JSON.stringify(r);
      expect(gw.defaultPosixSocketDir(r.platform, get(r.env), r.euid, r.tmp), label).toBe(r.dir);
      expect(cli.defaultPosixSocketDir(r.platform, get(r.env), r.euid, r.tmp), label).toBe(r.dir);
    }
  });

  test("every checked-folder row", () => {
    for (const [platform, path, euid, dir] of CHECKED_ROWS) {
      expect(gw.privateSocketDirFor(path, platform, euid), path).toBe(dir);
      expect(cli.privateSocketDirFor(path, platform, euid), path).toBe(dir);
    }
  });
});

describe("socket folder parity (desktop bridge, Rust)", () => {
  const src = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "src");
  const tests = ["gateway_endpoint_tests.rs", "gateway_endpoint_socket_dir_tests.rs"]
    .map((f) => readFileSync(join(src, f), "utf8"))
    .join("\n");

  test("the bridge's tests carry every expected folder and checked path", () => {
    for (const r of DEFAULT_DIR_ROWS) expect(tests, r.dir).toContain(`"${r.dir}"`);
    for (const [, path, , dir] of CHECKED_ROWS) {
      expect(tests, path).toContain(`"${path}"`);
      if (dir !== undefined) expect(tests, dir).toContain(`"${dir}"`);
    }
  });
});
