/**
 * The macOS ad hoc re-sign of the LOCAL builds (final review M-6). Building or signing for real is
 * too slow and must never run codesign here (and not at all off macOS), so the argv is checked as a
 * value and the call sites as source: the darwin guard, the exact call, and its place right after
 * the compile.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { adhocSignCommand } from "./adhoc-sign.ts";

const REPO = join(import.meta.dir, "..", "..");
const read = (...parts: string[]): string => readFileSync(join(REPO, ...parts), "utf8");

/** Why `src`'s re-sign is wrong, or `[]`: it must follow `compiled`, sit in a darwin-only block, and be `call`. */
function resignViolations(src: string, compiled: string, call: string): string[] {
  const out: string[] = [];
  const compileAt = src.indexOf(compiled);
  const signAt = src.indexOf(call);
  if (compileAt === -1) out.push(`no compile step (${compiled})`);
  if (signAt === -1) out.push(`no re-sign call (${call})`);
  if (out.length > 0) return out;
  if (signAt < compileAt) out.push("the re-sign runs before the compile");
  if (src.indexOf("adhocSignCommand(", signAt + 1) !== -1) out.push("more than one re-sign call");
  const guard = src.lastIndexOf('if (process.platform === "darwin") {', signAt);
  if (guard === -1 || guard < compileAt) out.push("the re-sign is not inside a darwin-only block");
  else if (src.slice(guard, signAt).includes("}"))
    out.push("the darwin block closes before the re-sign");
  return out;
}

describe("adhocSignCommand", () => {
  test("is an ad hoc codesign with the identifier, the path last", () => {
    expect(adhocSignCommand("/stage/nimbus-gateway", "dev.nimbus.gateway")).toEqual([
      "codesign",
      "--force",
      "-s",
      "-",
      "--identifier",
      "dev.nimbus.gateway",
      "/stage/nimbus-gateway",
    ]);
  });
});

describe("local builds re-sign on macOS right after the compile", () => {
  test("packages/gateway/compile-gateway.ts (bun run build in packages/gateway)", () => {
    const src = read("packages", "gateway", "compile-gateway.ts");
    expect(
      resignViolations(
        src,
        'join("..", "..", "dist", "nimbus-gateway")',
        'adhocSignCommand(outfileAbs, "dev.nimbus.gateway")',
      ),
    ).toEqual([]);
    // The re-sign is checked: a failed codesign fails the build.
    expect(src).toContain("process.exit(sign.status ?? 1);");
  });

  test("scripts/compile-cli.ts, which packages/cli's build script runs", () => {
    const pkg = JSON.parse(read("packages", "cli", "package.json")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build"]).toBe("bun ../../scripts/compile-cli.ts");
    expect(
      resignViolations(
        read("scripts", "compile-cli.ts"),
        '"--compile",',
        'adhocSignCommand(join(cliPkgDir, "dist", "nimbus"), "dev.nimbus.cli")',
      ),
    ).toEqual([]);
  });

  test("the check can fail", () => {
    const compile = "compile();";
    const call = 'adhocSignCommand(p, "id")';
    const good = `${compile}\nif (process.platform === "darwin") {\n  run(${call});\n}`;
    expect(resignViolations(good, compile, call)).toEqual([]);
    expect(resignViolations(`${compile}\nrun(${call});`, compile, call)).toEqual([
      "the re-sign is not inside a darwin-only block",
    ]);
    expect(
      resignViolations(
        `if (process.platform === "darwin") {\n  run(${call});\n}\n${compile}`,
        compile,
        call,
      ),
    ).toEqual([
      "the re-sign runs before the compile",
      "the re-sign is not inside a darwin-only block",
    ]);
    expect(
      resignViolations(
        `${compile}\nif (process.platform === "darwin") {\n  x();\n}\nrun(${call});`,
        compile,
        call,
      ),
    ).toEqual(["the darwin block closes before the re-sign"]);
    expect(resignViolations(`${good}\nrun(${call});`, compile, call)).toEqual([
      "more than one re-sign call",
    ]);
    expect(resignViolations(compile, compile, call)).toEqual([`no re-sign call (${call})`]);
  });
});
