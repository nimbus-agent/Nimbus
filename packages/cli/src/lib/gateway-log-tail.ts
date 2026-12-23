import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

export class GatewayLogTailer {
  private offset: number;

  constructor(startOffset = 0) {
    this.offset = startOffset;
  }

  pollLatest(logPath: string): string | null {
    let fd: number;
    try {
      fd = openSync(logPath, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
    try {
      const size = fstatSync(fd).size;
      if (size <= this.offset) {
        return null;
      }
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, this.offset);
      const text = buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      if (lastNl < 0) {
        return null;
      }
      this.offset += lastNl + 1;
      const lines = text.slice(0, lastNl).split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim() ?? "";
        if (line.length === 0) {
          continue;
        }
        return extractLatestMessage(line);
      }
      return null;
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * The gateway's newer-index refusal (code literal copied: the CLI never imports gateway code). The
 * colon and the closing sentence are required, so the bare `code: "ERR_INDEX_SCHEMA_NEWER"` property
 * line Bun prints after a stack never matches.
 */
const REFUSAL_PATTERN = /ERR_INDEX_SCHEMA_NEWER: .*?The index was not changed\./g;

/** The LAST refusal message in the log from `fromOffset` on, or null (also when the file is missing). */
export function findRefusalMessage(logPath: string, fromOffset: number): string | null {
  let fd: number;
  try {
    fd = openSync(logPath, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= fromOffset) {
      return null;
    }
    const len = size - fromOffset;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, fromOffset);
    const matches = buf.toString("utf8").match(REFUSAL_PATTERN);
    return matches === null ? null : (matches.at(-1) ?? null);
  } finally {
    closeSync(fd);
  }
}

/** Written by `spawnGateway` before every launch, so nothing above the last one is about this run. */
const SPAWN_MARKER = "nimbus: spawning gateway";
/** The gateway's `emergencyGatewayLog` line. Its `console.error` twin has no timestamp and is skipped. */
const FATAL_LINE = /^\[\d{4}-\d{2}-\d{2}T[^\]]*\] \[gateway\] fatal: (.*)$/;
/** A stack frame, or the start of the next log entry: the message has ended. */
const FATAL_END = /^(?:\s+at |\[|\{"|--- )/;
const ERROR_NAME = /^\w*Error: /;
const FATAL_MAX_LINES = 20;

/**
 * The message of the last fatal error in the newest launch in `text`, one entry per line, or null.
 * Lines are never shortened: a remedy can hold a command to copy.
 */
export function findFatalMessage(text: string): string[] | null {
  const marker = text.lastIndexOf(SPAWN_MARKER);
  const lines = text.slice(Math.max(marker, 0)).split(/\r?\n/);
  const at = lines.findLastIndex((l) => FATAL_LINE.test(l));
  if (at < 0) {
    return null;
  }
  const first = FATAL_LINE.exec(lines[at] ?? "")?.[1] ?? "";
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => FATAL_END.test(l));
  const message = [first.replace(ERROR_NAME, ""), ...(end < 0 ? rest : rest.slice(0, end))]
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return message.length === 0 ? null : message.slice(0, FATAL_MAX_LINES);
}

/** {@link findFatalMessage} over a log file from `fromOffset` on; null when it cannot be read. */
export function readFatalMessage(logPath: string, fromOffset: number): string[] | null {
  try {
    return findFatalMessage(readFileSync(logPath).subarray(fromOffset).toString("utf8"));
  } catch {
    return null;
  }
}

export function extractLatestMessage(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        const msg = (parsed as Record<string, unknown>)["msg"];
        if (typeof msg === "string" && msg.length > 0) {
          return msg;
        }
      }
    } catch {
      /* not JSON, fall through */
    }
  }
  const gatewayPrefix = "[gateway] ";
  if (trimmed.startsWith(gatewayPrefix)) {
    return trimmed.slice(gatewayPrefix.length);
  }
  return trimmed;
}

export function truncatePreview(s: string, max = 80): string {
  if (s.length <= max) {
    return s;
  }
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}
