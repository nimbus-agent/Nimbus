import { afterEach, describe, expect, test } from "bun:test";
import type { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { type DesktopHost, desktopLaunchFor, NO_DESKTOP_APP, runDesktop } from "./desktop.ts";

function host(
  platform: NodeJS.Platform,
  execPath: string,
  present: string[],
  env: Record<string, string | undefined> = {},
  spawn?: DesktopHost["spawn"],
): DesktopHost {
  return {
    platform,
    execPath,
    env,
    exists: (p) => present.includes(p),
    spawn:
      spawn ??
      ((() => {
        throw new Error("unexpected spawn");
      }) as unknown as typeof nodeSpawn),
  };
}

/** A spawn that records its call and then emits `event` on the child. */
function fakeSpawn(event: "spawn" | "error") {
  const calls: Array<{ command: string; args: string[]; opts: unknown }> = [];
  let unrefs = 0;
  const spawn = ((command: string, args: string[], opts: unknown) => {
    calls.push({ command, args, opts });
    const child = Object.assign(new EventEmitter(), { unref: () => void unrefs++ });
    queueMicrotask(() =>
      event === "spawn" ? child.emit("spawn") : child.emit("error", new Error("ENOENT")),
    );
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls, unrefs: () => unrefs };
}

describe("desktopLaunchFor", () => {
  test("Windows: the app beside this CLI comes first", () => {
    const beside = String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus-desktop.exe`;
    expect(
      desktopLaunchFor(
        host("win32", String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus.exe`, [beside], {
          LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local`,
        }),
      ),
    ).toEqual({ command: beside, args: [] });
  });

  test("Windows: a CLI installed elsewhere finds the app's install folder", () => {
    const installed = String.raw`C:\L\Programs\Nimbus\nimbus-desktop.exe`;
    expect(
      desktopLaunchFor(
        host("win32", String.raw`C:\tools\nimbus.exe`, [installed], {
          LOCALAPPDATA: String.raw`C:\L`,
        }),
      ),
    ).toEqual({ command: installed, args: [] });
  });

  test("Windows: no LOCALAPPDATA and nothing beside the CLI is no app", () => {
    expect(desktopLaunchFor(host("win32", String.raw`C:\tools\nimbus.exe`, []))).toBeNull();
  });

  test("macOS: the CLI inside Nimbus.app opens that bundle through Launch Services", () => {
    const exec = "/Users/u/Apps/Nimbus.app/Contents/MacOS/nimbus";
    expect(
      desktopLaunchFor(
        host("darwin", exec, ["/Users/u/Apps/Nimbus.app/Contents/MacOS/nimbus-desktop"]),
      ),
    ).toEqual({ command: "/usr/bin/open", args: ["/Users/u/Apps/Nimbus.app"] });
  });

  test("macOS: a headless CLI finds /Applications/Nimbus.app", () => {
    expect(
      desktopLaunchFor(
        host("darwin", "/usr/local/bin/nimbus", [
          "/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop",
        ]),
      ),
    ).toEqual({ command: "/usr/bin/open", args: ["/Applications/Nimbus.app"] });
  });

  test("macOS: a folder named like a bundle but without the app is no app", () => {
    expect(desktopLaunchFor(host("darwin", "/x/Nimbus.app/Contents/MacOS/nimbus", []))).toBeNull();
  });

  test("Linux: an AppImage starts through itself, not its mounted binary", () => {
    const appImage = "/home/u/Nimbus.AppImage";
    expect(
      desktopLaunchFor(
        host(
          "linux",
          "/tmp/.mount_x/usr/bin/nimbus",
          [appImage, "/tmp/.mount_x/usr/bin/nimbus-desktop"],
          {
            APPIMAGE: appImage,
          },
        ),
      ),
    ).toEqual({ command: appImage, args: [] });
  });

  test("Linux: the deb/rpm app in /usr/bin", () => {
    expect(desktopLaunchFor(host("linux", "/usr/bin/nimbus", ["/usr/bin/nimbus-desktop"]))).toEqual(
      {
        command: "/usr/bin/nimbus-desktop",
        args: [],
      },
    );
    expect(
      desktopLaunchFor(host("linux", "/opt/nimbus/nimbus", ["/usr/bin/nimbus-desktop"])),
    ).toEqual({
      command: "/usr/bin/nimbus-desktop",
      args: [],
    });
  });

  test("Linux: a headless install with no app is no app", () => {
    expect(desktopLaunchFor(host("linux", "/usr/local/bin/nimbus", []))).toBeNull();
  });
});

describe("runDesktop", () => {
  const saved = { log: console.log, error: console.error };
  let out: string[] = [];
  let err: string[] = [];
  function capture() {
    out = [];
    err = [];
    console.log = (m: string) => void out.push(m);
    console.error = (m: string) => void err.push(m);
  }
  afterEach(() => {
    console.log = saved.log;
    console.error = saved.error;
    process.exitCode = 0;
  });

  test("starts the app detached and lets it outlive the CLI", async () => {
    const s = fakeSpawn("spawn");
    capture();
    await runDesktop(
      [],
      host("linux", "/usr/bin/nimbus", ["/usr/bin/nimbus-desktop"], {}, s.spawn),
    );
    expect(s.calls).toEqual([
      { command: "/usr/bin/nimbus-desktop", args: [], opts: { detached: true, stdio: "ignore" } },
    ]);
    expect(s.unrefs()).toBe(1);
    expect(out).toEqual(["Opened the Nimbus desktop app."]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("no app: says so, exits 1, starts nothing", async () => {
    capture();
    await runDesktop([], host("linux", "/usr/local/bin/nimbus", []));
    expect(err).toEqual([NO_DESKTOP_APP]);
    expect(process.exitCode).toBe(1);
  });

  test("an app that cannot start exits 1 with the reason", async () => {
    const s = fakeSpawn("error");
    capture();
    await runDesktop(
      [],
      host("linux", "/usr/bin/nimbus", ["/usr/bin/nimbus-desktop"], {}, s.spawn),
    );
    expect(err[0]).toContain("Could not open the Nimbus desktop app: ENOENT");
    expect(process.exitCode).toBe(1);
  });

  test("--help prints usage; an unknown argument exits 2", async () => {
    capture();
    await runDesktop(["--help"], host("linux", "/x", []));
    expect(out[0]).toStartWith("Usage: nimbus desktop");
    await runDesktop(["--now"], host("linux", "/x", []));
    expect(err[0]).toStartWith("Unknown argument: --now");
    expect(process.exitCode).toBe(2);
  });
});
