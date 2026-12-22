import "../../test/helpers/cli-mocks.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseExtensionManifestForRegistry } from "@nimbus-dev/registry-format";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import {
  buildExtensionScaffoldFiles,
  fileContent,
  installedPackageDir,
} from "./testing/scaffold.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("buildExtensionScaffoldFiles", () => {
  const files = buildExtensionScaffoldFiles("echo", undefined, "linux", "/w/echo");

  it("scaffold extension output is unchanged by --from-openapi (pinned digest)", () => {
    // Digests taken before `--from-openapi` existed; the plain scaffold must stay byte-identical.
    const digest = (publisher: string | undefined): string =>
      createHash("sha256")
        .update(JSON.stringify(buildExtensionScaffoldFiles("echo", publisher, "linux", "/w/echo")))
        .digest("hex");
    expect(digest(undefined)).toBe(
      "25c9e23b07104218246bc7b3c81e5d3122e57d366c9f92d9196d33519ab635b9",
    );
    expect(digest("acme")).toBe("d210d3b215bbe203a5bbbf9a92d18c2f85bdf07d0f8cb5687d0cd78d76c2e6fe");
  });

  it("emits the manifest, sources, README and .gitignore", () => {
    expect(files.map((f) => f.path.join("/"))).toEqual([
      "nimbus.extension.json",
      "package.json",
      "src/server.ts",
      "src/tools.ts",
      "src/tools.test.ts",
      "README.md",
      ".gitignore",
    ]);
  });

  it("the manifest parses under the gateway's rules", () => {
    const { manifest } = parseExtensionManifestForRegistry(
      fileContent(files, "nimbus.extension.json"),
    );
    expect(manifest.id).toBe("echo");
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.entry).toBe("dist/index.js");
    expect(manifest.updateChannel).toBe("stable");
    expect(manifest.publisher).toBeUndefined();
  });

  it("--publisher namespaces the id and writes publisher.id only", () => {
    const withPub = buildExtensionScaffoldFiles("echo", "acme", "linux", "/w/echo");
    const raw = JSON.parse(fileContent(withPub, "nimbus.extension.json")) as Record<
      string,
      unknown
    >;
    expect(raw["id"]).toBe("acme/echo");
    expect(raw["publisher"]).toEqual({ id: "acme" });
    // unsigned and keyless, so the registry parser refuses it until `extension sign` fills it in
    expect(() => parseExtensionManifestForRegistry(JSON.stringify(raw))).toThrow(/publisher/);
  });

  it("builds a single-file bundle, not a compiled binary", () => {
    const pkg = JSON.parse(fileContent(files, "package.json")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build"]).toBe(
      "bun build src/server.ts --target=bun --outfile dist/index.js",
    );
    expect(pkg.scripts["build"]).not.toContain("--compile");
  });

  it("the server starts when imported, with no import.meta.main guard", () => {
    const server = fileContent(files, "src/server.ts");
    expect(server).not.toContain("import.meta.main");
    expect(server).toContain("await createServer().connect(new StdioServerTransport())");
    expect(fileContent(files, "src/tools.ts")).not.toContain("StdioServerTransport");
  });

  it("README names the publish steps; no-publisher README flags namespacing", () => {
    const readme = fileContent(files, "README.md");
    expect(readme).toContain("nimbus extension keygen");
    expect(readme).toContain("nimbus extension sign .");
    expect(readme).toContain("nimbus extension publish . --registry-repo nimbus-agent/extensions");
    expect(readme).toContain("requires a namespaced id");
    const withPub = buildExtensionScaffoldFiles("echo", "acme", "linux", "/w/echo");
    expect(fileContent(withPub, "README.md")).not.toContain("requires a namespaced id");
  });

  it("refuses an id whose service id would exceed 62 characters", () => {
    expect(() => buildExtensionScaffoldFiles("a".repeat(62), "pub", "linux", "/w/x")).toThrow(
      /at most 62 characters/,
    );
    expect(() =>
      buildExtensionScaffoldFiles("a".repeat(62), undefined, "linux", "/w/x"),
    ).not.toThrow();
  });
});

describe("generated extension", () => {
  it("builds to a self-contained bundle that starts on import and lists its tool", async () => {
    const cliRoot = resolve(import.meta.dir, "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "nimbus-scaffold-ext-"));
    const run = async (
      cmd: string[],
      stdin?: string,
    ): Promise<{ stdout: string; stderr: string; code: number }> => {
      const proc = Bun.spawn(cmd, {
        cwd: dir,
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };
    try {
      for (const f of buildExtensionScaffoldFiles("echo", "acme", process.platform, dir)) {
        const target = join(dir, ...f.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, f.content, "utf8");
      }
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
      const tested = await run(["bun", "test"]);
      expect(`${tested.stdout}\n${tested.stderr}`).toContain("2 pass");
      expect(tested.code).toBe(0);

      const built = await run([
        "bun",
        "build",
        "src/server.ts",
        "--target=bun",
        "--outfile",
        "dist/index.js",
      ]);
      expect(built.code).toBe(0);
      // The runtime has no node_modules: drop them, then run the bundle as the gateway does.
      rmSync(join(dir, "node_modules"), { recursive: true, force: true });
      const rpc = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "t", version: "0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]
        .map((m) => JSON.stringify(m))
        .join("\n");
      const ran = await run(
        [
          "bun",
          "-e",
          `await import(${JSON.stringify(pathToFileURL(join(dir, "dist", "index.js")).href)})`,
        ],
        `${rpc}\n`,
      );
      expect(ran.stdout).toContain('"name":"echo"');
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may hold handles
      }
    }
  }, 90_000);
});
