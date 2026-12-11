// The contract-version handshake e2e fixture: two extension packages that declare
// `contractVersions: ["1"]`, built from the SDK-template connector shape (nimbus-sdk
// tools/create-connector/templates/typescript/main.ts): `performHandshake` over ONE stdin iterator
// with a caller-owned `NdjsonLineReader`, then the MCP transport fed `pending` and the rest of stdin
// through that same reader. The template's connector-kit helpers are replaced by a plain
// `registerTool`, so the bundle needs only the MCP SDK, zod and `@nimbus-dev/sdk/ipc`.
//
// - the GOOD package lists one tool, `echo`, whose reply is JSON `{ text, pid }` (`process.pid`,
//   so "the child is gone" is checked against the OS);
// - the BAD-HELLO package is the same entry writing `not json\n` before its hello, which the
//   gateway's `__nimbus-handshake` role refuses as `not-json` before any MCP byte reaches it.
//
// Each is bundled with `bun build --target=bun` into one `dist/index.js`, as the other extension
// e2e fixtures are: an install refuses a symlink anywhere in the tree, so the dependencies are
// linked into the BUILD project only and the bundle carries them.
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { REPO, runCommand } from "./eval-fixture-package.ts";

export const HANDSHAKE_FIXTURE_ID = "e2e.hsecho";
export const HANDSHAKE_FIXTURE_SERVICE_ID = "ext_e2e_hsecho";
export const BAD_HELLO_FIXTURE_ID = "e2e.hsbadhello";
export const BAD_HELLO_FIXTURE_SERVICE_ID = "ext_e2e_hsbadhello";

/** One case over `echo`: its JSON reply carries the input text back, whatever the pid is. */
const SUITE = {
  format: 1,
  name: "handshake",
  cases: [
    {
      name: "echo-text",
      tool: "echo",
      input: { text: "hi" },
      expect: { rubric: "json-match", value: { text: "hi" } },
    },
  ],
};

/** The nearest `node_modules/<pkg>` at or above `from` (see user-mcp.e2e.test.ts). */
function installedPackageDir(pkg: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", ...pkg.split("/"));
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) throw new Error(`${pkg} is not installed at or above ${from}`);
  }
}

/** The entry. `badHello` writes a non-JSON line first, so the gateway's role sees no hello. */
function entrySource(badHello: boolean): string {
  return `import { Readable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NdjsonLineReader, performHandshake } from "@nimbus-dev/sdk/ipc";
import { z } from "zod";

const stdinChunks = process.stdin[Symbol.asyncIterator]();
async function readChunk() {
  const next = await stdinChunks.next();
  return next.done === true ? null : new Uint8Array(next.value);
}
const frameOf = (line) => Buffer.from(line + "\\n", "utf8");

${badHello ? 'process.stdout.write("not json\\n");\n' : ""}const reader = new NdjsonLineReader();
const result = await performHandshake(
  { read: readChunk, write: async (chunk) => { process.stdout.write(chunk); } },
  { localVersions: ["1"], reader },
);
if (!result.ok) {
  process.stderr.write("handshake refused: " + result.reason + "\\n");
  process.exitCode = 20;
  await stdinChunks.return?.(undefined);
} else {
  const replay = Readable.from(
    (async function* () {
      for (const frame of result.pending) yield frameOf(frame);
      for (;;) {
        const next = await stdinChunks.next();
        if (next.done === true) break;
        for (const frame of reader.push(new Uint8Array(next.value))) yield frameOf(frame);
      }
      for (const frame of reader.flushFrames().frames) yield frameOf(frame);
    })(),
    { objectMode: false },
  );
  const server = new McpServer({ name: "hsecho", version: "1.0.0" });
  server.registerTool(
    "echo",
    { description: "Echo the text with this server's pid", inputSchema: { text: z.string() } },
    async ({ text }) => ({
      content: [{ type: "text", text: JSON.stringify({ text, pid: process.pid }) }],
    }),
  );
  await server.connect(new StdioServerTransport(replay, process.stdout));
}
`;
}

async function buildOne(project: string, pkg: string, id: string, badHello: boolean) {
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "index.ts"), entrySource(badHello), "utf8");
  const build = await runCommand(
    ["bun", "build", "src/index.ts", "--target=bun", "--outfile", join(pkg, "dist", "index.js")],
    project,
  );
  if (build.code !== 0) {
    throw new Error(`bun build exited ${build.code}:\n${build.stdout}\n${build.stderr}`);
  }
  const manifest = { id, version: "1.0.0", entry: "dist/index.js", contractVersions: ["1"] };
  writeFileSync(join(pkg, "nimbus.extension.json"), JSON.stringify(manifest, null, 2), "utf8");
  mkdirSync(join(pkg, "evals"), { recursive: true });
  writeFileSync(join(pkg, "evals", "basic.eval.json"), JSON.stringify(SUITE, null, 2), "utf8");
}

/** Builds both packages under `root`; returns their directories. Nothing is written elsewhere. */
export async function buildHandshakeFixturePackages(
  root: string,
): Promise<{ good: string; badHello: string }> {
  const good = join(root, "pkg-good");
  const badHello = join(root, "pkg-bad-hello");
  const links: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["@modelcontextprotocol/sdk", ["@modelcontextprotocol", "sdk"]],
    ["@nimbus-dev/sdk", ["@nimbus-dev", "sdk"]],
    ["zod", ["zod"]],
  ];
  // Resolved from the CLI package, which depends on all three (as the scaffold the CLI emits does).
  const from = join(REPO, "packages", "cli");
  for (const [project, pkg, id, bad] of [
    [join(root, "build-good"), good, HANDSHAKE_FIXTURE_ID, false],
    [join(root, "build-bad-hello"), badHello, BAD_HELLO_FIXTURE_ID, true],
  ] as const) {
    for (const [name, parts] of links) {
      const at = join(project, "node_modules", ...parts);
      mkdirSync(dirname(at), { recursive: true });
      symlinkSync(realpathSync(installedPackageDir(name, from)), at, "junction");
    }
    await buildOne(project, pkg, id, bad);
  }
  return { good, badHello };
}
