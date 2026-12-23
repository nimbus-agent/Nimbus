/** Reading the newest Gateway log, and printing its tail when a start fails. */

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  extractLatestMessage,
  findFatalMessage,
  truncatePreview,
} from "../../lib/gateway-log-tail.ts";
import type { GatewayLogTail } from "./types.ts";

/**
 * Render the gateway log tail for a failure report.
 *
 * Printing a path the user then has to go and read is exactly why #925/#928
 * stayed invisible, so the lines are inlined. The empty and missing cases get
 * their own wording: an empty log must never be rendered as a clean one.
 */
export function gatewayLogLines(tail: GatewayLogTail | null): string[] {
  if (tail === null) {
    return ["Found no Gateway log to show — the Gateway may not have got far enough to write one."];
  }
  if (tail.fatal !== undefined) {
    // In place of the tail, never beside it: the tail of a fatal exit is stack frames, and they
    // pushed the message (with the fix in it) out of view.
    return [...tail.fatal, "", `Gateway log: ${tail.path}`];
  }
  if (tail.lines.length === 0) {
    return [`Gateway log: ${tail.path} (no readable lines)`];
  }
  return [`Gateway log: ${tail.path}`, ...tail.lines.map((l) => `  | ${l}`)];
}

const GATEWAY_LOG_TAIL_LINES = 6;
/** Read window for the tail. Bounded so a multi-megabyte log stays cheap. */
const GATEWAY_LOG_TAIL_BYTES = 16_384;
const GATEWAY_LOG_LINE_MAX = 160;

/**
 * The newest `gateway-<date>.log` in `logDir`, or undefined when there is none.
 *
 * Newest by mtime rather than by filename: after a rotation the name that sorts
 * last is only coincidentally the one being written to.
 */
function newestGatewayLog(logDir: string): string | undefined {
  let entries: string[];
  try {
    entries = readdirSync(logDir);
  } catch {
    return undefined;
  }
  let best: { path: string; mtimeMs: number } | undefined;
  for (const name of entries) {
    if (!name.startsWith("gateway-") || !name.endsWith(".log")) {
      continue;
    }
    const path = join(logDir, name);
    try {
      const st = statSync(path);
      if (st.isFile() && (best === undefined || st.mtimeMs > best.mtimeMs)) {
        best = { path, mtimeMs: st.mtimeMs };
      }
    } catch {
      /* unreadable entry: skip it rather than fail the whole report */
    }
  }
  return best?.path;
}

function tailLines(path: string, maxLines: number): Pick<GatewayLogTail, "lines" | "fatal"> {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { lines: [] };
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - GATEWAY_LOG_TAIL_BYTES);
    const len = size - start;
    if (len <= 0) {
      return { lines: [] };
    }
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const raw = buf.toString("utf8").split(/\r?\n/);
    if (start > 0) {
      // The read window began mid-line; that fragment is not a log line.
      raw.shift();
    }
    const out: string[] = [];
    for (let i = raw.length - 1; i >= 0 && out.length < maxLines; i--) {
      const line = raw[i]?.trim() ?? "";
      if (line.length === 0) {
        continue;
      }
      out.unshift(truncatePreview(extractLatestMessage(line), GATEWAY_LOG_LINE_MAX));
    }
    const fatal = findFatalMessage(raw.join("\n"));
    return fatal === null ? { lines: out } : { lines: out, fatal };
  } catch {
    return { lines: [] };
  } finally {
    closeSync(fd);
  }
}

/**
 * Last few lines of the newest gateway log under `logDir`.
 *
 * Returns null only when no gateway log exists at all. A log that exists but
 * yields nothing comes back with `lines: []`, so the report can say "empty"
 * instead of "missing" — two different things to someone debugging a startup.
 */
export function readGatewayLogTail(
  logDir: string,
  maxLines: number = GATEWAY_LOG_TAIL_LINES,
): GatewayLogTail | null {
  const path = newestGatewayLog(logDir);
  if (path === undefined) {
    return null;
  }
  return { path, ...tailLines(path, maxLines) };
}
