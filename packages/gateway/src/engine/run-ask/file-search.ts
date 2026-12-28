/**
 * The `ask` turn that finds files by name (B2 step 1). The answer is written here, by code: no found
 * name goes to a model, now or later, so a turn answered here is never saved in the session or in memory
 * and the reply says so (`turnSaved`) for the client not to save it either. A search that finds nothing
 * has no such name: the index's normal answer follows, and that turn is kept like any other.
 */
import { existsSync } from "node:fs";
import {
  type NameSearchLimit,
  type NameSearchOutcome,
  searchFileNames,
} from "../../files/name-search.ts";
import { loadConfiguredSearchRoots } from "../../files/search-roots.ts";
import { throwIfAskStopped } from "../../llm/ask-stopped.ts";
import type { LlmRouter } from "../../llm/router.ts";
import type { ClassifiedIntent } from "../router.ts";
import {
  type ClassifyForAskResult,
  classifierExplain,
  classifyIntentForAskWithLocalFallback,
} from "./classify.ts";
import type { RunAskResult } from "./empty-index.ts";
import type { ExplainPartial } from "./explain.ts";

/** The `RunAskParams` fields a search reads (structural: `RunAskParams` is assignable). */
export type FileSearchParams = {
  readonly input: string;
  readonly stream: boolean;
  readonly sendChunk: (text: string) => void;
  readonly signal?: AbortSignal | undefined;
  readonly paths: { readonly configDir: string };
};

/** The extra fields the search on an empty index needs: it classifies the question itself. */
export type EmptyIndexSearchParams = FileSearchParams & {
  readonly offerFileSearch?: boolean | undefined;
  readonly llmRouter?: LlmRouter | undefined;
  readonly classify?: ((input: string) => Promise<ClassifiedIntent>) | undefined;
};

const NO_PATTERN_REPLY = "What file name or pattern should I search for?";

const NO_FOLDERS_REPLY = `No folder is set up for file search. Add one to nimbus.toml, then restart the gateway:

[[filesystem.roots]]
path = "~/Documents"

(\`nimbus index add\` takes git repositories only.)`;

/** The one line before the index's answer when no folder is set up: the question may be about anything. */
const NO_FOLDERS_LINE =
  "No folder is set up for file search (add a [[filesystem.roots]] block to nimbus.toml), so this answer comes from the index.";

const LIMIT_LINES: Readonly<Record<NameSearchLimit, string>> = {
  results: "The search stopped at 100 files; there are more. Use a narrower pattern.",
  entries: "The search stopped after reading 200,000 entries; some folders were not searched.",
  time: "The search stopped after 5 seconds; some folders were not searched.",
  depth: "Folders more than 40 levels deep were not searched.",
};

/** A name can hold a newline or a terminal escape: neither belongs in a printed line. */
function printable(value: string): string {
  return value.replaceAll(/\p{Cc}/gu, "?");
}

function listing(pattern: string, outcome: NameSearchOutcome & { kind: "searched" }): string {
  const count = outcome.files.length;
  const noun = count === 1 ? "file" : "files";
  const lines = outcome.files.map(
    (f) => `${printable(f.path)}  (${new Date(f.modifiedAt).toISOString().slice(0, 10)})`,
  );
  const head = `Found ${String(count)} ${noun} matching "${printable(pattern)}", newest first:`;
  return [head, ...lines].join("\n");
}

function nothingLine(pattern: string): string {
  return `No file name matching "${printable(pattern)}" was found in your folders.`;
}

/** The whole text of one search, limits included. */
function answerText(pattern: string, outcome: NameSearchOutcome): string {
  if (outcome.kind === "no_roots") return NO_FOLDERS_REPLY;
  if (outcome.kind === "outside") {
    const folders = outcome.folders.map((f) => `  ${printable(f)}`);
    return ["That folder is not inside one Nimbus can search. It can search:", ...folders].join(
      "\n",
    );
  }
  const body = outcome.files.length === 0 ? nothingLine(pattern) : listing(pattern, outcome);
  return [body, ...outcome.limits.map((l) => LIMIT_LINES[l])].join("\n");
}

function sendIfStreaming(p: FileSearchParams, text: string): void {
  if (p.stream) p.sendChunk(text);
}

/** A reply written by code that the client must not append to a session. */
function codeReply(p: FileSearchParams, reply: string): RunAskResult {
  sendIfStreaming(p, reply);
  return { reply, turnSaved: true };
}

/** A `file_search` verdict sure enough to act on: the bound every other turn uses. */
export function isFileSearch(classified: ClassifiedIntent): boolean {
  return classified.intent === "file_search" && classified.confidence >= 0.6;
}

/** True when a folder is configured and is on disk now. */
function hasSearchFolder(configDir: string): boolean {
  return loadConfiguredSearchRoots(configDir).some((r) => existsSync(r.path));
}

async function classifyQuietly(
  p: EmptyIndexSearchParams,
): Promise<ClassifyForAskResult | undefined> {
  try {
    return await classifyIntentForAskWithLocalFallback(p);
  } catch {
    throwIfAskStopped(p.signal);
    return undefined; // no model: the onboarding guidance is the answer, never an error
  }
}

/**
 * An index with nothing in it still has folders to search. `undefined` when this turn is not a
 * search, and the caller then answers with the onboarding guidance. `eligible` is the caller's
 * verdict that the gateway is not a demo and no mode forces the conversational route.
 */
export async function fileSearchOnEmptyIndex(
  p: EmptyIndexSearchParams,
  partial: ExplainPartial,
  eligible: boolean,
): Promise<RunAskResult | undefined> {
  if (!eligible || p.offerFileSearch !== true || p.input.trim() === "") return undefined;
  if (!hasSearchFolder(p.paths.configDir)) return undefined;
  const result = await classifyQuietly(p);
  if (result === undefined) return undefined;
  partial.classifier = classifierExplain(result);
  if (!isFileSearch(result.classified)) return undefined;
  throwIfAskStopped(p.signal);
  return answerFileSearch(p, partial, result.classified.entities, undefined);
}

function runSearch(
  p: FileSearchParams,
  pattern: string,
  under: string,
): Promise<NameSearchOutcome> {
  return searchFileNames({
    roots: loadConfiguredSearchRoots(p.paths.configDir),
    pattern,
    under: under === "" ? undefined : under,
    signal: p.signal,
  });
}

/**
 * One search turn. `fallback` is the answer from the index, given after the one "nothing found" or "no
 * folder" line so an ordinary question taken for a file search is still answered; it is absent when no model can
 * answer or the index is empty, and the line is then the whole answer.
 */
export async function answerFileSearch(
  p: FileSearchParams,
  partial: ExplainPartial,
  entities: Readonly<Record<string, string>>,
  fallback: (() => Promise<RunAskResult>) | undefined,
): Promise<RunAskResult> {
  const text = (key: string): string => {
    const v = entities[key];
    return typeof v === "string" ? v.trim() : "";
  };
  const pattern = text("pattern");
  partial.stage = "dispatch";
  partial.route = { kind: "plan_dispatch", plan: "file search" };
  if (pattern === "") return codeReply(p, NO_PATTERN_REPLY);
  const outcome = await runSearch(p, pattern, text("path"));
  throwIfAskStopped(p.signal);
  const found = outcome.kind === "searched" ? outcome.files.length : 0;
  partial.route = { kind: "plan_dispatch", plan: `file search: ${String(found)} found` };
  if (found > 0 || outcome.kind === "outside" || fallback === undefined) {
    return codeReply(p, answerText(pattern, outcome));
  }
  const answer = outcome.kind === "no_roots" ? NO_FOLDERS_LINE : answerText(pattern, outcome);
  sendIfStreaming(p, `${answer}\n\n`);
  const rest = await fallback();
  return { ...rest, reply: `${answer}\n\n${rest.reply}` };
}
