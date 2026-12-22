// packages/gateway/src/engine/prepare-reply.ts
// A prepare tool's reply, read as JSON for the settler (D2). Split from `prepare-step.ts`, which
// turns the outcome into its fixed refusal text: a reply the tool marked as an error is a FAILED
// read, not an unshowable one, so the owner is not told a working read produced bad output.
import { beforeReplyJson } from "../connectors/connector-writes/before-select.ts";
import { effectivePatterns, redactSecret } from "../security/secret-patterns.ts";

/** How much of a tool's error text reaches the gateway log. */
const LOGGED_ERROR_CHARS = 300;

export type PrepareReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly refusal: "failed" | "unshowable" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The text of an MCP result's first `text` block (after any image or resource block), or `""`. */
function firstText(reply: Record<string, unknown>): string {
  const content = reply["content"];
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      return block["text"];
    }
  }
  return "";
}

/**
 * The tool's error text as one log line: control and format characters become spaces, every
 * match of the secret scanner's patterns (extended set included) is masked, and it is cut to
 * {@link LOGGED_ERROR_CHARS}. The owner's own machine log, never an audit row or a reply.
 */
function errorLogLine(text: string): string {
  let out = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ");
  for (const p of effectivePatterns(true)) {
    out = out.replace(new RegExp(p.regex.source, p.regex.flags), (m) => redactSecret(m));
  }
  return `[prepare] the prepare tool reported an error: ${out.slice(0, LOGGED_ERROR_CHARS)}\n`;
}

/**
 * The reply as JSON. An MCP result marked `isError: true` is a failed read (its text is logged,
 * never shown); an envelope is unwrapped under the 4 MiB cap; a plain object is used as is; anything
 * else, unparseable text included, is unshowable.
 */
export function parsePrepareReply(
  reply: unknown,
  log: (line: string) => void = (line) => process.stderr.write(line),
): PrepareReply {
  if (isRecord(reply) && reply["isError"] === true) {
    log(errorLogLine(firstText(reply)));
    return { ok: false, refusal: "failed" };
  }
  try {
    return { ok: true, value: beforeReplyJson(reply) };
  } catch {
    return { ok: false, refusal: "unshowable" };
  }
}
