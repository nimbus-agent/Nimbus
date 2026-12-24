import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseWorkflowFileContent } from "./workflow-parse.ts";

describe("parseWorkflowFileContent — JSON path", () => {
  it("parses a minimal valid JSON workflow with name/description/steps", () => {
    const json = JSON.stringify({
      name: "My Workflow",
      description: "A test workflow",
      steps: [{ kind: "noop" }, { kind: "echo", text: "hi" }],
    });
    const result = parseWorkflowFileContent(json, "wf.json");
    expect(result.name).toBe("My Workflow");
    expect(result.description).toBe("A test workflow");
    expect(JSON.parse(result.stepsJson)).toEqual([{ kind: "noop" }, { kind: "echo", text: "hi" }]);
  });

  it("falls back to the file basename (minus extension) when name is missing or empty", () => {
    const json = JSON.stringify({ steps: [{ kind: "noop" }] });
    const result = parseWorkflowFileContent(json, "/path/to/daily-cleanup.json");
    expect(result.name).toBe("daily-cleanup");
  });

  it("falls back to the file basename when name is whitespace-only", () => {
    const json = JSON.stringify({ name: "   ", steps: [{ kind: "noop" }] });
    const result = parseWorkflowFileContent(json, "report.json");
    expect(result.name).toBe("report");
  });

  it("uses the full basename when the file has no extension", () => {
    const json = JSON.stringify({ steps: [{ kind: "noop" }] });
    const result = parseWorkflowFileContent(json, "/abs/path/Makefile");
    expect(result.name).toBe("Makefile");
  });

  it("returns description: null when missing", () => {
    const json = JSON.stringify({ name: "w", steps: [{ kind: "noop" }] });
    expect(parseWorkflowFileContent(json, "w.json").description).toBeNull();
  });

  it("returns description: null when whitespace-only", () => {
    const json = JSON.stringify({ name: "w", description: "  ", steps: [{ kind: "noop" }] });
    expect(parseWorkflowFileContent(json, "w.json").description).toBeNull();
  });

  it("returns description: null when wrong type (number)", () => {
    const json = JSON.stringify({ name: "w", description: 42, steps: [{ kind: "noop" }] });
    expect(parseWorkflowFileContent(json, "w.json").description).toBeNull();
  });

  it("trims a present description", () => {
    const json = JSON.stringify({
      name: "w",
      description: "  trim me  ",
      steps: [{ kind: "noop" }],
    });
    expect(parseWorkflowFileContent(json, "w.json").description).toBe("trim me");
  });

  it("throws on invalid JSON", () => {
    expect(() => parseWorkflowFileContent("{ not json", "w.json")).toThrow(
      "Workflow file is not valid JSON",
    );
  });

  it("throws when root is an array", () => {
    expect(() => parseWorkflowFileContent("[1, 2, 3]", "w.json")).toThrow(
      "Workflow file must be a single object",
    );
  });

  it("throws when root is null", () => {
    expect(() => parseWorkflowFileContent("null", "w.json")).toThrow(
      "Workflow file must be a single object",
    );
  });

  it("throws when root is a primitive (number / string)", () => {
    expect(() => parseWorkflowFileContent("42", "w.json")).toThrow(
      "Workflow file must be a single object",
    );
    expect(() => parseWorkflowFileContent('"hi"', "w.json")).toThrow(
      "Workflow file must be a single object",
    );
  });

  it("throws when steps is missing", () => {
    const json = JSON.stringify({ name: "w" });
    expect(() => parseWorkflowFileContent(json, "w.json")).toThrow("non-empty steps array");
  });

  it("throws when steps is empty", () => {
    const json = JSON.stringify({ name: "w", steps: [] });
    expect(() => parseWorkflowFileContent(json, "w.json")).toThrow("non-empty steps array");
  });

  it("treats non-array steps as empty (throws non-empty steps array)", () => {
    const json = JSON.stringify({ name: "w", steps: { not: "array" } });
    expect(() => parseWorkflowFileContent(json, "w.json")).toThrow("non-empty steps array");
  });
});

describe("parseWorkflowFileContent — YAML path", () => {
  it("parses a .yaml extension via the YAML parser", () => {
    const yaml = `name: yaml-wf
description: from yaml
steps:
  - kind: noop
  - kind: echo
    text: hi
`;
    const result = parseWorkflowFileContent(yaml, "wf.yaml");
    expect(result.name).toBe("yaml-wf");
    expect(result.description).toBe("from yaml");
    expect(JSON.parse(result.stepsJson)).toEqual([{ kind: "noop" }, { kind: "echo", text: "hi" }]);
  });

  it("parses a .yml extension via the YAML parser", () => {
    const yaml = `name: yml-wf
steps:
  - kind: noop
`;
    const result = parseWorkflowFileContent(yaml, "wf.yml");
    expect(result.name).toBe("yml-wf");
    expect(result.description).toBeNull();
  });

  it("treats extension casing as case-insensitive (.YAML, .Yml)", () => {
    const yaml = "name: x\nsteps: [{kind: noop}]\n";
    expect(parseWorkflowFileContent(yaml, "wf.YAML").name).toBe("x");
    expect(parseWorkflowFileContent(yaml, "wf.Yml").name).toBe("x");
  });
});

describe("parseWorkflowFileContent - the documented prompt steps", () => {
  /** The steps the gateway is sent for a YAML file. */
  function stepsOf(yaml: string): unknown {
    return JSON.parse(parseWorkflowFileContent(yaml, "wf.yml").stepsJson);
  }

  it("turns a plain line into a run step", () => {
    // The gateway keeps only objects with a `run` string, so a file written the way the CLI
    // reference shows was refused with "workflow has no executable steps".
    expect(
      stepsOf(`name: weekly-cleanup
steps:
  - Find all PDF files not opened in 90 days
  -   Summarize them by project folder
`),
    ).toEqual([
      { run: "Find all PDF files not opened in 90 days" },
      { run: "Summarize them by project folder" },
    ]);
  });

  it("reads prompt and continue-on-error as the run step's own fields", () => {
    expect(
      stepsOf(`steps:
  - prompt: Move files older than 90 days to archive
    label: archive-old-files
    continue-on-error: true
  - run: Send me the summary
    continueOnError: true
`),
    ).toEqual([
      {
        run: "Move files older than 90 days to archive",
        label: "archive-old-files",
        continueOnError: true,
      },
      { run: "Send me the summary", continueOnError: true },
    ]);
  });

  it("renames the keys of a guarded step too, where the gateway refuses an unknown key", () => {
    expect(
      stepsOf(`steps:
  - kind: run
    prompt: Tell me what was archived
    continue-on-error: false
    when: { count: old-mail, gt: 0 }
`),
    ).toEqual([
      {
        kind: "run",
        run: "Tell me what was archived",
        continueOnError: false,
        when: { count: "old-mail", gt: 0 },
      },
    ]);
  });

  it("leaves a query, write or report step exactly as written", () => {
    const step = { kind: "query", label: "old-mail", prompt: "kept", "continue-on-error": true };
    const out = parseWorkflowFileContent(JSON.stringify({ steps: [step] }), "wf.json");
    expect(JSON.parse(out.stepsJson)).toEqual([step]);
  });

  it("refuses a step it would otherwise lose, naming the step", () => {
    // The gateway drops a row with no `run` string without a word, so the run would have gone on
    // with fewer steps than the file has.
    const cases: [string, string][] = [
      ["steps:\n  - run: ok\n  - label: no-prompt\n", "step 2 has no prompt"],
      ["steps:\n  - Find: all the files\n", "step 1 has no prompt"],
      ["steps:\n  - run: 5\n", "step 1 has no prompt"],
      ["steps:\n  - ''\n", "step 1 has no prompt"],
      ["steps:\n  - prompt: '  '\n", "step 1 has no prompt"],
      ["steps:\n  - 42\n", "step 1 must be a line of text or a mapping"],
      ["steps:\n  - [a, b]\n", "step 1 must be a line of text or a mapping"],
      ["steps:\n  - run: a\n    prompt: b\n", "step 1 has both run and prompt"],
      [
        "steps:\n  - run: a\n    continue-on-error: true\n    continueOnError: false\n",
        "step 1 sets continue-on-error more than once",
      ],
      [
        "steps:\n  - run: a\n    continue-on-error: true\n    continue_on_error: true\n",
        "step 1 sets continue-on-error more than once",
      ],
    ];
    for (const [yaml, message] of cases) {
      expect(() => parseWorkflowFileContent(yaml, "wf.yml")).toThrow(message);
    }
  });

  it("says how to write a line that has a colon in it", () => {
    expect(() => parseWorkflowFileContent("steps:\n  - Find: all the files\n", "wf.yml")).toThrow(
      "quotes",
    );
  });
});

describe("the script format in docs/cli-reference.md", () => {
  it("every example under `nimbus run` parses into run steps", () => {
    const doc = readFileSync(join(import.meta.dir, "../../../../docs/cli-reference.md"), "utf8");
    const start = doc.indexOf("**Script format:**");
    const section = doc.slice(start, doc.indexOf("\n---", start));
    const blocks = [...section.matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    expect(start).toBeGreaterThan(0);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const block of blocks) {
      const steps = JSON.parse(parseWorkflowFileContent(block, "doc.yml").stepsJson) as {
        run?: unknown;
      }[];
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) {
        expect(typeof step.run).toBe("string");
        expect(Object.keys(step)).not.toContain("prompt");
        expect(Object.keys(step)).not.toContain("continue-on-error");
      }
    }
  });
});
