import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  checkDesktopBundle,
  type ProgramRequest,
  type ProgramResult,
  type RunProgram,
  spawnProgram,
} from "./check-desktop-bundle.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-bundle-test-"));
  roots.push(dir);
  return dir;
}

function put(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const WINDOWS = {
  "bundle/nsis/Nimbus-setup.exe": "setup",
  "nimbus-gateway.exe": "gateway",
  "nimbus.exe": "cli",
  "nimbus-sandbox-helper.exe": "helper",
  "vec0.dll": "vec",
  "nimbus-channel": "desktop",
};

const APP = "bundle/macos/Nimbus.app/Contents";
const MAC = {
  [`${APP}/MacOS/nimbus-gateway`]: "gateway",
  [`${APP}/MacOS/nimbus`]: "cli",
  [`${APP}/Frameworks/vec0.dylib`]: "vec",
  [`${APP}/Frameworks/libsqlite3.dylib`]: "sqlite",
  [`${APP}/Resources/nimbus-channel`]: "desktop",
};

const LINUX_BUNDLE = {
  "bundle/deb/Nimbus_1.2.3_amd64.deb": "deb",
  "bundle/appimage/Nimbus_1.2.3_amd64.AppImage": "appimage",
};

function linuxTree(marker: string): Record<string, string> {
  return {
    "usr/bin/nimbus-gateway": "gateway",
    "usr/bin/nimbus": "cli",
    "usr/bin/nimbus-sandbox-helper": "helper",
    "usr/lib/Nimbus/vec0.so": "vec",
    "usr/lib/Nimbus/nimbus-channel": marker,
  };
}

const OK: ProgramResult = { code: 0, stdout: "1.2.3\n", stderr: "" };
const SERVER: ProgramResult = { code: null, stdout: '{"result":{"serverInfo":{}}}\n', stderr: "" };

interface StandIn {
  calls: ProgramRequest[];
  run: RunProgram;
}

/** Answers as the packaged programs would, and unpacks the Linux packages from `trees`. */
function standIn(
  opts: {
    cli?: ProgramResult;
    gateway?: ProgramResult;
    deb?: Record<string, string>;
    appimage?: Record<string, string>;
  } = {},
): StandIn {
  const calls: ProgramRequest[] = [];
  const run: RunProgram = async (req) => {
    calls.push(req);
    const [program = "", ...args] = req.cmd;
    if (program === "dpkg-deb") {
      put(args[2] ?? "", opts.deb ?? linuxTree("apt"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "--appimage-extract") {
      put(join(req.cwd ?? "", "squashfs-root"), opts.appimage ?? linuxTree("desktop"));
      return { code: 0, stdout: "", stderr: "" };
    }
    return args[0] === "--version" ? (opts.cli ?? OK) : (opts.gateway ?? SERVER);
  };
  return { calls, run };
}

async function check(
  platform: NodeJS.Platform,
  files: Record<string, string>,
  stand: StandIn = standIn(),
): Promise<string[]> {
  const releaseDir = folder();
  put(releaseDir, files);
  return checkDesktopBundle({ releaseDir, platform, scratchDir: folder(), run: stand.run });
}

const ran = (stand: StandIn): string[] =>
  stand.calls.map((c) => [basename(c.cmd[0] ?? ""), ...c.cmd.slice(1, 2)].join(" "));

describe("checkDesktopBundle", () => {
  test("a complete Windows build passes, and its CLI and gateway are run", async () => {
    const stand = standIn();
    expect(await check("win32", WINDOWS, stand)).toEqual([]);
    expect(ran(stand)).toEqual(["nimbus.exe --version", "nimbus-gateway.exe __nimbus-connector"]);
    expect(stand.calls[1]?.cmd[2]).toBe("github");
    expect(stand.calls[1]?.input).toContain('"method":"initialize"');
  });

  test("a complete macOS app passes", async () => {
    const stand = standIn();
    expect(await check("darwin", MAC, stand)).toEqual([]);
    expect(ran(stand)).toEqual(["nimbus --version", "nimbus-gateway __nimbus-connector"]);
  });

  test("complete Linux packages pass, and the .deb's binaries are the ones run", async () => {
    const stand = standIn();
    expect(await check("linux", LINUX_BUNDLE, stand)).toEqual([]);
    expect(ran(stand)).toEqual([
      "dpkg-deb -x",
      "Nimbus_1.2.3_amd64.AppImage --appimage-extract",
      "nimbus --version",
      "nimbus-gateway __nimbus-connector",
    ]);
    expect(stand.calls[2]?.cmd[0]).toContain("deb");
  });

  test("the programs run with their home and data folders inside the scratch folder", async () => {
    const stand = standIn();
    await check("win32", WINDOWS, stand);
    for (const call of stand.calls) {
      for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_DATA_HOME"]) {
        expect(call.env?.[name]).toContain("nimbus-bundle-test-");
      }
    }
  });

  test("a missing sidecar and an empty one are both reported", async () => {
    const files: Record<string, string> = { ...WINDOWS, "vec0.dll": "" };
    delete files["nimbus-sandbox-helper.exe"];
    const problems = await check("win32", files);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("nimbus-sandbox-helper.exe is missing");
    expect(problems[1]).toContain("vec0.dll is empty");
  });

  test("a wrong channel marker is reported, per Linux package", async () => {
    const problems = await check(
      "linux",
      LINUX_BUNDLE,
      standIn({ appimage: linuxTree("apt"), deb: linuxTree("desktop") }),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('holds "desktop", expected "apt"');
    expect(problems[1]).toContain('holds "apt", expected "desktop"');
  });

  test("a CLI that crashes or prints no version is reported", async () => {
    const crashed = await check(
      "win32",
      WINDOWS,
      standIn({ cli: { code: 139, stdout: "", stderr: "Segmentation fault" } }),
    );
    expect(crashed.join()).toContain("--version exited 139: Segmentation fault");
    const silent = await check(
      "win32",
      WINDOWS,
      standIn({ cli: { code: 0, stdout: "", stderr: "" } }),
    );
    expect(silent.join()).toContain("--version");
  });

  test("a gateway that cannot start a connector is reported; a credential refusal is not", async () => {
    const broken = await check(
      "win32",
      WINDOWS,
      standIn({ gateway: { code: 1, stdout: "", stderr: "Cannot find module" } }),
    );
    expect(broken.join()).toContain("Cannot find module");
    const refused = await check(
      "win32",
      WINDOWS,
      standIn({ gateway: { code: 1, stdout: "", stderr: "GITHUB_PAT is not set" } }),
    );
    expect(refused).toEqual([]);
  });

  test("a folder with no bundle is reported as not built", async () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const problems = await check(platform, {});
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("no desktop build");
    }
  });

  test("a bundle without its app or package is reported", async () => {
    const mac = await check("darwin", { "bundle/dmg/Nimbus.dmg": "dmg" });
    expect(mac.join()).toContain("expected one .app");
    const linux = await check("linux", { "bundle/rpm/Nimbus.rpm": "rpm" });
    expect(linux.join()).toContain("expected one .deb");
    expect(linux.join()).toContain("expected one .AppImage");
  });

  test("a package that does not unpack is reported", async () => {
    const releaseDir = folder();
    put(releaseDir, LINUX_BUNDLE);
    const problems = await checkDesktopBundle({
      releaseDir,
      platform: "linux",
      scratchDir: folder(),
      run: async () => ({ code: 2, stdout: "", stderr: "not a package" }),
    });
    expect(problems).toHaveLength(2);
    expect(problems.join()).toContain("not a package");
  });
});

describe("spawnProgram", () => {
  test("returns the exit code and both streams", async () => {
    const result = await spawnProgram({
      cmd: [process.execPath, "-e", "console.log('out'); console.error('err'); process.exit(3)"],
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("out");
    expect(result.stderr).toContain("err");
  });

  test("feeds stdin and stops at the wanted text although the program stays up", async () => {
    const marker = join(folder(), "still-running");
    const script = `
      process.stdin.once("data", (d) => {
        process.stdout.write("got " + d);
        setInterval(() => {}, 1000);
      });
      process.on("exit", () => require("node:fs").writeFileSync(process.argv.at(-1), ""));
    `;
    const result = await spawnProgram({
      cmd: [process.execPath, "-e", script, marker],
      input: "hello\n",
      until: "got hello",
    });
    expect(result.stdout).toContain("got hello");
    expect(existsSync(marker)).toBe(false);
  });
});
