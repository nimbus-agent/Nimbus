#!/usr/bin/env bun

/**
 * Task 1.7 — acceptance: the census must reproduce the four confirmed bugs.
 *
 * This is the test that decides whether the census (`collectLaneCensus`, Task 1.6) is real. It
 * runs against the actual repo tree, not fixtures — the same `packages/gateway/src/**` corpus
 * `check-index-lane-coverage.ts`'s `run()` scans, collected the same way (`iterateSourceFiles()`
 * filtered to that prefix) so the numbers here are the numbers the shipped artifact reports.
 *
 * Four bugs are the reason this gate exists, confirmed by hand against the shipped artifact
 * (`docs/structure-audit/index-lane-census.json`):
 *   - `expert.ts` read `item.type = 'commit'` — no writer in the corpus ever wrote that
 *     type (a dead lane: `graph_entity` writes `commit`, `item` never does). Fixed by PR A2, which
 *     points the lane at the filesystem connector's `git_commit` rows.
 *   - `preflight.ts` read `item.metadata.workflow_name` and `branch` scoped to `ci_run` — no writer
 *     emitted `workflow_name` and only `circleci` emitted `branch`. Fixed by PR A1's writer contract;
 *     the census stays blind to builder-made keys until PR A3 (see the two preflight tests below).
 *   - `premortem.ts:199`/`:205` read `item.metadata.opened_at_ms` on `pr`-scoped rows — no `pr`
 *     writer emits it (the key exists on other types, e.g. `dora.ts`'s matched read, but never on
 *     `pr` — this is the per-type-scoping guard, not a global-key check).
 *
 * Per the task brief: if any of the four fails, the fix belongs in the extractor
 * (`check-index-lane-coverage.ts` or `lane-census/*.ts`), never in this assertion — weakening the
 * assertion to match a broken implementation is how this gate becomes theatre.
 *
 * Bun test files are synchronous top-level scripts but a module itself may use top-level await,
 * so the (I/O-bearing) collection happens at module scope, once, and the `describe` body below
 * only reads the already-built `census` — never awaits inside a `describe`/`test` callback.
 */

import { describe, expect, test } from "bun:test";
import { collectLaneCensus } from "./check-index-lane-coverage.ts";
import type { FileEntry } from "./check-nimbus-invariants.ts";
import { contractEmissions } from "./lane-census/contract-emissions.ts";
import { iterateSourceFiles } from "./lib.ts";

const files: FileEntry[] = [];
for await (const f of iterateSourceFiles()) {
  if (!f.relPath.startsWith("packages/gateway/src/")) continue;
  files.push({ relPath: f.relPath, contents: f.contents });
}

const census = collectLaneCensus(files, { contractEmissions: contractEmissions() });

describe("lane census over the real tree", () => {
  const unmatchedAt = (value: string, file: string) =>
    census.unmatchedItemReads.filter((r) => r.value === value && r.file.endsWith(file));

  // Fixed by PR A2: the lane now reads the filesystem connector's `git_commit` rows. This case
  // MUST still fail if a read of the never-written `commit` item type is reintroduced in
  // expert.ts, so it asserts on the reads actually collected, not merely on an empty list.
  // The expert agent is `agents/expert.ts` and the lanes under `agents/expert/`.
  const isExpert = (file: string): boolean =>
    file.endsWith("agents/expert.ts") || file.includes("agents/expert/");
  test("expert.ts reads no dead commit item type; its git_commit read matches the filesystem writer", () => {
    const unmatchedInExpert = (value: string) =>
      census.unmatchedItemReads.filter((r) => r.value === value && isExpert(r.file));
    expect(unmatchedInExpert("commit")).toHaveLength(0);
    expect(
      census.reads.some((r) => r.table === "item" && r.value === "commit" && isExpert(r.file)),
    ).toBe(false);

    const gitCommitReads = census.reads.filter(
      (r) => r.table === "item" && r.value === "git_commit" && isExpert(r.file),
    );
    expect(gitCommitReads.length).toBeGreaterThan(0);
    expect(unmatchedInExpert("git_commit")).toHaveLength(0);
    // ...because a writer exists (a vacuous "matched" would pass with no writer at all).
    expect(
      census.writes.some((w) => w.service === "filesystem" && w.itemType === "git_commit"),
    ).toBe(true);
  });

  // PR A1 (index lane contract) fixed the preflight bug these two tests were written to catch, and
  // PR A3 taught the census the contract: the A1 emitted-keys tables enter it as writer rows
  // (`line: 0`). Both reads are now honest PARTIALS — not dead lanes — because not every ci_run
  // provider emits the key; the gap is disclosed by `ci_not_evaluable` / by design (Task 12 exempts
  // them). The read sites are located by their SQL text, not by line number, because the
  // query was rewritten in A1 (failure filter moved out of the ranking CTE, repo scoping added).
  const preflightSrc =
    files.find((f) => f.relPath.endsWith("preflight/preflight.ts"))?.contents ?? "";
  const lineOf = (needle: string): number =>
    preflightSrc.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

  test("preflight's workflow_name read is a partial naming the providers that emit it", () => {
    const line = lineOf("'$.workflow_name'");
    expect(line).toBeGreaterThan(0);
    const hits = unmatchedAt("workflow_name", "preflight/preflight.ts");
    const hit = hits.find((h) => h.line === line);
    expect(hit?.matchState).toBe("partial");
    expect(hit?.partialCoverage).toEqual(["azure_devops", "github_actions", "jenkins"]);
  });

  test("preflight's branch filter is a partial naming the providers that emit it", () => {
    const line = lineOf("'$.branch') = ?");
    expect(line).toBeGreaterThan(0);
    const hits = unmatchedAt("branch", "preflight/preflight.ts");
    const hit = hits.find((h) => h.line === line);
    expect(hit?.matchState).toBe("partial");
    expect(hit?.partialCoverage).toEqual(["azure_devops", "circleci", "github_actions", "gitlab"]);
  });

  test("premortem's pr-scoped opened_at_ms reads are matched by the PR contract, and dora's too", () => {
    // Every `pr` writer now emits `opened_at_ms` through `buildPrMetadata`, so the reads that were
    // once the per-type-scoping proof case are matched. Located by SQL text, not line number.
    // Pre-mortem is `agents/premortem.ts` and the modules under `agents/premortem/`.
    const premortemFiles = files.filter(
      (f) => f.relPath.endsWith("agents/premortem.ts") || f.relPath.includes("/agents/premortem/"),
    );
    expect(premortemFiles.length).toBeGreaterThan(1);
    const readSites = premortemFiles.flatMap((f) =>
      f.contents
        .split(/\r?\n/)
        .flatMap((l, i) =>
          l.includes("json_extract(metadata, '$.opened_at_ms')")
            ? [{ file: f.relPath, line: i + 1 }]
            : [],
        ),
    );
    expect(readSites.length).toBeGreaterThanOrEqual(2);
    for (const { file, line } of readSites) {
      // Collected first: "not unmatched" alone would pass vacuously if these reads stopped being
      // collected at all (final review M-6).
      expect(
        census.reads.some(
          (r) =>
            r.table === "item" &&
            r.kind === "metadata-key" &&
            r.value === "opened_at_ms" &&
            r.file === file &&
            r.line === line,
        ),
        `${file}:${line}`,
      ).toBe(true);
      expect(
        unmatchedAt("opened_at_ms", file).some((h) => h.line === line),
        `${file}:${line}`,
      ).toBe(false);
    }

    // DORA is `metrics/dora.ts` and the modules under `metrics/dora/`.
    const isDora = (file: string): boolean =>
      file.endsWith("metrics/dora.ts") || file.includes("/metrics/dora/");
    const doraUnmatched = census.unmatchedItemReads.filter(
      (r) => r.value === "opened_at_ms" && isDora(r.file),
    );
    expect(doraUnmatched).toHaveLength(0);

    const doraReads = census.reads.filter((r) => r.value === "opened_at_ms" && isDora(r.file));
    expect(doraReads.length).toBeGreaterThan(0);
  });

  test("no writer from demo/ is counted — the vacuous-pass guard", () => {
    expect(census.writes.some((w) => w.file.includes("/demo/"))).toBe(false);
  });

  test("graph_entity's commit read is carried in reads but never gated in unmatchedItemReads", () => {
    const graphCommitReads = census.reads.filter(
      (r) => r.table === "graph_entity" && r.value === "commit",
    );
    expect(graphCommitReads.length).toBeGreaterThan(0);

    const graphInUnmatched = census.unmatchedItemReads.filter((r) => r.table === "graph_entity");
    expect(graphInUnmatched).toHaveLength(0);
  });

  test("ambiguity is disclosed, not hidden: every read counted as ambiguous is named", () => {
    expect(census.unscopedReads.length).toBeGreaterThan(0);
    expect(census.ambiguousReadCount).toBe(census.unscopedReads.length);
  });

  test("the corpus is non-trivial — a magnitude bound, not an exact count", () => {
    // Deliberately loose: exact totals move whenever anyone adds a query elsewhere in the repo,
    // and a test that reds on unrelated work gets deleted rather than fixed. These bounds exist
    // only to catch a collection that silently returned nothing (e.g. a broken glob).
    expect(census.reads.length).toBeGreaterThan(50);
    expect(census.writes.length).toBeGreaterThan(20);
    // Contract rows (`line: 0`) are present — a broken import of the A1 tables would drop them.
    expect(census.writes.some((w) => w.line === 0)).toBe(true);
    // No lower bound on `unmatchedItemReads`: shrinking it is the whole point of the census.
  });
});
