import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parse as parseYaml } from "yaml";

export type ParsedWorkflowFile = {
  name: string;
  description: string | null;
  stepsJson: string;
  /** `file` when the document has a `name` key, `filename` when the name was derived from the file name. */
  nameSource: "file" | "filename";
};

function asStepArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** The spellings a file may use for "go on when this step fails"; the gateway reads the last two. */
const CONTINUE_KEYS = ["continue-on-error", "continueOnError", "continue_on_error"] as const;

function isMapping(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function noPrompt(where: string): never {
  throw new Error(
    `Workflow file: ${where} has no prompt. Write the step as a line of text, or as run: <text> (prompt: <text> works too). A line with a colon in it needs quotes.`,
  );
}

/**
 * One step of the file as the gateway reads it. A prompt step may be a plain line, or a mapping
 * with `run` or `prompt` and `continue-on-error`; the gateway knows only `run` and `continueOnError`,
 * drops a row without a `run` string without a word, and refuses an unknown key on a step with
 * `when`. So the file's spellings are renamed here, and a prompt step that would be lost is refused.
 * A `query`, `write` or `report` step is passed on as written: the gateway checks those strictly.
 */
function fileStep(raw: unknown, index: number): unknown {
  const where = `step ${String(index + 1)}`;
  if (typeof raw === "string") {
    const run = raw.trim();
    return run === "" ? noPrompt(where) : { run };
  }
  if (!isMapping(raw)) {
    throw new Error(`Workflow file: ${where} must be a line of text or a mapping`);
  }
  if (raw["kind"] !== undefined && raw["kind"] !== "run") return raw;
  if (Object.hasOwn(raw, "run") && Object.hasOwn(raw, "prompt")) {
    throw new Error(`Workflow file: ${where} has both run and prompt; keep one`);
  }
  if (CONTINUE_KEYS.filter((k) => Object.hasOwn(raw, k)).length > 1) {
    throw new Error(`Workflow file: ${where} sets continue-on-error more than once; keep one`);
  }
  const step: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "prompt") step["run"] = value;
    else if (key === "continue-on-error") step["continueOnError"] = value;
    else step[key] = value;
  }
  const run = step["run"];
  if (typeof run !== "string" || run.trim() === "") noPrompt(where);
  return step;
}

export function parseWorkflowFileContent(content: string, filePath: string): ParsedWorkflowFile {
  const lower = filePath.toLowerCase();
  let root: unknown;
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    root = parseYaml(content) as unknown;
  } else {
    try {
      root = JSON.parse(content) as unknown;
    } catch {
      throw new Error("Workflow file is not valid JSON");
    }
  }
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    throw new Error("Workflow file must be a single object with a steps array");
  }
  const rec = root as Record<string, unknown>;
  const nameRaw = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  const base = basename(filePath);
  const ext = extname(filePath);
  const stem = ext === "" ? base : base.slice(0, -ext.length);
  const name = nameRaw === "" ? stem : nameRaw;
  const description =
    typeof rec["description"] === "string" && rec["description"].trim() !== ""
      ? rec["description"].trim()
      : null;
  const steps = asStepArray(rec["steps"]);
  if (steps.length === 0) {
    throw new Error("Workflow file needs a non-empty steps array");
  }
  return {
    name,
    description,
    stepsJson: JSON.stringify(steps.map((step, index) => fileStep(step, index))),
    nameSource: nameRaw === "" ? "filename" : "file",
  };
}

/** The file's text, or an error a person can act on when there is no such file. */
export function readWorkflowFile(file: string): string {
  return orNoWorkflowFile(file, () => readFileSync(file, "utf8"));
}

/** Runs `open`, and says it in words when `file` does not exist. */
export function orNoWorkflowFile<T>(file: string, open: () => T): T {
  try {
    return open();
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") {
      throw new Error(`There is no workflow file at ${file}.`);
    }
    throw e;
  }
}
