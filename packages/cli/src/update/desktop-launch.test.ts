import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { appEnvironment, currentLaunchInput, launchPlan, startApp } from "./desktop-launch.ts";

const FLAGS = ["--hidden", "--update-requested"];

describe("launchPlan", () => {
  test("Windows: the app beside this command", () => {
    const execPath = String.raw`C:\Users\o\AppData\Local\Programs\Nimbus\nimbus.exe`;
    expect(launchPlan({ platform: "win32", execPath, env: { Path: "x" } })).toEqual({
      command: String.raw`C:\Users\o\AppData\Local\Programs\Nimbus\nimbus-desktop.exe`,
      args: FLAGS,
      env: { Path: "x" },
    });
  });

  test("macOS: the bundle this command is in, through open, without taking the focus", () => {
    const execPath = "/Users/o/My Apps/Nimbus.app/Contents/MacOS/nimbus";
    expect(launchPlan({ platform: "darwin", execPath, env: {} })).toEqual({
      command: "/usr/bin/open",
      args: ["-g", "-n", "-a", "/Users/o/My Apps/Nimbus.app", "--args", ...FLAGS],
      env: {},
    });
    for (const outside of ["/usr/local/bin/nimbus", "/x/Nimbus.app/Contents/Resources/nimbus"]) {
      expect(launchPlan({ platform: "darwin", execPath: outside, env: {} })).toHaveProperty(
        "refusal",
      );
    }
  });

  test("Linux: the AppImage, given by an absolute path and with a desktop session", () => {
    const plan = (env: Record<string, string>) =>
      launchPlan({ platform: "linux", execPath: "/c/nimbus", env });
    const env = { APPIMAGE: "/home/o/Nimbus.AppImage", DISPLAY: ":0" };
    expect(plan(env)).toEqual({ command: "/home/o/Nimbus.AppImage", args: FLAGS, env });
    expect(plan({ APPIMAGE: "/home/o/Nimbus.AppImage", WAYLAND_DISPLAY: "w" })).toHaveProperty(
      "command",
    );
    expect(plan({ APPIMAGE: "/home/o/Nimbus.AppImage", DISPLAY: "" })).toEqual({
      refusal: expect.stringContaining("needs a desktop session"),
    });
    for (const appImage of ["", "Nimbus.AppImage"]) {
      expect(plan({ APPIMAGE: appImage, DISPLAY: ":0" })).toEqual({
        refusal: expect.stringContaining("not running from the Nimbus AppImage"),
      });
    }
  });
});

test("the current input is this process, by its real path", () => {
  const input = currentLaunchInput();
  expect(input).toEqual({
    platform: process.platform,
    execPath: realpathSync(process.execPath),
    env: process.env,
  });
});

test("nothing set for one terminal sticks to the app, whatever its case", () => {
  expect(
    appEnvironment({
      PATH: "/bin",
      HOME: "/home/o",
      NIMBUS_SIDECAR_DIR: "/cache/old",
      NIMBUS_GATEWAY_EXECUTABLE: "/cache/old/nimbus-gateway",
      Nimbus_Profile: "work",
      NODE_OPTIONS: "--inspect",
      Bun_Options: "--smol",
    }),
  ).toEqual({ PATH: "/bin", HOME: "/home/o" });
});

describe("startApp", () => {
  test("says so when the app is not there", () => {
    const command = join(import.meta.dir, "no-such-app");
    expect(startApp({ command, args: [], env: {} }).failure()).toContain("does not exist");
  });

  test("a start that ends badly is reported, one that ends well is not", async () => {
    const start = (code: number) =>
      startApp({
        command: process.execPath,
        args: ["-e", `process.exit(${code})`],
        env: process.env,
      });
    const bad = start(3);
    const good = start(0);
    const until = Date.now() + 10_000;
    while (bad.failure() === undefined && Date.now() < until) await Bun.sleep(20);
    expect(bad.failure()).toBe("it ended with code 3");
    expect(good.failure()).toBeUndefined();
  });
});
