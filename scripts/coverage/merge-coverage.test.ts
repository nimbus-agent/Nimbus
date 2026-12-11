import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { combineShardsToJson, mergeShardsToLcov } from "./merge-coverage.ts";

// A minimal istanbul fileCoverage for an absolute file with one covered line
// and one branch (one outcome taken, one not).
function fc(absPath: string) {
  return {
    path: absPath,
    statementMap: { "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } },
    s: { "0": 1 },
    fnMap: {},
    f: {},
    branchMap: { "0": { type: "if", line: 1, loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, locations: [{ start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }] } },
    b: { "0": [1, 0] },
  };
}

describe("mergeShardsToLcov", () => {
  test("merges shards and writes a repo-root-relative lcov with BRDA", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "cov-merge-"));
    const tmp = join(repoRoot, "coverage", ".nyc-tmp");
    mkdirSync(tmp, { recursive: true });
    const abs = join(repoRoot, "packages", "gateway", "src", "a.ts");
    writeFileSync(join(tmp, "111.json"), JSON.stringify({ [abs]: fc(abs) }));

    const result = mergeShardsToLcov(repoRoot);
    expect(result).toBe(1);

    const out = join(repoRoot, "coverage", "lcov.info");
    expect(existsSync(out)).toBe(true);
    const text = readFileSync(out, "utf8");
    expect(text).toContain("SF:packages/gateway/src/a.ts");
    expect(text).toContain("BRDA:");

    // Shard dir must be cleaned up after merge (Fix I1).
    expect(existsSync(tmp)).toBe(false);
  });

  test("skips corrupt shards and still writes lcov for valid ones", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "cov-merge-corrupt-"));
    const tmp = join(repoRoot, "coverage", ".nyc-tmp");
    mkdirSync(tmp, { recursive: true });
    const abs = join(repoRoot, "packages", "gateway", "src", "b.ts");
    // One valid shard.
    writeFileSync(join(tmp, "222.json"), JSON.stringify({ [abs]: fc(abs) }));
    // One corrupt shard — must be skipped with a warning, not abort the merge.
    writeFileSync(join(tmp, "bad.json"), "not json{");

    const result = mergeShardsToLcov(repoRoot);
    // Only the valid shard counted.
    expect(result).toBe(1);

    const out = join(repoRoot, "coverage", "lcov.info");
    expect(existsSync(out)).toBe(true);
    const text = readFileSync(out, "utf8");
    expect(text).toContain("SF:");

    // Shard dir must still be cleaned up even when a shard was skipped.
    expect(existsSync(tmp)).toBe(false);
  });

  test("combined per-runner maps merge into the same lcov as the raw shards (cross-job round trip)", () => {
    // CI's Linux shards each combine their own per-worker maps (`--json`), and the gate job puts
    // the combined maps back under coverage/.nyc-tmp/ for the plain merge. Hits on a file two
    // runners both loaded must ADD, and a file only one runner loaded must survive.
    const repoRoot = mkdtempSync(join(tmpdir(), "cov-merge-roundtrip-"));
    const tmp = join(repoRoot, "coverage", ".nyc-tmp");
    const shared = join(repoRoot, "packages", "gateway", "src", "shared.ts");
    const onlyB = join(repoRoot, "packages", "gateway", "src", "only-b.ts");
    const runnerOut = join(repoRoot, "runner-out");

    // Runner A: two workers, both loaded `shared.ts`.
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "a1.json"), JSON.stringify({ [shared]: fc(shared) }));
    writeFileSync(join(tmp, "a2.json"), JSON.stringify({ [shared]: fc(shared) }));
    expect(combineShardsToJson(repoRoot, join(runnerOut, "a.json"))).toBe(2);
    expect(existsSync(tmp)).toBe(false);

    // Runner B: `shared.ts` once more, and `only-b.ts`.
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "b1.json"), JSON.stringify({ [shared]: fc(shared), [onlyB]: fc(onlyB) }));
    expect(combineShardsToJson(repoRoot, join(runnerOut, "b.json"))).toBe(1);

    // The gate job: both combined maps back into the shard directory, then the plain merge.
    mkdirSync(tmp, { recursive: true });
    for (const name of ["a.json", "b.json"]) {
      writeFileSync(join(tmp, name), readFileSync(join(runnerOut, name), "utf8"));
    }
    expect(mergeShardsToLcov(repoRoot)).toBe(2);
    const text = readFileSync(join(repoRoot, "coverage", "lcov.info"), "utf8");
    expect(text).toContain("SF:packages/gateway/src/shared.ts");
    expect(text).toContain("SF:packages/gateway/src/only-b.ts");
    // `shared.ts` line 1 was hit once by each of three workers across the two runners.
    const sharedRecord = text.split("end_of_record").find((r) => r.includes("SF:packages/gateway/src/shared.ts")) ?? "";
    expect(sharedRecord).toContain("DA:1,3");
  });

  test("--json mode writes nothing when there are no shards", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "cov-merge-json-none-"));
    const out = join(repoRoot, "out", "combined.json");
    expect(combineShardsToJson(repoRoot, out)).toBe(0);
    expect(existsSync(out)).toBe(false);
  });

  test("returns 0 without throwing when there is no shard directory", () => {
    // No coverage/.nyc-tmp exists. The merge attempts the scan and tolerates the
    // missing dir (ENOENT) rather than pre-checking with existsSync (TOCTOU).
    const repoRoot = mkdtempSync(join(tmpdir(), "cov-merge-none-"));
    expect(mergeShardsToLcov(repoRoot)).toBe(0);
  });
});
