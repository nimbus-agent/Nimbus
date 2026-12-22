import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_EVAL_RECORD_INPUTS_BYTES } from "@nimbus-dev/registry-format";
import { EXTENSION_STAGE_DIR_NAME } from "../../platform/sandbox/sandbox-cwd.ts";
import {
  defaultEvalBaselineRun,
  defaultEvalRecordRun,
  defaultEvalRun,
  type EvalRunLoaders,
} from "./eval-role.ts";
import { EvalRunError } from "./eval-source.ts";

describe("defaultEvalRun", () => {
  test("a relative package dir is an EvalRunError, before any spawn", async () => {
    await expect(defaultEvalRun({ packageDir: "not/absolute" })).rejects.toBeInstanceOf(
      EvalRunError,
    );
  });

  test("a relative package dir with a suite file is refused the same way", async () => {
    await expect(
      defaultEvalRun({ packageDir: "also/relative", suiteFile: "x.eval.json" }),
    ).rejects.toBeInstanceOf(EvalRunError);
  });
});

describe("defaultEvalRun with injected loaders", () => {
  let root: string;
  let pkg: string;
  let sandboxDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimbus-eval-role-"));
    pkg = join(root, "pkg");
    sandboxDir = join(root, "sandbox");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(join(pkg, "evals"), { recursive: true });
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(
      join(pkg, "nimbus.extension.json"),
      JSON.stringify({ id: "acme.roletest", version: "2.0.0", entry: "dist/index.js" }),
    );
    writeFileSync(join(pkg, "dist", "index.js"), "console.log(1);");
    const cases = [
      { name: "hi", tool: "echo", input: { text: "hi" }, expect: { rubric: "exact", value: "hi" } },
      { name: "no", tool: "echo", input: { text: "a" }, expect: { rubric: "exact", value: "b" } },
    ];
    writeFileSync(
      join(pkg, "evals", "basic.eval.json"),
      JSON.stringify({ format: 1, name: "basic", cases }),
    );
    writeFileSync(
      join(pkg, "evals", "other.eval.json"),
      JSON.stringify({ format: 1, name: "other", cases: [cases[0]] }),
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  interface Seen {
    ids: string[];
    onToolError: unknown[];
    disconnects: number;
  }

  function newSeen(): Seen {
    return { ids: [], onToolError: [], disconnects: 0 };
  }

  /**
   * A fake MCP client per spawn whose `echo` replies with its input text, hidden the way
   * `@mastra/mcp` hides `content` on a reshaped reply (so the adapter's recovery runs too).
   */
  function loaders(seen: Seen, confine: string | null = null): EvalRunLoaders {
    return {
      mcp: async () => ({
        createClient: (id, servers) => {
          seen.ids.push(id);
          const [key] = Object.keys(servers);
          seen.onToolError.push(servers[key ?? ""]?.onToolError);
          return {
            listToolsWithErrors: async () => ({
              tools: {
                [`${key}_echo`]: {
                  execute: async (input: unknown) => ({
                    __c: [{ type: "text", text: (input as { text: string }).text }],
                  }),
                },
              },
              errors: {},
            }),
            disconnect: async () => {
              seen.disconnects += 1;
            },
          };
        },
        readContent: (o) => (o as { __c?: unknown }).__c,
      }),
      canConfine: async () => () => confine,
      sandboxDir: async () => sandboxDir,
      runtimeReadPaths: async () => [join(root, "runtime")],
      listingClient: async () => (id, servers) => {
        seen.ids.push(id);
        const [key] = Object.keys(servers);
        return {
          listToolDefinitionsWithErrors: async () => ({
            definitions: {
              [String(key)]: { echo: { name: "echo", inputSchema: { type: "object" } } },
            },
            errors: {},
          }),
          disconnect: async () => {
            seen.disconnects += 1;
          },
        };
      },
    };
  }

  test("runs every suite through the injected client and returns the scored document", async () => {
    const seen = newSeen();
    const doc = await defaultEvalRun({ packageDir: pkg }, loaders(seen));
    if (!doc.ok) throw new Error(JSON.stringify(doc));
    expect(doc.extensionId).toBe("acme.roletest");
    expect(doc.version).toBe("2.0.0");
    expect(doc.report.cases).toBe(3);
    expect(doc.report.passed).toBe(2);
    expect(doc.report.results.map((r) => [r.suite, r.case, r.pass])).toEqual([
      ["evals/basic.eval.json", "hi", true],
      ["evals/basic.eval.json", "no", false],
      ["evals/other.eval.json", "hi", true],
    ]);
    expect(seen.ids).toHaveLength(1);
    expect(seen.onToolError).toEqual(["return"]);
    expect(seen.disconnects).toBe(1);
    const stageRoot = join(sandboxDir, EXTENSION_STAGE_DIR_NAME);
    expect(existsSync(stageRoot) ? readdirSync(stageRoot) : []).toEqual([]);
  });

  test("the baseline run needs no suites: a package without evals/ is baselined", async () => {
    rmSync(join(pkg, "evals"), { recursive: true, force: true });
    const seen = newSeen();
    const doc = await defaultEvalBaselineRun({ packageDir: pkg }, loaders(seen));
    expect(doc).toEqual({
      ok: true,
      extensionId: "acme.roletest",
      version: "2.0.0",
      baseline: { scorer: 1, passed: true, tools: 1 },
    });
    expect(seen.disconnects).toBe(1);
    const stageRoot = join(sandboxDir, EXTENSION_STAGE_DIR_NAME);
    expect(existsSync(stageRoot) ? readdirSync(stageRoot) : []).toEqual([]);
  });

  function writeInputs(cases: unknown[], extra: string | null = null): string {
    const file = join(root, "inputs.json");
    writeFileSync(file, extra ?? JSON.stringify({ format: 1, name: "rec", cases }));
    return file;
  }

  test("a record run drives the package twice and builds a suite; the package's evals are not read", async () => {
    rmSync(join(pkg, "evals"), { recursive: true, force: true });
    const seen = newSeen();
    const inputsFile = writeInputs([{ name: "greet", tool: "echo", input: { text: "hi" } }]);
    const doc = await defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(seen));
    if (!doc.ok) throw new Error(JSON.stringify(doc));
    expect(doc.extensionId).toBe("acme.roletest");
    expect(doc.version).toBe("2.0.0");
    expect(doc.suite.name).toBe("rec");
    expect(doc.suite.cases).toHaveLength(1);
    expect(doc.skipped).toEqual([]);
    expect(seen.ids).toHaveLength(2);
    expect(seen.disconnects).toBe(2);
    const stageRoot = join(sandboxDir, EXTENSION_STAGE_DIR_NAME);
    expect(existsSync(stageRoot) ? readdirSync(stageRoot) : []).toEqual([]);
  });

  test("zero recordable cases is ERR_EVAL_RECORD_EMPTY carrying the skipped list", async () => {
    const inputsFile = writeInputs([{ name: "ghost", tool: "missing", input: {} }]);
    const doc = await defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(newSeen()));
    expect(doc).toEqual({
      ok: false,
      error: {
        code: "ERR_EVAL_RECORD_EMPTY",
        message: "no case could be recorded",
        skipped: [{ case: "ghost", why: "call-failed" }],
      },
    });
  });

  test("an invalid inputs file is ERR_EVAL_RECORD_INPUTS_INVALID, before anything is spawned", async () => {
    const seen = newSeen();
    const inputsFile = writeInputs([], "{ not json");
    await expect(
      defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(seen)),
    ).rejects.toMatchObject({ code: "ERR_EVAL_RECORD_INPUTS_INVALID" });
    expect(seen.ids).toEqual([]);
  });

  test("an oversize inputs file is refused unread", async () => {
    const seen = newSeen();
    const inputsFile = writeInputs([], " ".repeat(MAX_EVAL_RECORD_INPUTS_BYTES + 1));
    await expect(
      defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(seen)),
    ).rejects.toMatchObject({ code: "ERR_EVAL_RECORD_INPUTS_INVALID" });
    expect(seen.ids).toEqual([]);
  });

  test("a directory, a missing file and a bad document are each an inputs error with the prefix", async () => {
    const seen = newSeen();
    for (const inputsFile of [root, join(root, "nope.json"), writeInputs([], "{ not json")]) {
      const err = await defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(seen)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ code: "ERR_EVAL_RECORD_INPUTS_INVALID" });
      expect((err as Error).message.startsWith("inputs file: ")).toBe(true);
    }
    expect(seen.ids).toEqual([]);
  });

  test("a record run in a sandbox that cannot confine refuses before any client is made", async () => {
    const seen = newSeen();
    const inputsFile = writeInputs([{ name: "a", tool: "echo", input: { text: "x" } }]);
    await expect(
      defaultEvalRecordRun({ packageDir: pkg, inputsFile }, loaders(seen, "no sandbox")),
    ).rejects.toMatchObject({ code: "ERR_EVAL_SANDBOX_UNAVAILABLE" });
    expect(seen.ids).toEqual([]);
  });

  test("a baseline run in a sandbox that cannot confine refuses before any client is made", async () => {
    const seen = newSeen();
    await expect(
      defaultEvalBaselineRun({ packageDir: pkg }, loaders(seen, "no sandbox")),
    ).rejects.toMatchObject({ code: "ERR_EVAL_SANDBOX_UNAVAILABLE" });
    expect(seen.ids).toEqual([]);
  });

  test("a suite file keeps only that suite", async () => {
    const doc = await defaultEvalRun(
      { packageDir: pkg, suiteFile: "evals/other.eval.json" },
      loaders(newSeen()),
    );
    if (!doc.ok) throw new Error(JSON.stringify(doc));
    expect(doc.report.results.map((r) => r.suite)).toEqual(["evals/other.eval.json"]);
  });

  test("a sandbox that cannot confine refuses before any client is made", async () => {
    const seen = newSeen();
    const run = defaultEvalRun({ packageDir: pkg }, loaders(seen, "no sandbox"));
    await expect(run).rejects.toMatchObject({ code: "ERR_EVAL_SANDBOX_UNAVAILABLE" });
    expect(seen.ids).toEqual([]);
  });
});
