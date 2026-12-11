/**
 * Phase 9 slice 3e: the Linux desktop AppImage writes `~/.local/bin/nimbus` as an `sh` wrapper
 * (`appimage_link.rs`), and `install.sh` refuses to install over it, as it refuses over the macOS
 * app's links. The marker it matches is held equal to the app's here.
 *
 * Every case runs in a temp HOME (`sh-fixture.ts`); nothing touches the real `~/.local/bin`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DESKTOP_MESSAGE,
  INSTALL_SH,
  installerEnv,
  makeShFixture,
  removeShFixtures,
  runSh,
  SH_TEST_TIMEOUT_MS,
  type ShFixture,
} from "./sh-fixture.ts";

const APPIMAGE_LINK_RS = join("packages", "ui", "src-tauri", "src", "appimage_link.rs");
const isWindows = process.platform === "win32";

afterAll(removeShFixtures);

function rustMarker(): string {
  const m = /pub const WRAPPER_MARKER: &str = "([^"]+)";/.exec(
    readFileSync(APPIMAGE_LINK_RS, "utf8"),
  );
  if (m?.[1] === undefined) throw new Error(`no WRAPPER_MARKER in ${APPIMAGE_LINK_RS}`);
  return m[1];
}

function shMarker(): string {
  const m = /^APPIMAGE_WRAPPER_MARKER="([^"]+)"$/m.exec(readFileSync(INSTALL_SH, "utf8"));
  if (m?.[1] === undefined) throw new Error(`no APPIMAGE_WRAPPER_MARKER in ${INSTALL_SH}`);
  return m[1];
}

const MISSING_APP_HINT = "  (it points to a missing app; remove it to continue)";

/** `path` as one `sh` single-quoted word, as `appimage_link.rs` writes it. */
function shQuote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** A wrapper as the app writes it, with `marker` as its second line, running `appImage`. */
function wrapper(marker: string, appImage = "/nonexistent/Nimbus.AppImage"): string {
  return `#!/bin/sh\n${marker}\n# version: 99.0.0\nAPPIMAGE_PATH=${shQuote(appImage)}\nexec "$APPIMAGE_PATH" --cli "$@"\n`;
}

async function writeNimbus(f: ShFixture, text: string): Promise<string> {
  await mkdir(f.localBin, { recursive: true });
  const file = join(f.localBin, "nimbus");
  await writeFile(file, text, { mode: 0o755 });
  return file;
}

function install(f: ShFixture) {
  return runSh(join(f.stage, "install.sh"), ["--yes", "--local"], installerEnv(f));
}

describe("the AppImage wrapper marker", () => {
  test("install.sh matches the marker the app writes", () => {
    expect(shMarker()).toBe(rustMarker());
  });
});

describe.skipIf(isWindows)("install.sh and the AppImage wrapper", () => {
  test(
    "install.sh refuses over the wrapper and leaves it as it was",
    async () => {
      const f = await makeShFixture(true);
      const text = wrapper(rustMarker());
      const file = await writeNimbus(f, text);
      const r = install(f);
      expect(r.stderr).toContain(`${DESKTOP_MESSAGE}\n  Found: ${file}\n`);
      expect(r.exitCode).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(text);
    },
    SH_TEST_TIMEOUT_MS,
  );

  test(
    "a wrapper whose AppImage is gone says to remove it; one whose AppImage exists does not",
    async () => {
      const gone = await makeShFixture(true);
      await writeNimbus(gone, wrapper(rustMarker()));
      const g = install(gone);
      expect(g.stderr).toContain(MISSING_APP_HINT);
      expect(g.exitCode).toBe(1);

      // A path with a quote, read back through the wrapper's escaping.
      const present = await makeShFixture(true);
      const appImage = join(present.home, "it's Nimbus.AppImage");
      await writeFile(appImage, "appimage");
      await writeNimbus(present, wrapper(rustMarker(), appImage));
      const p = install(present);
      expect(p.stderr).toContain(DESKTOP_MESSAGE);
      expect(p.stderr).not.toContain(MISSING_APP_HINT);
      expect(p.exitCode).toBe(1);
    },
    SH_TEST_TIMEOUT_MS,
  );

  test(
    "a script that only mentions the marker on another line is not the wrapper",
    async () => {
      const f = await makeShFixture(true);
      await writeNimbus(f, `#!/bin/sh\n# mine\n${rustMarker()}\n`);
      const r = install(f);
      expect(r.stderr).not.toContain(DESKTOP_MESSAGE);
      expect(r.exitCode).toBe(0);
    },
    SH_TEST_TIMEOUT_MS,
  );
});
