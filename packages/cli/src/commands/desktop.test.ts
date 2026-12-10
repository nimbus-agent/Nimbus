import { afterEach, describe, expect, test } from "bun:test";
import type { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { type DesktopHost, desktopLaunchFor, NO_DESKTOP_APP, runDesktop } from "./desktop.ts";

const W = String.raw`C:\Users\u\AppData\Local`;
const W_APP = String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus-desktop.exe`;

function host(
  platform: NodeJS.Platform,
  execPath: string,
  files: string[],
  env: Record<string, string | undefined> = {},
  spawn?: DesktopHost["spawn"],
): DesktopHost {
  return {
    platform,
    execPath,
    env,
    isFile: (p) => files.includes(p),
    spawn:
      spawn ??
      ((() => {
        throw new Error("unexpected spawn");
      }) as unknown as typeof nodeSpawn),
  };
}

const direct = (command: string) => ({ command, args: [], waitForExit: false });
const opened = (app: string) => ({ command: "/usr/bin/open", args: [app], waitForExit: true });

/** A spawn that records its call, then emits `spawn` or `error`, then `close` with `code`. */
function fakeSpawn(event: "spawn" | "error", code = 0) {
  const calls: Array<{ command: string; args: string[]; opts: unknown }> = [];
  let unrefs = 0;
  const spawn = ((command: string, args: string[], opts: unknown) => {
    calls.push({ command, args, opts });
    const child = Object.assign(new EventEmitter(), {
      unref: () => {
        unrefs++;
      },
    });
    queueMicrotask(() => {
      if (event === "error") {
        child.emit("error", new Error("ENOENT"));
        return;
      }
      child.emit("spawn");
      child.emit("close", code);
    });
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls, unrefs: () => unrefs };
}

describe("desktopLaunchFor — Windows", () => {
  test("the app beside this CLI comes first", () => {
    const exec = String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\nimbus.exe`;
    expect(desktopLaunchFor(host("win32", exec, [W_APP], { LOCALAPPDATA: W }))).toEqual(
      direct(W_APP),
    );
  });

  test("a CLI installed elsewhere finds the app's install folder", () => {
    expect(
      desktopLaunchFor(
        host("win32", String.raw`C:\tools\nimbus.exe`, [W_APP], { LOCALAPPDATA: W }),
      ),
    ).toEqual(direct(W_APP));
  });

  test("a relative LOCALAPPDATA is ignored", () => {
    const planted = String.raw`Programs\Nimbus\nimbus-desktop.exe`;
    expect(
      desktopLaunchFor(
        host("win32", String.raw`C:\tools\nimbus.exe`, [planted], { LOCALAPPDATA: "." }),
      ),
    ).toBeNull();
  });

  test("nothing installed is no app", () => {
    expect(desktopLaunchFor(host("win32", String.raw`C:\tools\nimbus.exe`, []))).toBeNull();
  });
});

describe("desktopLaunchFor — macOS", () => {
  test("the CLI inside Nimbus.app opens that bundle through Launch Services", () => {
    const exec = "/Users/u/Apps/Nimbus.app/Contents/MacOS/nimbus";
    expect(
      desktopLaunchFor(
        host("darwin", exec, ["/Users/u/Apps/Nimbus.app/Contents/MacOS/nimbus-desktop"]),
      ),
    ).toEqual(opened("/Users/u/Apps/Nimbus.app"));
  });

  test("a headless CLI finds /Applications, then ~/Applications", () => {
    expect(
      desktopLaunchFor(
        host("darwin", "/usr/local/bin/nimbus", [
          "/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop",
        ]),
      ),
    ).toEqual(opened("/Applications/Nimbus.app"));
    expect(
      desktopLaunchFor(
        host(
          "darwin",
          "/usr/local/bin/nimbus",
          ["/Users/u/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop"],
          { HOME: "/Users/u" },
        ),
      ),
    ).toEqual(opened("/Users/u/Applications/Nimbus.app"));
  });

  test("a relative HOME is ignored", () => {
    expect(
      desktopLaunchFor(
        host(
          "darwin",
          "/usr/local/bin/nimbus",
          ["u/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop"],
          {
            HOME: "u",
          },
        ),
      ),
    ).toBeNull();
  });

  test("a folder that only looks like a bundle is no app", () => {
    expect(desktopLaunchFor(host("darwin", "/x/Nimbus.app/Contents/MacOS/nimbus", []))).toBeNull();
    // MacOS directly under the .app, without Contents, is not a bundle layout.
    expect(
      desktopLaunchFor(
        host("darwin", "/x/Nimbus.app/MacOS/nimbus", [
          "/x/Nimbus.app/Contents/MacOS/nimbus-desktop",
        ]),
      ),
    ).toBeNull();
  });
});

describe("desktopLaunchFor — Linux", () => {
  const copies = "/home/u/.cache/nimbus/desktop-appimage";
  const appImage = "/home/u/Apps/Nimbus.AppImage";

  test("the AppImage's own CLI (its cache copy) starts the AppImage", () => {
    expect(
      desktopLaunchFor(
        host("linux", `${copies}/0123456789abcdef/nimbus`, [appImage], {
          APPIMAGE: appImage,
          HOME: "/home/u",
        }),
      ),
    ).toEqual(direct(appImage));
  });

  test("XDG_CACHE_HOME moves the copies", () => {
    expect(
      desktopLaunchFor(
        host("linux", "/xdg/nimbus/desktop-appimage/0123456789abcdef/nimbus", [appImage], {
          APPIMAGE: appImage,
          XDG_CACHE_HOME: "/xdg",
          HOME: "/home/u",
        }),
      ),
    ).toEqual(direct(appImage));
  });

  test("$APPIMAGE from another AppImage (a terminal, an editor) is not Nimbus", () => {
    expect(
      desktopLaunchFor(
        host("linux", "/usr/bin/nimbus", ["/usr/bin/nimbus-desktop", "/home/u/WezTerm.AppImage"], {
          APPIMAGE: "/home/u/WezTerm.AppImage",
          HOME: "/home/u",
        }),
      ),
    ).toEqual(direct("/usr/bin/nimbus-desktop"));
  });

  test("a relative or missing $APPIMAGE is ignored", () => {
    expect(
      desktopLaunchFor(
        host("linux", `${copies}/0123456789abcdef/nimbus`, ["evil"], {
          APPIMAGE: "evil",
          HOME: "/home/u",
        }),
      ),
    ).toBeNull();
    expect(
      desktopLaunchFor(
        host("linux", `${copies}/0123456789abcdef/nimbus`, [], {
          APPIMAGE: appImage,
          HOME: "/home/u",
        }),
      ),
    ).toBeNull();
  });

  test("the deb/rpm app in /usr/bin, from the bundled CLI or another one", () => {
    expect(desktopLaunchFor(host("linux", "/usr/bin/nimbus", ["/usr/bin/nimbus-desktop"]))).toEqual(
      direct("/usr/bin/nimbus-desktop"),
    );
    expect(
      desktopLaunchFor(host("linux", "/opt/nimbus/nimbus", ["/usr/bin/nimbus-desktop"])),
    ).toEqual(direct("/usr/bin/nimbus-desktop"));
  });

  test("a headless install with no app is no app", () => {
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
    console.log = (m: string) => {
      out.push(m);
    };
    console.error = (m: string) => {
      err.push(m);
    };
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

  test("macOS: success is `open` exiting 0", async () => {
    const s = fakeSpawn("spawn", 0);
    capture();
    await runDesktop(
      [],
      host(
        "darwin",
        "/usr/local/bin/nimbus",
        ["/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop"],
        {},
        s.spawn,
      ),
    );
    expect(s.calls[0]?.command).toBe("/usr/bin/open");
    expect(out).toEqual(["Opened the Nimbus desktop app."]);
  });

  test("macOS: `open` refusing the app (Gatekeeper, a damaged bundle) is a failure", async () => {
    const s = fakeSpawn("spawn", 1);
    capture();
    await runDesktop(
      [],
      host(
        "darwin",
        "/usr/local/bin/nimbus",
        ["/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop"],
        {},
        s.spawn,
      ),
    );
    expect(err[0]).toContain("/usr/bin/open exited with code 1");
    expect(process.exitCode).toBe(1);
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

  test("--help and -h print usage; an unknown argument exits 2", async () => {
    capture();
    await runDesktop(["--help"], host("linux", "/x", []));
    await runDesktop(["-h"], host("linux", "/x", []));
    expect(out.map((l) => l.split("\n")[0])).toEqual([
      "Usage: nimbus desktop",
      "Usage: nimbus desktop",
    ]);
    await runDesktop(["--now"], host("linux", "/x", []));
    expect(err[0]).toStartWith("Unknown argument: --now");
    expect(process.exitCode).toBe(2);
  });
});
