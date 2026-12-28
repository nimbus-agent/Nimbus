import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  commandHelpLines,
  commandUsageText,
  isHelpRequest,
  shouldInterceptHelp,
} from "./command-help.ts";

describe("isHelpRequest", () => {
  it("sees --help and -h anywhere before a bare --", () => {
    expect(isHelpRequest(["--help"])).toBe(true);
    expect(isHelpRequest(["add", "/some/path", "-h"])).toBe(true);
    expect(isHelpRequest(["list"])).toBe(false);
    expect(isHelpRequest(["--", "--help"])).toBe(false);
  });
});

describe("commandHelpLines", () => {
  it("returns the block for a command including its continuation lines", () => {
    const lines = commandHelpLines("tail");
    expect(lines[0]).toContain("nimbus tail [--filter sync] [--json]");
    expect(lines.length).toBeGreaterThan(1);
  });

  it("does not let a command match one that merely starts with its name", () => {
    expect(commandHelpLines("status").join("\n")).not.toContain("statuspage");
    expect(commandHelpLines("statuspage").join("\n")).toContain("statuspage draft");
  });

  it("lists the flags of ask and search", () => {
    expect(commandUsageText("ask")).toContain("--session <id>");
    expect(commandUsageText("search")).toContain("--keyword-only");
  });

  it("leaves a leading --help to init and mcp-server, which print their own", () => {
    expect(shouldInterceptHelp("init", ["--help"])).toBe(false);
    expect(shouldInterceptHelp("mcp-server", ["--help"])).toBe(false);
  });

  it("falls back to a generic line for a command with no block", () => {
    expect(commandUsageText("mcp-server")).toContain("nimbus mcp-server");
  });

  it("collects continuation lines, ends the block at a non-indented line, and escapes the name", () => {
    const text = [
      "Commands:",
      "  nimbus a.b run <x>   does a thing",
      "            continued description",
      "  nimbus other         something else",
      "            not ours",
      "  nimbus a.b",
      "  nimbus axb           must not match a.b (dot is literal)",
      "  nimbus a.b…",
    ].join("\n");
    expect(commandHelpLines("a.b", text)).toEqual([
      "  nimbus a.b run <x>   does a thing",
      "            continued description",
      "  nimbus a.b",
      "  nimbus a.b…",
    ]);
    expect(commandHelpLines("missing", text)).toEqual([]);
  });

  it("wraps a real block in the usage header and the reference footer", () => {
    const text = commandUsageText("tail");
    expect(text.startsWith("Usage:\n  nimbus tail")).toBe(true);
    expect(text).toContain(
      "Full reference: https://github.com/nimbus-agent/Nimbus/blob/main/docs/cli-reference.md",
    );
    expect(text).not.toContain("(see the full reference)");
  });
});

describe("shouldInterceptHelp", () => {
  it("does nothing without a help flag", () => {
    expect(shouldInterceptHelp("index", ["add", "/p"])).toBe(false);
    expect(shouldInterceptHelp("connector", ["--", "--help"])).toBe(false);
  });

  it("leaves a leading --help to a command that answers it itself", () => {
    expect(shouldInterceptHelp("connector", ["--help"])).toBe(false);
  });

  it("intercepts every other position and every unlisted command", () => {
    expect(shouldInterceptHelp("connector", ["list", "--help"])).toBe(true);
    expect(shouldInterceptHelp("connector", ["-h"])).toBe(true);
  });

  it("leaves the help of one sign-in to `connector auth`, in the forms where nothing else can happen", () => {
    for (const args of [
      ["auth", "--help"],
      ["auth", "-h"],
      ["auth", "google_drive", "--help"],
      ["auth", "gcp", "-h"],
      ["auth", "--help", "slack"],
    ]) {
      expect(shouldInterceptHelp("connector", args), args.join(" ")).toBe(false);
    }
    // `--token` would take `--help` as its value, and the sign-in would run.
    for (const args of [
      ["auth", "github", "--token", "--help"],
      ["auth", "github", "extra", "--help"],
      ["remove", "github", "--help"],
    ]) {
      expect(shouldInterceptHelp("connector", args), args.join(" ")).toBe(true);
    }
    expect(shouldInterceptHelp("vault", ["auth", "github", "--help"])).toBe(true);
    expect(shouldInterceptHelp("index", ["--help"])).toBe(true);
    expect(shouldInterceptHelp("index", ["add", "/p", "-h"])).toBe(true);
  });
});

// ── the real CLI, in a child process, in a throwaway root ─────────────────────────────────────────
// The dispatcher is `index.ts` with a top-level `await main()`, so it is exercised as a process.
// Every path the child resolves comes from env pointing into one temp dir: nothing here can reach
// a real install, and the socket names a pipe nothing listens on, so any attempt to dial the
// gateway would surface as "Gateway is not running" and fail the assertions.

const CLI_ENTRY = join(import.meta.dir, "..", "index.ts");

function runCli(root: string, args: string[]): { code: number; out: string; err: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const config = join(root, "config");
  Object.assign(env, {
    APPDATA: join(root, "appdata"),
    LOCALAPPDATA: join(root, "localappdata"),
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    NIMBUS_CONFIG_DIR: config,
    NIMBUS_GATEWAY_SOCKET:
      process.platform === "win32"
        ? String.raw`\\.\pipe\nimbus-test-no-such-gateway`
        : join(root, "no-such.sock"),
    NIMBUS_QUIET: "1",
  });
  const r = Bun.spawnSync(["bun", CLI_ENTRY, ...args], { env, cwd: root });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("nimbus <command> --help (spawned CLI)", () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-help-"));
  mkdirSync(join(root, "config"), { recursive: true });

  const cases: string[][] = [
    ["ask", "--help"],
    ["connector", "list", "--help"],
    ["connector", "--help"],
    ["prove", "--help"],
    ["search", "--help"],
    ["update", "--help"],
    ["workflow", "--help"],
    ["share", "list", "--help"],
    ["exec", "--help"],
  ];

  it("prints usage, exits 0 and never dials the gateway, for every command", () => {
    for (const args of cases) {
      const r = runCli(root, args);
      const label = args.join(" ");
      expect(r.code, `${label}: ${r.err}`).toBe(0);
      expect(r.err, label).not.toContain("Gateway is not running");
      expect(`${r.out}${r.err}`, label).not.toMatch(/unknown flag/i);
      expect(r.out, label).toMatch(/nimbus /);
    }
  }, 120_000);

  it("`connector auth <service> --help` prints the setup steps of that service", () => {
    for (const [service, step] of [
      ["google_drive", "Google Cloud Console"],
      ["gcp", "--gcp-credentials-json"],
    ] as const) {
      const r = runCli(root, ["connector", "auth", service, "--help"]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain(step);
      expect(r.err).not.toContain("Gateway is not running");
    }
  }, 60_000);

  it("a mutating command given --help changes nothing (index add / index remove)", () => {
    const rootsFile = join(root, "config", "registered-roots.json");
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });

    // `index add <path> --help` used to REGISTER the root (P2-06). Here no gateway is reachable, so
    // an attempted registration would fail with "Gateway is not running" rather than print help.
    const add = runCli(root, ["index", "add", repo, "--help"]);
    expect(add.code).toBe(0);
    expect(add.err).not.toContain("Gateway is not running");
    expect(add.out).toContain("nimbus index add");

    // `index remove <path> --help` against a seeded file must leave it byte-identical.
    const seeded = `${JSON.stringify([repo], null, 2)}\n`;
    writeFileSync(rootsFile, seeded, "utf8");
    const rm = runCli(root, ["index", "remove", repo, "--help"]);
    expect(rm.code).toBe(0);
    expect(readFileSync(rootsFile, "utf8")).toBe(seeded);

    rmSync(root, { recursive: true, force: true });
  }, 60_000);
});
