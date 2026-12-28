import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loggedCommand, withoutValues } from "./logged-command.ts";

const known = (c: string): boolean => ["vault", "connector", "data", "ask", "tui"].includes(c);
const SECRET = "SECRET-value-1";

describe("loggedCommand", () => {
  test.each([
    [["vault", "set", "x.token", SECRET], [], 3],
    [["connector", "auth", "jira", "--token", SECRET], ["--token"], 3],
    [["connector", "auth", "github", `--token=${SECRET}`], ["--token"], 3],
    [["connector", "auth", "x", `--token=${SECRET}=${SECRET}`], ["--token"], 3],
    [["data", "export", "--passphrase", `--${SECRET}`], ["--passphrase"], 2],
    [["ask", `what is ${SECRET}`], [], 1],
    [["connector", "add", "--mcp", "mcp_x", "--", "npx", "--key", SECRET], ["--mcp"], 5],
  ])("%j keeps the command and option names only", (argv, options, values) => {
    const logged = loggedCommand(argv, known);
    expect(logged).toEqual({ command: argv[0] ?? "", options, values });
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  test("a first word that is no command is not kept: it can be a pasted secret", () => {
    expect(loggedCommand([SECRET, "--json"], known)).toEqual({
      command: "(not a command)",
      options: ["--json"],
      values: 1,
    });
  });

  test("no words at all", () => {
    expect(loggedCommand([], known)).toEqual({ command: "", options: [], values: 0 });
  });
});

describe("withoutValues", () => {
  test("takes quoted words of the command line out of an error, the longest first", () => {
    const argv = ["vault", "set", SECRET, `--token=${SECRET}-and-more`];
    expect(withoutValues(`set: unexpected ${SECRET}-and-more, ${SECRET}`, argv)).toBe(
      "set: unexpected <value>, <value>",
    );
  });

  test("leaves a text that quotes nothing", () => {
    expect(withoutValues("Gateway is not running", ["status"])).toBe("Gateway is not running");
  });
});

test("the real CLI writes no value of its command line to its log", async () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-cli-log-"));
  try {
    const home = join(root, "home");
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "..", "index.ts"),
        "vault",
        "set",
        "made.key",
        SECRET,
        `--made-up=${SECRET}`,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          SystemRoot: process.env["SystemRoot"] ?? "",
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(root, "roam"),
          LOCALAPPDATA: join(root, "loc"),
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_DATA_HOME: join(root, "data"),
          XDG_RUNTIME_DIR: join(root, "run"),
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      },
    );
    await child.exited;
    const logs = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) =>
      /cli-[\d-]+\.log$/.test(f),
    );
    expect(logs).toHaveLength(1);
    const text = readFileSync(join(root, logs[0] ?? ""), "utf8");
    expect(text).toContain('"command":"vault"');
    expect(text).toContain("cli.error");
    expect(text).not.toContain(SECRET);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
