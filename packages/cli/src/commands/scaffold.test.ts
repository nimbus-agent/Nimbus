import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import {
  buildScaffoldFiles,
  fileContent,
  installedPackageDir,
  parseScaffoldArgs,
  runScaffold,
  SCAFFOLD_MCP_SDK_VERSION,
} from "./testing/scaffold.test-helpers.ts";

const { CliExit } = await import("../lib/cli-exit.ts");

const out = captureOutput();
const FIXTURES = join(import.meta.dir, "scaffold-openapi", "__fixtures__");

afterAll(() => {
  out.restore();
});

describe("parseScaffoldArgs", () => {
  it("accepts `mcp <name>`", () => {
    expect(parseScaffoldArgs(["mcp", "echo"])).toEqual({ kind: "mcp", name: "echo" });
  });

  it("accepts `extension <name>` with an optional --publisher", () => {
    expect(parseScaffoldArgs(["extension", "echo"])).toEqual({ kind: "extension", name: "echo" });
    expect(parseScaffoldArgs(["extension", "echo", "--publisher", "acme"])).toEqual({
      kind: "extension",
      name: "echo",
      publisher: "acme",
    });
  });

  it("rejects a bad --publisher and stray arguments for extension", () => {
    for (const bad of [
      ["--publisher"],
      ["--publisher", "Acme"],
      ["--publisher", "a".repeat(65)],
      ["--publisher", "acme."],
      ["--publisher", "acme.lock"],
      ["--x", "y"],
      ["acme"],
    ]) {
      expect(() => parseScaffoldArgs(["extension", "echo", ...bad])).toThrow(
        /scaffold extension|--publisher must match/,
      );
    }
  });

  it("accepts --from-openapi and --max-operations in any order with --publisher", () => {
    const want = {
      kind: "extension" as const,
      name: "pets",
      publisher: "acme",
      fromOpenApi: "https://x.example.com/o.yaml",
      maxOperations: 300,
    };
    const pairs = [
      ["--publisher", "acme"],
      ["--from-openapi", "https://x.example.com/o.yaml"],
      ["--max-operations", "300"],
    ];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [1, 2, 0],
    ]) {
      const args = order.flatMap((i) => pairs[i] ?? []);
      expect(parseScaffoldArgs(["extension", "pets", ...args])).toEqual(want);
    }
    expect(parseScaffoldArgs(["extension", "pets", "--from-openapi", "./o.json"])).toEqual({
      kind: "extension",
      name: "pets",
      fromOpenApi: "./o.json",
    });
  });

  it("refuses a repeated flag, a missing value and a bad --max-operations", () => {
    const cases: [string[], RegExp][] = [
      [
        ["--from-openapi", "a.json", "--from-openapi", "b.json"],
        /--from-openapi given more than once/,
      ],
      [["--publisher", "acme", "--publisher", "acme"], /--publisher given more than once/],
      [["--from-openapi"], /--from-openapi needs a value/],
      [["--from-openapi", ""], /--from-openapi needs a value/],
      [["--from-openapi", "--publisher", "acme"], /--from-openapi needs a value/],
      [["--from-openapi", "a.json", "--max-operations"], /--max-operations needs a value/],
      [["--max-operations", "5"], /--max-operations needs --from-openapi/],
      [["--from-openapi", "a.json", "--max-operations", "0"], /positive integer, got 0/],
      [["--from-openapi", "a.json", "--max-operations", "-3"], /needs a value|positive integer/],
      [["--from-openapi", "a.json", "--max-operations", "1.5"], /positive integer, got 1.5/],
      [["--from-openapi", "a.json", "--max-operations", "abc"], /positive integer, got abc/],
      [
        ["--from-openapi", "a.json", "--max-operations", "99999999999999999999"],
        /positive integer/,
      ],
      [["--from-openapi", "a.json", "--frm", "x"], /Usage: nimbus scaffold extension/],
    ];
    for (const [rest, message] of cases) {
      expect(() => parseScaffoldArgs(["extension", "pets", ...rest])).toThrow(message);
    }
  });

  it("rejects an extension name a registry could not publish", () => {
    expect(() => parseScaffoldArgs(["extension", "_echo"])).toThrow(/scaffold extension/);
    // An mcp server name keeps its old rule: it never becomes a registry path.
    expect(parseScaffoldArgs(["mcp", "_echo"])).toEqual({ kind: "mcp", name: "_echo" });
  });

  it("rejects invalid names and missing args", () => {
    for (const bad of ["Echo", "my-srv", "a.b", "", "a".repeat(63)]) {
      expect(() => parseScaffoldArgs(["mcp", bad])).toThrow(/Usage: nimbus scaffold mcp <name>/);
    }
    expect(() => parseScaffoldArgs([])).toThrow(/Usage: nimbus scaffold mcp <name>/);
    expect(() => parseScaffoldArgs(["connector", "x"])).toThrow(
      /Usage: nimbus scaffold mcp <name>/,
    );
    expect(parseScaffoldArgs(["mcp", "a".repeat(62)]).name).toHaveLength(62);
  });
});

describe("buildScaffoldFiles", () => {
  it("scaffold mcp output is unchanged (pinned digest)", () => {
    const digest = (platform: NodeJS.Platform, dir: string): string =>
      createHash("sha256")
        .update(JSON.stringify(buildScaffoldFiles("echo", platform, dir)))
        .digest("hex");
    expect(digest("linux", "/w/echo")).toBe(
      "81a229e7f39fd1c22c53c81a092dad4314dd9063b8edbef1cc850d5f05d122e5",
    );
    expect(digest("darwin", "/w/echo")).toBe(
      "eaab95a4a1f64e4ecbbf8eabde0a4b9aeea501dfb8a07d1bb3855490cb78bf82",
    );
    expect(digest("win32", "C:wecho")).toBe(
      // cross-platform-ok
      "1dd2ab2d5cae0eedd1a97304fa813e71d58b5434bc26d75830138080248123ec",
    );
  });

  it("emits exactly the expected files", () => {
    const paths = buildScaffoldFiles("echo", "linux", "/w/echo").map((f) => f.path.join("/"));
    expect(paths).toEqual([
      "package.json",
      "src/server.ts",
      "src/server.test.ts",
      "README.md",
      ".gitignore",
    ]);
  });

  it("package.json pins the SDK and scripts", () => {
    const pkg = JSON.parse(
      fileContent(buildScaffoldFiles("echo", "linux", "/w/echo"), "package.json"),
    ) as {
      dependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(pkg.dependencies["@modelcontextprotocol/sdk"]).toBe(SCAFFOLD_MCP_SDK_VERSION);
    expect(pkg.dependencies["zod"]).toBe("^4.6.5");
    expect(pkg.scripts["build"]).toBe("bun build --compile src/server.ts --outfile dist/echo");
    expect(pkg.scripts["test"]).toBe("bun test");
    expect(pkg.scripts["start"]).toBe("bun src/server.ts");
  });

  it("SCAFFOLD_MCP_SDK_VERSION matches the CLI's own SDK pin", () => {
    const cliPkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../../package.json"), "utf8"),
    ) as {
      devDependencies: Record<string, string>;
    };
    expect(cliPkg.devDependencies["@modelcontextprotocol/sdk"]).toBe(SCAFFOLD_MCP_SDK_VERSION);
  });

  it("README register line is absolute and OS-specific", () => {
    const linux = fileContent(buildScaffoldFiles("echo", "linux", "/w/echo"), "README.md");
    expect(linux).toContain('nimbus connector add --mcp mcp_echo -- "/w/echo/dist/echo"');
    expect(linux).toContain(`--input '{"text":"hi"}'`);
    expect(linux).not.toContain("PowerShell 5.1");
    expect(linux).not.toContain("--read <dir> --");
    // cross-platform-ok: intentional Windows-path expectation
    const win = fileContent(buildScaffoldFiles("echo", "win32", "C:\\w\\echo"), "README.md"); // cross-platform-ok
    expect(win).toContain('-- "C:\\w\\echo\\dist\\echo.exe"'); // cross-platform-ok
    expect(win).toContain(String.raw`--input "{\"text\":\"hi\"}"`);
    expect(win).toContain("Windows PowerShell 5.1 mangles embedded quotes");
    const mac = fileContent(buildScaffoldFiles("echo", "darwin", "/w/echo"), "README.md");
    expect(mac).toContain("limits the port, not the host");
    expect(linux).not.toContain("limits the port, not the host");
    for (const readme of [linux, win]) {
      expect(readme).not.toMatch(/connector add[^\n]*--read </);
      expect(readme).toContain("nimbus connector tools mcp_echo");
    }
  });

  it("server.ts carries the name and an unconnected createServer", () => {
    const src = fileContent(buildScaffoldFiles("echo", "linux", "/w/echo"), "src/server.ts");
    expect(src).toContain('new McpServer({ name: "echo", version: "0.1.0" })');
    expect(src).toContain("export function createServer(): McpServer");
    expect(src).not.toContain("__NAME__");
  });
});

describe("runScaffold", () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    out.reset();
    origCwd = process.cwd();
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-scaffold-test-"));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Windows may hold handles briefly
    }
  });

  it("writes the files, then refuses to overwrite", async () => {
    await runScaffold(["mcp", "echo"]);
    const dir = join(tmpDir, "echo");
    for (const p of [
      "package.json",
      "src/server.ts",
      "src/server.test.ts",
      "README.md",
      ".gitignore",
    ]) {
      expect(existsSync(join(dir, ...p.split("/")))).toBe(true);
    }
    expect(out.stdout).toContain("Scaffolded MCP server at ./echo/");
    const marker = join(dir, "package.json");
    writeFileSync(marker, "changed", "utf8");
    out.reset();
    await expect(runScaffold(["mcp", "echo"])).rejects.toThrow(CliExit);
    expect(out.stderr).toContain("./echo/ already exists");
    expect(readFileSync(marker, "utf8")).toBe("changed");
  });

  it("scaffold extension writes the extension tree", async () => {
    await runScaffold(["extension", "echo2", "--publisher", "acme"]);
    expect(out.stdout).toContain("Scaffolded extension at ./echo2/");
    for (const p of [
      "nimbus.extension.json",
      "src/server.ts",
      "src/tools.ts",
      "src/tools.test.ts",
    ]) {
      expect(existsSync(join(tmpDir, "echo2", ...p.split("/")))).toBe(true);
    }
  });

  it("scaffold refuses an id whose service id would exceed 62 characters", async () => {
    await expect(
      runScaffold(["extension", "a".repeat(40), "--publisher", "b".repeat(30)]),
    ).rejects.toThrow(CliExit);
    expect(out.stderr).toContain("at most 62 characters");
    expect(existsSync(join(tmpDir, "a".repeat(40)))).toBe(false);
  });

  it("scaffold extension --from-openapi writes the generated tree and reports what it dropped", async () => {
    const source = join(tmpDir, "hostile.json");
    writeFileSync(source, readFileSync(join(FIXTURES, "hostile.json")));
    await runScaffold(["extension", "hostile", "--from-openapi", source]);
    const dir = join(tmpDir, "hostile");
    for (const p of ["src/operations.json", "src/request.ts", "src/tools.ts", "README.md"]) {
      expect(existsSync(join(dir, ...p.split("/")))).toBe(true);
    }
    expect(out.stdout).toContain(
      "Scaffolded extension at ./hostile/ from 2 operation(s) — next: cd hostile && bun install && bun test && bun run build",
    );
    expect(out.stdout).toContain(
      "warning: server http://insecure.example.com[2J: not an absolute URL; skipped",
    );
    expect(out.stdout).toContain("skipped GET /old: none of its servers is a usable https server");
    expect(out.stdout).not.toContain("\u001b");
  });

  it("--from-openapi with a relative path reads from the working directory", async () => {
    writeFileSync(join(tmpDir, "pets.json"), readFileSync(join(FIXTURES, "petstore.json")));
    await runScaffold([
      "extension",
      "pets",
      "--from-openapi",
      "pets.json",
      "--max-operations",
      "4",
    ]);
    expect(out.stdout).toContain("Scaffolded extension at ./pets/ from 4 operation(s)");
  });

  it("--from-openapi refusals exit 2 and write nothing", async () => {
    writeFileSync(join(tmpDir, "pets.json"), readFileSync(join(FIXTURES, "petstore.json")));
    writeFileSync(join(tmpDir, "swagger.json"), '{"swagger":"2.0"}');
    for (const [args, message] of [
      [["--from-openapi", "pets.json", "--max-operations", "3"], /more than the cap of 3/],
      [["--from-openapi", "swagger.json"], /Swagger 2.0 is not supported/],
      [["--from-openapi", "missing.json"], /Could not read missing.json/],
      [["--from-openapi", "http://x.example.com/o.json"], /Only https: URLs are supported/],
    ] as const) {
      out.reset();
      await expect(runScaffold(["extension", "pets", ...args])).rejects.toThrow(CliExit);
      expect(out.stderr).toMatch(message);
      expect(existsSync(join(tmpDir, "pets"))).toBe(false);
    }
  });

  it("an operation table over 50 MiB exits 2 and writes nothing", async () => {
    // 1 MiB referenced 55 times: under the node budget (16,384 nodes each), over the size cap.
    const properties = Object.fromEntries(
      Array.from({ length: 55 }, (_, i) => [`p${i}`, { $ref: "#/components/schemas/Big" }]),
    );
    const doc = {
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/x": {
          post: {
            operationId: "x",
            requestBody: { content: { "application/json": { schema: { properties } } } },
          },
        },
      },
      components: { schemas: { Big: { const: "x".repeat(1024 * 1024) } } },
    };
    writeFileSync(join(tmpDir, "big.json"), JSON.stringify(doc));
    await expect(runScaffold(["extension", "big", "--from-openapi", "big.json"])).rejects.toThrow(
      CliExit,
    );
    expect(out.stderr).toContain("the generated operation table would exceed 50 MiB");
    expect(existsSync(join(tmpDir, "big"))).toBe(false);
  });

  it("a directory that appears during the URL load is refused, never written into", async () => {
    const doc = readFileSync(join(FIXTURES, "petstore.json"), "utf8");
    const target = join(tmpDir, "pets");
    const racing = (async () => {
      mkdirSync(target);
      writeFileSync(join(target, "mine.txt"), "keep", "utf8");
      return new Response(doc, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(
      runScaffold(["extension", "pets", "--from-openapi", "https://x.example.com/o.json"], {
        fetch: racing,
      }),
    ).rejects.toThrow(CliExit);
    expect(out.stderr).toContain("./pets/ already exists");
    expect(readdirSync(target)).toEqual(["mine.txt"]);
  });

  it("--from-openapi loads an https URL through the injected fetch", async () => {
    const doc = readFileSync(join(FIXTURES, "petstore.json"), "utf8");
    const served = (async () => new Response(doc, { status: 200 })) as unknown as typeof fetch;
    await runScaffold(["extension", "pets", "--from-openapi", "https://x.example.com/o.json"], {
      fetch: served,
    });
    expect(out.stdout).toContain("Scaffolded extension at ./pets/ from 4 operation(s)");
    expect(existsSync(join(tmpDir, "pets", "src", "operations.json"))).toBe(true);
  });

  it("propagates usage errors", async () => {
    await expect(runScaffold([])).rejects.toThrow(/Usage: nimbus scaffold mcp <name>/);
  });
});

describe("generated project", () => {
  it("its own test really runs and passes", async () => {
    const cliRoot = resolve(import.meta.dir, "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "nimbus-scaffold-run-"));
    try {
      for (const f of buildScaffoldFiles("echo", process.platform, dir)) {
        const target = join(dir, ...f.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, f.content, "utf8");
      }
      // The installed packages are themselves symlinks (bun store): link their REAL paths, since a
      // relative symlink re-resolved from inside a junction would dangle.
      mkdirSync(join(dir, "node_modules", "@modelcontextprotocol"), { recursive: true });
      symlinkSync(
        realpathSync(installedPackageDir("@modelcontextprotocol/sdk", cliRoot)),
        join(dir, "node_modules", "@modelcontextprotocol", "sdk"),
        "junction",
      );
      symlinkSync(
        realpathSync(installedPackageDir("zod", cliRoot)),
        join(dir, "node_modules", "zod"),
        "junction",
      );
      const proc = Bun.spawn(["bun", "test"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const combined = `${stdout}\n${stderr}`;
      expect(combined).toContain("2 pass");
      expect(code).toBe(0);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may hold handles
      }
    }
  }, 60_000);
});
