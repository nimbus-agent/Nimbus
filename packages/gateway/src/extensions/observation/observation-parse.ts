/**
 * The closed shape of one observation window file. It is written by the sandboxed child, so it is
 * untrusted input: any key, type or bound out of place rejects the whole file.
 */

import { isIP } from "node:net";
import {
  MAX_ENTRIES,
  MAX_FILES,
  MAX_LABEL_EXTENSION_ID_LENGTH,
  MAX_LABEL_VERSION_LENGTH,
  MAX_NAME_LENGTH,
  OBSERVATION_FILE_VERSION,
} from "../../platform/sandbox/network-observation-writer.ts";
import type { ObservationEntry, ObservationWindow } from "./observation-store.ts";

const TOP_KEYS = [
  "v",
  "label",
  "seq",
  "runStart",
  "os",
  "networkObserved",
  "fromMs",
  "toMs",
  "final",
  "entries",
  "dropped",
] as const;

const ENTRY_KEYS = ["o", "h", "p", "n"] as const;

const LABEL_KEYS = ["extensionId", "version"] as const;

export class BadFile extends Error {}

export function bad(why: string): never {
  throw new BadFile(why);
}

function record(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) bad(`${what} is not an object`);
  return v as Record<string, unknown>;
}

function exactKeys(
  o: Record<string, unknown>,
  keys: readonly string[],
  optional: readonly string[],
  what: string,
): void {
  for (const k of keys) if (!Object.hasOwn(o, k)) bad(`${what} lacks ${k}`);
  for (const k of Object.keys(o)) {
    if (!keys.includes(k) && !optional.includes(k)) bad(`${what} has an unknown key`);
  }
}

function int(v: unknown, min: number, max: number, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    bad(`${what} is out of range`);
  }
  return v;
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") bad(`${what} is not a boolean`);
  return v;
}

function boundedString(v: unknown, max: number, what: string): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) bad(`${what} is not valid`);
  return v;
}

function parseLabel(
  v: unknown,
  isInstalled: (id: string) => boolean,
): { extensionId: string; version: string } {
  const o = record(v, "label");
  exactKeys(o, LABEL_KEYS, [], "label");
  const extensionId = boundedString(o["extensionId"], MAX_LABEL_EXTENSION_ID_LENGTH, "extensionId");
  const version = boundedString(o["version"], MAX_LABEL_VERSION_LENGTH, "version");
  if (!isInstalled(extensionId)) bad("the label names an extension that is not installed");
  return { extensionId, version };
}

function parseEntry(v: unknown): ObservationEntry {
  const o = record(v, "entry");
  exactKeys(o, ENTRY_KEYS, [], "entry");
  const outcome = o["o"];
  if (outcome !== "used" && outcome !== "refused" && outcome !== "unmatched") {
    bad("entry outcome is not valid");
  }
  const destination = boundedString(o["h"], MAX_NAME_LENGTH, "entry name");
  // An `unmatched` destination is the address a connection reached, which matched no declared host
  // (Windows, macOS): the writer keeps it verbatim only when it is an IP literal, so nothing else is
  // accepted here, and a host name never arrives under it. `used` and `refused` carry names, which
  // the writer sanitised.
  if (outcome === "unmatched") {
    if (isIP(destination) === 0) bad("an unmatched entry is not an IP address");
  } else if (!NAME_RE.test(destination)) {
    bad("entry name is outside the sanitised alphabet");
  }
  return {
    outcome,
    destination,
    port: int(o["p"], 0, MAX_PORT, "entry port"),
    count: int(o["n"], 1, Number.MAX_SAFE_INTEGER, "entry count"),
  };
}

function parseEntries(v: unknown): ObservationEntry[] {
  if (!Array.isArray(v)) bad("entries is not an array");
  if (v.length > MAX_ENTRIES) bad("too many entries");
  return v.map(parseEntry);
}

function parseOs(v: unknown): ObservationWindow["os"] {
  if (v !== "linux" && v !== "darwin" && v !== "win32") bad("os is not valid");
  return v;
}

const MAX_PORT = 65_535;

/** What `sanitiseName` can produce: the alphabet plus its `?` replacement. */
const NAME_RE = /^[A-Za-z0-9._?-]+$/;

/** One window file's body, parsed strictly. Throws `BadFile` on anything the writer never writes. */
export function parseObservationFile(
  text: string,
  isInstalled: (extensionId: string) => boolean,
): ObservationWindow {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    bad("not JSON");
  }
  const o = record(json, "file");
  exactKeys(o, TOP_KEYS, ["stopped"], "file");
  if (o["v"] !== OBSERVATION_FILE_VERSION) bad("unknown version");
  const seq = int(o["seq"], 0, MAX_FILES, "seq");
  const stopped = Object.hasOwn(o, "stopped");
  // The writer marks only its last file, at the one-day bound, and only with `true`.
  if (stopped && (o["stopped"] !== true || seq !== MAX_FILES)) bad("stopped is not valid");
  const runStart = bool(o["runStart"], "runStart");
  if (runStart !== (seq === 0)) bad("runStart disagrees with seq");
  bool(o["final"], "final");
  const fromMs = int(o["fromMs"], 0, Number.MAX_SAFE_INTEGER, "fromMs");
  const toMs = int(o["toMs"], fromMs, Number.MAX_SAFE_INTEGER, "toMs");
  const label = parseLabel(o["label"], isInstalled);
  return {
    // The run is the file name's; `readWindow` sets it once the name and the body agree.
    runKey: "",
    seq,
    extensionId: label.extensionId,
    version: label.version,
    os: parseOs(o["os"]),
    networkObserved: bool(o["networkObserved"], "networkObserved"),
    runStart,
    fromMs,
    toMs,
    entries: parseEntries(o["entries"]),
    dropped: int(o["dropped"], 0, Number.MAX_SAFE_INTEGER, "dropped"),
    stopped,
  };
}
