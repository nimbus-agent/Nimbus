/**
 * IPC secrets S5: `@nimbus-dev/client` carries its own copy of the socket-folder rules, and that
 * copy runs the dial-time check every CLI connection inherits. This holds it equal to the CLI's
 * copy (`lib/socket-dir.ts`), which `scripts/ci/socket-dir-parity.test.ts` holds to the gateway's
 * and the desktop bridge's.
 */
import { describe, expect, test } from "bun:test";

import * as client from "@nimbus-dev/client";

import * as cli from "./socket-dir.ts";

const get =
  (o: Record<string, string>) =>
  (k: string): string | undefined =>
    o[k];

const ENVS: readonly Record<string, string>[] = [
  {},
  { XDG_RUNTIME_DIR: "" },
  { XDG_RUNTIME_DIR: "/run/user/1000" },
  { TMPDIR: "" },
  { TMPDIR: "/var/folders/ab/T/" },
];

const PATHS = [
  "/tmp/nimbus-1000/nimbus-gateway.sock",
  "/var/tmp/nimbus-1000/nimbus-gateway.sock",
  "/home/u/nimbus-1000/x.sock",
  "/run/user/1000/nimbus-gateway.sock",
  "/tmp/nimbus-1000/./x.sock",
  "/tmp/nimbus-1000/../nimbus-1000/x.sock",
  "/tmp/nimbus-1000/nimbus-gateway-demo-abc123.sock",
  "/tmp/nimbus-1001/x.sock",
  "/tmp/nimbus-10000/x.sock",
  "/tmp/NIMBUS-1000/x.sock",
  "/private/tmp/nimbus-1000/x.sock",
];

describe("socket folder parity (@nimbus-dev/client vs the CLI)", () => {
  test("default socket folders agree", () => {
    for (const platform of ["linux", "darwin"] as const) {
      for (const env of ENVS) {
        expect(client.defaultPosixSocketDir(platform, get(env), 1000, "/tmp")).toBe(
          cli.defaultPosixSocketDir(platform, get(env), 1000, "/tmp"),
        );
      }
    }
  });

  test("which socket paths are checked agrees", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      for (const path of PATHS) {
        expect(client.privateSocketDirFor(path, platform, 1000), `${platform} ${path}`).toBe(
          cli.privateSocketDirFor(path, platform, 1000),
        );
      }
    }
  });
});
