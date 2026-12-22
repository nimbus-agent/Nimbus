import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EvalCliDeps,
  lastBytesKeeper,
  readCapped,
  runEval,
  spawnEvalRoleWithGrace,
} from "./eval.ts";
import { enc, harness, report } from "./testing/eval.test-helpers.ts";

/** The refusal and failure arms of the installed and record modes, and the pipe readers. */

/** `--extension` deps whose gateway answers `extension.eval` with `answer`. */
function extensionDeps(answer: () => Promise<unknown>) {
  const h = harness({});
  const deps: EvalCliDeps = {
    ...h.deps,
    isTTY: () => true,
    withClient: async (fn) => await fn(async <T>() => (await answer()) as T),
  };
  return { ...h, deps };
}

describe("runEval --extension", () => {
  const entry = { ok: true, id: "acme/tool", version: "1.0.0", report: report() };

  test("prints the score of the one extension asked for", async () => {
    const h = extensionDeps(async () => ({ results: [entry] }));
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(0);
    expect(h.logs[0]).toBe("acme/tool 1.0.0");
    expect(h.logs).toContain("score 50/100 (1 of 2 cases)");
  });

  test("prints the gateway's entry as JSON with --json", async () => {
    const h = extensionDeps(async () => ({ results: [entry] }));
    expect(await runEval(["--extension", "acme/tool", "--json"], h.deps)).toBe(0);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual(entry);
  });

  test("an answer that is not a result is a bad response", async () => {
    const h = extensionDeps(async () => ({ results: "nope" }));
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs).toEqual(["eval failed: the gateway's answer was not a valid result"]);
  });

  test("an extension the gateway could not evaluate reports its code and message", async () => {
    const failed = {
      ok: false,
      id: "acme/tool",
      error: { code: "ERR_EVAL_NO_SUITE", message: "no suite" },
    };
    const h = extensionDeps(async () => ({ results: [failed] }));
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs).toEqual(["eval failed: ERR_EVAL_NO_SUITE: no suite"]);
  });

  test.each([
    [new Error("ERR_EXTENSION_EVAL_NOT_APPROVED: declined"), "ERR_EXTENSION_EVAL_NOT_APPROVED"],
    ["socket closed", "ERR_EVAL_IPC"],
  ])("a failed call (%p) is %s", async (thrown, code) => {
    const h = extensionDeps(async () => {
      throw thrown;
    });
    expect(await runEval(["--extension", "acme/tool", "--json"], h.deps)).toBe(2);
    expect(JSON.parse(h.logs[0] ?? "").error.code).toBe(code);
  });

  test("without an injected terminal check, a test process is not a terminal and is refused", async () => {
    const h = harness({});
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs).toEqual([
      "Refusing to evaluate an extension in non-TTY mode: the approval must be answered at a terminal.",
    ]);
  });
});

describe("runEval --installed", () => {
  test("a client that rejects with something that is not an Error still names it", async () => {
    const h = harness({});
    const deps: EvalCliDeps = {
      ...h.deps,
      isTTY: () => true,
      withClient: () => Promise.reject("pipe gone"),
    };
    expect(await runEval(["--installed"], deps)).toBe(2);
    expect(h.errs).toEqual(["eval failed: ERR_EVAL_IPC: pipe gone"]);
  });
});

describe("runEval --record", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  test("a suite that appears while the role runs is not overwritten", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-eval-seams-"));
    made.push(root);
    const pkg = join(root, "pkg");
    mkdirSync(pkg);
    const inputs = join(root, "inputs.json");
    writeFileSync(
      inputs,
      JSON.stringify({
        format: 1,
        name: "golden",
        cases: [{ name: "c", tool: "echo", input: { text: "t" } }],
      }),
    );
    const doc = {
      ok: true,
      extensionId: "acme/tool",
      version: "1.0.0",
      suite: {
        format: 1,
        name: "golden",
        cases: [
          {
            name: "c",
            tool: "echo",
            input: { text: "t" },
            expect: { rubric: "exact", value: "t" },
          },
        ],
      },
      skipped: [],
    };
    const h = harness({});
    const deps: EvalCliDeps = {
      ...h.deps,
      spawnRole: async () => {
        mkdirSync(join(pkg, "evals"), { recursive: true });
        writeFileSync(join(pkg, "evals", "golden.eval.json"), "someone else's");
        return {
          code: 0,
          stdout: enc(JSON.stringify(doc)),
          stderr: new Uint8Array(),
          timedOut: false,
        };
      },
    };
    expect(await runEval(["--package", pkg, "--record", inputs, "--json"], deps)).toBe(2);
    expect(JSON.parse(h.logs[0] ?? "").error.code).toBe("ERR_EVAL_RECORD_WRITE");
  });
});

describe("the role's pipe readers", () => {
  test("a tail keeper keeps the last bytes across several chunks", () => {
    const keeper = lastBytesKeeper(4);
    for (const chunk of ["abc", "def", "g"]) keeper.push(enc(chunk));
    expect(new TextDecoder().decode(keeper.bytes())).toBe("defg");
    expect(keeper.overflowed()).toBe(false);
    expect(keeper.retained()).toBeLessThanOrEqual(7);
  });

  test("a reader stops when told to, even while the pipe stays open", async () => {
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc("partial"));
      },
    });
    const keeper = lastBytesKeeper(64);
    const bytes = await readCapped(
      open,
      keeper,
      new Promise<void>((resolve) => setTimeout(resolve, 20)),
    );
    expect(new TextDecoder().decode(bytes)).toBe("partial");
  });
});

describe("spawnEvalRoleWithGrace", () => {
  test("runs the role in the given directory and reports its output", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-eval-cwd-"));
    try {
      writeFileSync(join(root, "marker.txt"), "found");
      const r = await spawnEvalRoleWithGrace(
        [process.execPath, "-e", "process.stdout.write(await Bun.file('marker.txt').text())"],
        root,
        30_000,
        2_000,
      );
      expect(r).toMatchObject({ code: 0, timedOut: false });
      expect(new TextDecoder().decode(r.stdout)).toBe("found");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  test("a child that ignores the polite kill is still gone after the grace", async () => {
    const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const r = await spawnEvalRoleWithGrace([process.execPath, "-e", stubborn], undefined, 500, 200);
    expect(r.timedOut).toBe(true);
    // A null code means the child outlived both kills and was abandoned.
    expect(r.code).not.toBeNull();
    expect(r.code).not.toBe(0);
  });
});
