import { describe, expect, test } from "bun:test";
import {
  candidatesOf,
  parseEvalResults,
  registryScoreOf,
  runEvalInstalled,
} from "./eval-installed.ts";
import {
  errEntry,
  harness,
  info,
  listOf,
  okEntry,
  report,
  row,
  tableRows,
  ver,
} from "./testing/eval-installed.test-helpers.ts";

describe("candidatesOf", () => {
  test("keeps enabled extensions; drops disabled and starter packs; absent kind is an extension", () => {
    const errs: string[] = [];
    const out = candidatesOf(
      listOf(
        row("a/one", { source_registry: "official" }),
        row("a/off", { enabled: 0 }),
        row("a/pack", { kind: "starter-pack" }),
        { id: "a/old", version: "2.0.0", enabled: 1 },
      ),
      (s) => errs.push(s),
    );
    expect(out).toEqual([
      { id: "a/one", version: "1.0.0", source_registry: "official" },
      { id: "a/old", version: "2.0.0", source_registry: null },
    ]);
    expect(errs).toEqual([]);
  });

  test("a malformed row is skipped with a stderr note, never trusted", () => {
    const errs: string[] = [];
    const out = candidatesOf(
      listOf(
        "nope",
        null,
        { id: 3, version: "1", enabled: 1 },
        { id: "a/x", enabled: 1 },
        { id: "a/y", version: "1", enabled: "1" },
        { id: "a/z", version: "1", enabled: 1, kind: 7 },
        { id: "a/w", version: "1", enabled: 1, source_registry: 9 },
        { id: "  ", version: "1", enabled: 1 },
        row("a/good"),
      ),
      (s) => errs.push(s),
    );
    expect(out).toEqual([{ id: "a/good", version: "1.0.0", source_registry: null }]);
    expect(errs).toHaveLength(8);
  });

  test("empty or whitespace source_registry is a local install", () => {
    const out = candidatesOf(
      listOf(row("a/e", { source_registry: "" }), row("a/w", { source_registry: "  \t" })),
      () => {},
    );
    expect(out?.map((c) => c.source_registry)).toEqual([null, null]);
  });

  test.each([["nope"], [null], [{}], [{ extensions: "x" }], [[]]])(
    "a malformed top-level answer is null (%p)",
    (raw) => {
      expect(candidatesOf(raw, () => {})).toBeNull();
    },
  );
});

describe("parseEvalResults", () => {
  test("one entry per requested id in order", () => {
    const raw = { results: [okEntry("a", "1", 5), errEntry("b", "ERR_EVAL_NO_SUITES")] };
    const out = parseEvalResults(raw, ["a", "b"]);
    expect(out?.map((e) => e.id)).toEqual(["a", "b"]);
  });

  test.each([
    ["short", { results: [okEntry("a", "1", 5)] }],
    ["reordered", { results: [errEntry("b", "E"), okEntry("a", "1", 5)] }],
    ["foreign id", { results: [okEntry("a", "1", 5), errEntry("c", "E")] }],
    [
      "bad report",
      {
        results: [
          { ...okEntry("a", "1", 5), report: { ...report(5, 10), score: 99 } },
          errEntry("b", "E"),
        ],
      },
    ],
    ["not an object", 7],
  ])("rejects %s", (_n, raw) => {
    expect(parseEvalResults(raw, ["a", "b"])).toBeNull();
  });
});

describe("registryScoreOf", () => {
  test("the evaluated version's valid score", () => {
    expect(registryScoreOf(info("r", [ver("1.0.0", { score: 80 })]), "1.0.0")).toEqual({
      score: 80,
    });
  });

  test.each([
    ["version absent", info("r", [ver("2.0.0", { score: 90 })]), "version not in the registry"],
    ["quality null", info("r", [ver("1.0.0", null)]), "not evaluated"],
    ["quality absent", info("r", [{ version: "1.0.0" }]), "not evaluated"],
    [
      "qualityInvalid",
      info("r", [ver("1.0.0", { score: 80 }, { qualityInvalid: "bad sig" })]),
      "invalid score",
    ],
    ["score string", info("r", [ver("1.0.0", { score: "87" })]), "invalid score"],
    ["score 101", info("r", [ver("1.0.0", { score: 101 })]), "invalid score"],
    ["score 1.5", info("r", [ver("1.0.0", { score: 1.5 })]), "invalid score"],
    ["no versions", { registry: "r" }, "invalid score"],
    ["not an object", "x", "invalid score"],
  ])("%s", (_n, raw, note) => {
    expect(registryScoreOf(raw, "1.0.0")).toEqual({ note });
  });
});

describe("runEvalInstalled", () => {
  test("no candidates: prints a note, exit 0, only extension.list called", async () => {
    const h = harness({ list: listOf(row("a/off", { enabled: 0 })) });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(h.methods()).toEqual(["extension.list"]);
    expect(h.logs).toEqual(["no installed extension to evaluate"]);
  });

  test("no candidates with --json prints {threshold, results: []}", async () => {
    const h = harness({ list: listOf() });
    expect(await runEvalInstalled({ threshold: 7, json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual({ threshold: 7, results: [] });
    expect(h.logs).toHaveLength(1);
  });

  test("51 candidates: ERR_EVAL_TOO_MANY_EXTENSIONS, exit 2, no extension.eval", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => row(`a/e${i}`));
    const h = harness({ list: listOf(...rows) });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    expect(h.methods()).toEqual(["extension.list"]);
    const err = h.errs.join("\n");
    expect(err).toContain("ERR_EVAL_TOO_MANY_EXTENSIONS");
    expect(err).toContain("51");
    expect(err).toContain("--extension <id>");
    const j = harness({ list: listOf(...rows) });
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(2);
    const doc = JSON.parse(j.logs[0] ?? "");
    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe("ERR_EVAL_TOO_MANY_EXTENSIONS");
    expect(doc.error.message).toContain("51");
  });

  test("50 candidates are evaluated in one call", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(`a/e${i}`));
    const h = harness({
      list: listOf(...rows),
      evalFn: (ids) => ({ results: ids.map((id) => errEntry(id, "ERR_EVAL_NO_SUITES")) }),
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(h.methods()).toEqual(["extension.list", "extension.eval"]);
  });

  test("a malformed extension.list answer: ERR_EVAL_BAD_RESPONSE, exit 2, no extension.eval", async () => {
    const h = harness({ list: { nope: true } });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    expect(h.methods()).toEqual(["extension.list"]);
    expect(h.errs.join("\n")).toContain("ERR_EVAL_BAD_RESPONSE");
    const j = harness({ list: null });
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(2);
    expect(JSON.parse(j.logs[0] ?? "").error.code).toBe("ERR_EVAL_BAD_RESPONSE");
  });

  test("extension.list throwing is ERR_EVAL_IPC", async () => {
    const h = harness({ list: new Error("socket closed") });
    expect(await runEvalInstalled({ threshold: 5, json: true }, h.deps)).toBe(2);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_IPC", message: "socket closed" },
    });
  });

  function happy() {
    return harness({
      list: listOf(
        row("a/same", { source_registry: "official" }),
        row("a/worse", { source_registry: "community" }),
        row("a/local"),
        row("a/nosuite"),
      ),
      evalAnswer: {
        results: [
          okEntry("a/same", "1.0.0", 8),
          okEntry("a/worse", "2.0.0", 7),
          okEntry("a/local", "1.0.0", 9),
          errEntry("a/nosuite", "ERR_EVAL_NO_SUITES", "no evals/ directory"),
        ],
      },
      info: {
        "official/a/same": info("official", [ver("1.0.0", { score: 80, cases: 10, passed: 8 })]),
        "community/a/worse": info("community", [ver("2.0.0", { score: 80, cases: 10, passed: 8 })]),
      },
    });
  }

  test("happy path: one approval, registry reads after it, regression exits 1", async () => {
    const h = happy();
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(1);
    expect(h.calls).toEqual([
      { method: "extension.list", params: {} },
      {
        method: "extension.eval",
        params: { ids: ["a/same", "a/worse", "a/local", "a/nosuite"] },
      },
      // `liveness: false`: a score-only lookup makes no liveness request.
      { method: "registry.info", params: { id: "a/same", registry: "official", liveness: false } },
      {
        method: "registry.info",
        params: { id: "a/worse", registry: "community", liveness: false },
      },
    ]);
    expect(h.logs[0]?.split(/\s+/)).toEqual([
      "id",
      "version",
      "local",
      "registry",
      "delta",
      "status",
    ]);
    const rows = tableRows(h.logs);
    expect(rows[0]).toEqual(["a/same", "1.0.0", "80", "80 (official)", "0", "ok"]);
    expect(rows[1]).toEqual(["a/worse", "2.0.0", "70", "80 (community)", "-10", "REGRESSION"]);
    expect(rows[2]).toEqual([
      "a/local",
      "1.0.0",
      "90",
      "—",
      "—",
      "no registry score: local install",
    ]);
    expect(rows[3]).toEqual(["a/nosuite", "1.0.0", "—", "—", "—", "no eval suites"]);
    expect(h.logs.at(-1)).toBe("threshold 5: 1 regression(s) in 2 compared");
    expect(h.errs).toEqual([]);
  });

  test("happy path --json: exactly one document of the documented shape", async () => {
    const h = happy();
    expect(await runEvalInstalled({ threshold: 5, json: true }, h.deps)).toBe(1);
    expect(h.logs).toHaveLength(1);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual({
      threshold: 5,
      results: [
        {
          id: "a/same",
          version: "1.0.0",
          local: 80,
          registry: { name: "official", score: 80 },
          delta: 0,
          status: "ok",
        },
        {
          id: "a/worse",
          version: "2.0.0",
          local: 70,
          registry: { name: "community", score: 80 },
          delta: -10,
          status: "regression",
        },
        {
          id: "a/local",
          version: "1.0.0",
          local: 90,
          registry: null,
          registryNote: "local install",
          delta: null,
          status: "no-registry-score",
        },
        {
          id: "a/nosuite",
          version: "1.0.0",
          local: null,
          registry: null,
          registryNote: "local install",
          delta: null,
          status: "no-suites",
        },
      ],
    });
  });
});

describe("parseEvalResults malformed failure entries", () => {
  test.each([
    ["a missing error object", { id: "a", ok: false }],
    ["a non-string error code", { id: "a", ok: false, error: { code: 1, message: "m" } }],
    ["a non-string error message", { id: "a", ok: false, error: { code: "E", message: 2 } }],
    ["an ok flag that is neither true nor false", { id: "a", ok: "yes" }],
    ["an ok entry with no version", { id: "a", ok: true, report: {} }],
  ])("%s is rejected", (_n, entry) => {
    expect(parseEvalResults({ results: [entry] }, ["a"])).toBeNull();
  });

  test("a failure entry without a version keeps a null version", () => {
    const out = parseEvalResults(
      { results: [{ id: "a", ok: false, error: { code: "E", message: "m" } }] },
      ["a"],
    );
    expect(out).toEqual([
      { id: "a", version: null, ok: false, error: { code: "E", message: "m" } },
    ]);
  });
});
