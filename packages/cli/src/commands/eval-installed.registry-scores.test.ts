import { describe, expect, test } from "bun:test";
import { runEvalInstalled } from "./eval-installed.ts";
import {
  errEntry,
  harness,
  info,
  listOf,
  okEntry,
  row,
  type Script,
  tableRows,
  ver,
} from "./testing/eval-installed.test-helpers.ts";

describe("runEvalInstalled", () => {
  function oneRegistry(local: number, registry: unknown, threshold: number, qExtra = {}) {
    const h = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", local, 100)] },
      info: { "r/a/x": info("r", [ver("1.0.0", registry, qExtra)]) },
    });
    return { h, run: () => runEvalInstalled({ threshold, json: true }, h.deps) };
  }

  test("threshold boundary: registry - local == threshold is ok; threshold+1 regresses", async () => {
    const at = oneRegistry(75, { score: 80 }, 5);
    expect(await at.run()).toBe(0);
    expect(JSON.parse(at.h.logs[0] ?? "").results[0].status).toBe("ok");
    const over = oneRegistry(74, { score: 80 }, 5);
    expect(await over.run()).toBe(1);
    expect(JSON.parse(over.h.logs[0] ?? "").results[0]).toMatchObject({
      status: "regression",
      delta: -6,
    });
  });

  test("--threshold 0: any drop regresses, equal is ok", async () => {
    const drop = oneRegistry(79, { score: 80 }, 0);
    expect(await drop.run()).toBe(1);
    const equal = oneRegistry(80, { score: 80 }, 0);
    expect(await equal.run()).toBe(0);
  });

  test("--threshold 100: never a regression", async () => {
    const r = oneRegistry(0, { score: 100 }, 100);
    expect(await r.run()).toBe(0);
  });

  test("local above registry is +N and ok", async () => {
    const h = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 9)] },
      info: { "r/a/x": info("r", [ver("1.0.0", { score: 80 })]) },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(tableRows(h.logs)[0]).toEqual(["a/x", "1.0.0", "90", "80 (r)", "+10", "ok"]);
  });

  test("version mismatch never borrows another version's score", async () => {
    const newerOnly = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 1)] },
      info: { "r/a/x": info("r", [ver("2.0.0", { score: 100 })]) },
    });
    expect(await runEvalInstalled({ threshold: 5, json: true }, newerOnly.deps)).toBe(0);
    expect(JSON.parse(newerOnly.logs[0] ?? "").results[0]).toMatchObject({
      registry: null,
      registryNote: "version not in the registry",
      status: "no-registry-score",
    });
    const unscored = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 1)] },
      info: { "r/a/x": info("r", [ver("2.0.0", { score: 100 }), ver("1.0.0", null)]) },
    });
    expect(await runEvalInstalled({ threshold: 5, json: true }, unscored.deps)).toBe(0);
    expect(JSON.parse(unscored.logs[0] ?? "").results[0].registryNote).toBe("not evaluated");
  });

  test.each([
    ["quality null", null, {}, "not evaluated"],
    ["qualityInvalid", { score: 80 }, { qualityInvalid: "signature" }, "invalid score"],
    ["string score", { score: "87" }, {}, "invalid score"],
  ])("%s gives no registry score, exit unaffected", async (_n, quality, extra, note) => {
    const r = oneRegistry(10, quality, 5, extra);
    expect(await r.run()).toBe(0);
    expect(JSON.parse(r.h.logs[0] ?? "").results[0]).toMatchObject({
      registry: null,
      registryNote: note,
      delta: null,
      status: "no-registry-score",
    });
  });

  test("a registry.info answer naming another registry is an invalid score", async () => {
    const h = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 1)] },
      info: { "r/a/x": info("other", [ver("1.0.0", { score: 100 })]) },
    });
    expect(await runEvalInstalled({ threshold: 5, json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.logs[0] ?? "").results[0].registryNote).toBe("invalid score");
  });

  test("registry.info throwing is `registry unreadable`, exit unaffected, one table row", async () => {
    const h = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 1)] },
      info: { "r/a/x": new Error("ERR_REGISTRY_FETCH: line one\nline two") },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(h.logs).toHaveLength(3);
    const status = tableRows(h.logs)[0]?.at(-1);
    expect(status).toBe(
      "no registry score: registry unreadable: ERR_REGISTRY_FETCH: line one line two",
    );
    const j = harness({
      list: listOf(row("a/x", { source_registry: "r" })),
      evalAnswer: { results: [okEntry("a/x", "1.0.0", 1)] },
      info: { "r/a/x": new Error("ERR_REGISTRY_FETCH: down") },
    });
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(0);
    expect(JSON.parse(j.logs[0] ?? "").results[0].registryNote).toBe(
      "registry unreadable: ERR_REGISTRY_FETCH: down",
    );
  });

  test("a registry-sourced row without suites or with an error entry never reads the registry", async () => {
    const h = harness({
      list: listOf(
        row("a/nosuite", { source_registry: "r" }),
        row("a/broken", { source_registry: "r" }),
      ),
      evalAnswer: {
        results: [
          errEntry("a/nosuite", "ERR_EVAL_NO_SUITES"),
          errEntry("a/broken", "ERR_EVAL_RUN"),
        ],
      },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    expect(h.methods()).toEqual(["extension.list", "extension.eval"]);
    expect(h.methods()).not.toContain("registry.info");
  });

  test("the summary counts the rows compared: none when no registry score exists", async () => {
    const h = harness({
      list: listOf(row("a/local")),
      evalAnswer: { results: [okEntry("a/local", "1.0.0", 5)] },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(h.logs.at(-1)).toBe("threshold 5: 0 regression(s) in 0 compared");
  });

  test("an error entry exits 2 even when another regressed; its message follows the table on stderr", async () => {
    const h = harness({
      list: listOf(row("a/worse", { source_registry: "r" }), row("a/broken")),
      evalAnswer: {
        results: [
          okEntry("a/worse", "1.0.0", 1),
          errEntry("a/broken", "ERR_EVAL_SANDBOX_UNAVAILABLE", "no sandbox here"),
        ],
      },
      info: { "r/a/worse": info("r", [ver("1.0.0", { score: 90 })]) },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    expect(tableRows(h.logs)[1]).toEqual([
      "a/broken",
      "1.0.0",
      "—",
      "—",
      "—",
      "error ERR_EVAL_SANDBOX_UNAVAILABLE",
    ]);
    expect(h.logs.join("\n")).not.toContain("no sandbox here");
    expect(h.errs).toEqual(["a/broken: ERR_EVAL_SANDBOX_UNAVAILABLE: no sandbox here"]);
    const j = harness({
      list: listOf(row("a/broken")),
      evalAnswer: {
        results: [{ id: "a/broken", version: null, ok: false, error: { code: "E", message: "m" } }],
      },
    });
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(2);
    expect(JSON.parse(j.logs[0] ?? "").results[0]).toEqual({
      id: "a/broken",
      version: null,
      local: null,
      registry: null,
      registryNote: "local install",
      delta: null,
      status: "error",
      error: { code: "E", message: "m" },
    });
  });

  test("denied: exit 2, no registry.info, no table; --json prints the failure document", async () => {
    const denial = new Error("ERR_EXTENSION_EVAL_NOT_APPROVED: the owner declined");
    const h = harness({ list: listOf(row("a/x", { source_registry: "r" })), evalAnswer: denial });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    expect(h.methods()).toEqual(["extension.list", "extension.eval"]);
    expect(h.logs).toEqual([]);
    expect(h.errs.join("\n")).toContain("ERR_EXTENSION_EVAL_NOT_APPROVED");
    const j = harness({ list: listOf(row("a/x", { source_registry: "r" })), evalAnswer: denial });
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(2);
    expect(JSON.parse(j.logs[0] ?? "")).toEqual({
      ok: false,
      error: {
        code: "ERR_EXTENSION_EVAL_NOT_APPROVED",
        message: "ERR_EXTENSION_EVAL_NOT_APPROVED: the owner declined",
      },
    });
  });

  test("an extension.eval IPC error is ERR_EVAL_IPC", async () => {
    const h = harness({ list: listOf(row("a/x")), evalAnswer: new Error("timeout") });
    expect(await runEvalInstalled({ threshold: 5, json: true }, h.deps)).toBe(2);
    expect(JSON.parse(h.logs[0] ?? "").error.code).toBe("ERR_EVAL_IPC");
  });

  test.each([
    ["short", { results: [] }],
    ["foreign id", { results: [okEntry("a/other", "1.0.0", 1)] }],
    ["bad report", { results: [{ ...okEntry("a/x", "1.0.0", 1), report: { score: 1 } }] }],
  ])("bad answer (%s): ERR_EVAL_BAD_RESPONSE, no registry.info", async (_n, raw) => {
    const h = harness({ list: listOf(row("a/x", { source_registry: "r" })), evalAnswer: raw });
    expect(await runEvalInstalled({ threshold: 5, json: true }, h.deps)).toBe(2);
    expect(h.methods()).toEqual(["extension.list", "extension.eval"]);
    expect(JSON.parse(h.logs[0] ?? "").error.code).toBe("ERR_EVAL_BAD_RESPONSE");
  });

  test("control characters are stripped in text output; JSON keeps strings verbatim", async () => {
    const evil = "\u001b[2K\u009b2J";
    const id = `a/x${evil}`;
    const reg = `r${evil}`;
    const script = (): Script => ({
      list: listOf(row(id, { source_registry: reg }), row("a/b")),
      evalAnswer: {
        results: [
          okEntry(id, `1.0.0${evil}`, 1),
          errEntry("a/b", `ERR_X${evil}`, `bad\n${evil}thing`),
        ],
      },
      info: { [`${reg}/${id}`]: info(reg, [ver(`1.0.0${evil}`, { score: 10 })]) },
    });
    const h = harness(script());
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(2);
    const all = [...h.logs, ...h.errs].join("\n");
    expect(all).not.toContain("\u001b");
    expect(all).not.toContain("\u009b");
    expect(all).toContain("a/x[2K2J");
    expect(all).toContain("10 (r[2K2J)");
    expect(h.errs).toEqual(["a/b: ERR_X[2K2J: bad [2K2Jthing"]);
    const j = harness(script());
    expect(await runEvalInstalled({ threshold: 5, json: true }, j.deps)).toBe(2);
    const doc = JSON.parse(j.logs[0] ?? "");
    expect(doc.results[0].id).toBe(id);
    expect(doc.results[0].registry.name).toBe(reg);
  });

  test("a very long gateway string is capped at 120 characters in its table cell", async () => {
    const long = `a/${"x".repeat(300)}`;
    const h = harness({
      list: listOf(row(long)),
      evalAnswer: { results: [errEntry(long, "ERR_EVAL_NO_SUITES")] },
    });
    expect(await runEvalInstalled({ threshold: 5, json: false }, h.deps)).toBe(0);
    expect(tableRows(h.logs)[0]?.[0]?.length).toBe(120);
  });
});
