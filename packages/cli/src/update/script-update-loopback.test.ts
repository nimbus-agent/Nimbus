import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InstallShape } from "./install-shape.ts";
import { sha256Hex, sha256sumsSignedDigest } from "./release-signature.ts";
import { runInherited, runScriptUpdate } from "./script-update.ts";

/**
 * Phase 9 slice 7b, end to end on loopback: a real HTTP server, the real fetch, the real
 * `runInherited`, and a real (tiny) install script for this OS. The script only writes a marker
 * file, so the test proves the verified script RUNS, with the verified checksums file, and that a
 * script the signed SHA256SUMS does not cover never runs.
 */

const TAG = "v12.7.0";
const isWin = process.platform === "win32";
const SCRIPT_NAME = isWin ? "install.ps1" : "install.sh";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ format: "der", type: "spki" });
const PUB = Buffer.from(der.subarray(der.length - 32)).toString("base64");

function scriptBody(marker: string): string {
  // The marker records the arguments, so the test sees -ChecksumsFile / --checksums-file arrive.
  return isWin
    ? `param([string]$FromRelease, [switch]$Yes, [string]$ChecksumsFile)\r\n` +
        `Set-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value "$FromRelease|$ChecksumsFile|$(Test-Path -LiteralPath $ChecksumsFile)"\r\n`
    : `#!/bin/sh\nprintf '%s|%s|%s\\n' "$2" "$5" "$(test -f "$5" && echo True)" > '${marker}'\n`;
}

let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-update-e2e-"));
});
afterEach(() => {
  server?.stop(true);
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function serve(served: string, signedFor: string): string {
  const sums = new TextEncoder().encode(
    `${sha256Hex(new TextEncoder().encode(signedFor))}  ${SCRIPT_NAME}\n`,
  );
  const sig = sign(null, sha256sumsSignedDigest(TAG, sums), privateKey).toString("base64");
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/o/r/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${server?.port}/o/r/releases/tag/${TAG}` },
        });
      }
      const files: Record<string, string | Uint8Array> = {
        SHA256SUMS: sums,
        "SHA256SUMS.sig": sig,
        [SCRIPT_NAME]: served,
      };
      const name = path.startsWith(`/o/r/releases/download/${TAG}/`) ? path.split("/").pop() : "";
      const body = name ? files[name] : undefined;
      return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
    },
  });
  return `http://127.0.0.1:${server.port}/o/r`;
}

function shape(): InstallShape {
  return isWin
    ? {
        platform: "win32",
        execPath: join(dir, "Programs", "Nimbus", "bin", "nimbus.exe"),
        appImage: undefined,
        home: dir,
        localAppData: dir,
      }
    : {
        platform: process.platform,
        execPath: join(dir, ".local", "bin", "nimbus"),
        appImage: undefined,
        home: dir,
        localAppData: undefined,
      };
}

async function update(base: string): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runScriptUpdate({
    shape: shape(),
    currentVersion: "12.6.0",
    source: { base, fetch: (url, init) => fetch(url, init), allowHttpLoopback: true },
    publicKey: PUB,
    gateway: { runningPid: async () => undefined, stop: async () => true, isAlive: () => false },
    run: runInherited,
    confirm: async () => true,
    log: (l) => lines.push(l),
  });
  return { code, lines };
}

test("downloads, verifies and runs the release's script with the verified checksums", async () => {
  const marker = join(dir, "ran.txt");
  const body = scriptBody(marker);
  const { code, lines } = await update(serve(body, body));
  expect(lines.join("\n")).toContain("Updated to 12.7.0.");
  expect(code).toBe(0);
  const [version, sumsPath, existed] = readFileSync(marker, "utf8").trim().split("|");
  expect(version).toBe("12.7.0");
  expect(sumsPath?.endsWith("SHA256SUMS")).toBe(true);
  expect(existed).toBe("True");
}, 60_000);

test("a script that the signed SHA256SUMS does not cover never runs", async () => {
  const marker = join(dir, "ran.txt");
  const { code, lines } = await update(serve(scriptBody(marker), "something else"));
  expect(code).toBe(1);
  expect(lines.join("\n")).toContain("does not match");
  expect(existsSync(marker)).toBe(false);
}, 60_000);
