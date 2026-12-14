/**
 * The PDF extract role's no-eval guarantee rests on the bundled pdf.js having no
 * `isEvalSupported` switch and no `new Function(` (verified for unpdf 3.1.0). These tests pin that:
 * the gateway depends on an exact unpdf version, and the installed dist carries neither marker. A
 * bump that reintroduces either must be re-reviewed, not merged by a bulk update.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EVAL_MARKERS = ["new Function(", "isEvalSupported"] as const;

function evalMarkersIn(source: string): string[] {
  return EVAL_MARKERS.filter((m) => source.includes(m));
}

function unpdfRoot(): string {
  // `unpdf` resolves to `<root>/dist/index.mjs`.
  return dirname(dirname(fileURLToPath(import.meta.resolve("unpdf"))));
}

describe("unpdf no-eval guarantee", () => {
  test("the marker scan detects both markers", () => {
    expect(evalMarkersIn("const f = new Function('a', 'return a');")).toEqual(["new Function("]);
    expect(evalMarkersIn("isEvalSupported: true")).toEqual(["isEvalSupported"]);
    expect(evalMarkersIn("const x = 1;")).toEqual([]);
  });

  test("the gateway pins unpdf to the exact installed version", () => {
    const gatewayPkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    const installed = JSON.parse(readFileSync(join(unpdfRoot(), "package.json"), "utf8")) as {
      version: string;
    };
    expect(gatewayPkg.dependencies["unpdf"]).toBe(installed.version);
  });

  test("no installed unpdf dist file contains new Function( or isEvalSupported", () => {
    const dist = join(unpdfRoot(), "dist");
    const scripts = readdirSync(dist).filter((f) => /\.(m?js|cjs)$/.test(f));
    expect(scripts.length).toBeGreaterThan(0);
    const hits = scripts.flatMap((f) =>
      evalMarkersIn(readFileSync(join(dist, f), "utf8")).map((m) => `${f}: ${m}`),
    );
    expect(hits).toEqual([]);
  });
});
