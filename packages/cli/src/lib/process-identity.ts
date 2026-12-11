/**
 * Which executable a pid belongs to, so `nimbus stop` never signals a process that merely
 * inherited a dead gateway's pid. `gateway.json` outlives the gateway (a crash, a reboot), and
 * every OS reuses pids; on Windows `process.kill` is `TerminateProcess`, which the target cannot
 * refuse.
 *
 * The lookup is read-only and hidden: `tasklist` on Windows (present on every edition, no
 * PowerShell start-up cost), `/proc/<pid>/comm` on Linux, `ps -p <pid> -o comm=` on macOS. A lookup that cannot run
 * or answers in a form we do not recognise is `unknown`, and a caller must treat `unknown` as
 * "do not signal".
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type ProcessImageLookup =
  | { readonly status: "dead" }
  | { readonly status: "alive"; readonly image: string }
  | { readonly status: "unknown"; readonly detail: string };

export type LookupProcessImage = (pid: number) => Promise<ProcessImageLookup>;

const LOOKUP_TIMEOUT_MS = 5_000;

/** Linux `comm` holds at most 15 bytes (TASK_COMM_LEN 16, less the NUL). */
const LINUX_COMM_MAX = 15;

/**
 * The executables a Nimbus gateway runs as (see `resolve-gateway-launch.ts`): the compiled
 * `nimbus-gateway` (sibling of the CLI, `dist/`, or the desktop's bundled sidecar), or `bun`
 * running `dist/nimbus-gateway.js` or `packages/gateway/src/index.ts`. The `nimbus` CLI never
 * hosts the gateway in-process, so it is deliberately absent.
 */
const GATEWAY_IMAGE_STEMS: readonly string[] = ["nimbus-gateway", "bun"];

/**
 * Case-insensitive key the way NTFS and APFS compare names: each character upper-cased on its
 * own, and only when that yields a single character. A plain `toLowerCase()` folds U+212A (the
 * Kelvin sign) into "k" and changes the length of others ("İ"), which those file systems do not.
 */
function foldCase(s: string): string {
  let out = "";
  for (const ch of s) {
    const up = ch.toUpperCase();
    out += up.length === ch.length && up.toLowerCase() === ch.toLowerCase() ? up : ch;
  }
  return out;
}

/** Windows: the last segment after `\` or `/`, case-folded, a trailing `.exe` dropped. */
function windowsStem(image: string): string {
  const base = foldCase(image.slice(Math.max(image.lastIndexOf("/"), image.lastIndexOf("\\")) + 1));
  return base.endsWith(".EXE") ? base.slice(0, -".EXE".length) : base;
}

/** macOS and Linux: the last segment after `/` (POSIX names may contain `\`), case kept. */
function posixBase(image: string): string {
  return image.slice(image.lastIndexOf("/") + 1);
}

/** Drops exactly one trailing `\n` (the line end `/proc/<pid>/comm` and `ps` add), nothing else. */
function stripOneNewline(s: string): string {
  return s.endsWith("\n") ? s.slice(0, -1) : s;
}

/**
 * What Linux keeps in `comm` for an executable named `name`, as `readLinuxComm` reads it: the
 * ORIGINAL name's first {@link LINUX_COMM_MAX} UTF-8 bytes, decoded the same way (`utf8`), so a
 * cut inside a multibyte character becomes U+FFFD here exactly as it does in the observed `comm`.
 */
export function linuxCommOf(name: string): string {
  return Buffer.from(name, "utf8").subarray(0, LINUX_COMM_MAX).toString("utf8");
}

/**
 * True when `image` (a bare name or a full path, as the platform's lookup reports it) is one of
 * the gateway's executables, or the base name of `NIMBUS_GATEWAY_EXECUTABLE` when that override
 * is set. The observed name is never trimmed, re-cased or split beyond what each platform's
 * lookup itself reports.
 * - Linux: `comm` (already the kernel's base name) is compared RAW and exactly (case, whitespace,
 *   `\` and any U+FFFD kept) with each accepted base name (split on `/` only, `.exe` kept) put
 *   through {@link linuxCommOf}. Linux names are case-sensitive and `comm` keeps the case.
 * - macOS: `ps` reports a POSIX path; its base name (split on `/` only) is compared
 *   case-insensitively (the default APFS volume is case-insensitive), `.exe` kept.
 * - Windows: base names (split on `\` and `/`) are compared case-insensitively with a trailing
 *   `.exe` ignored, as NTFS and process image names are.
 * The override is trimmed because `resolve-gateway-launch.ts` trims it before spawning it.
 */
export function isNimbusGatewayImage(
  image: string,
  platform: NodeJS.Platform,
  overrideExecutable?: string,
): boolean {
  const override = overrideExecutable?.trim() ?? "";
  let observed: string;
  let expected: (name: string) => string;
  if (platform === "linux") {
    observed = image;
    expected = (name) => linuxCommOf(posixBase(name));
  } else if (platform === "win32") {
    observed = windowsStem(image);
    expected = windowsStem;
  } else {
    observed = foldCase(posixBase(image));
    expected = (name) => foldCase(posixBase(name));
  }
  if (observed === "") {
    return false;
  }
  const accepted = override === "" ? GATEWAY_IMAGE_STEMS : [...GATEWAY_IMAGE_STEMS, override];
  return accepted.some((name) => {
    const want = expected(name);
    return want !== "" && want === observed;
  });
}

/** Parses `tasklist /FI "PID eq <pid>" /FO CSV /NH`. A clean run with no matching row is `dead`. */
export function parseTasklistCsv(
  stdout: string,
  exitCode: number,
  pid: number,
): ProcessImageLookup {
  if (exitCode !== 0) {
    return { status: "unknown", detail: `tasklist exited ${String(exitCode)}` };
  }
  for (const line of stdout.split(/\r?\n/)) {
    // Windows file names cannot contain `"`, so the first two quoted fields are exact.
    const m = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] === String(pid)) {
      return { status: "alive", image: m[1] };
    }
  }
  return { status: "dead" };
}

/**
 * Parses `ps -p <pid> -o comm=`: exit 1 with no output means no such process. Only the one
 * trailing newline is dropped; a path's own whitespace is part of the name.
 */
export function parsePsComm(stdout: string, exitCode: number): ProcessImageLookup {
  const image = stripOneNewline(stdout);
  if (exitCode === 0 && image !== "") {
    return { status: "alive", image };
  }
  if (exitCode === 1 && image === "") {
    return { status: "dead" };
  }
  return { status: "unknown", detail: `ps exited ${String(exitCode)}` };
}

/** The slice of a spawned process {@link runHidden} reads; `Bun.spawn`'s result satisfies it. */
export type HiddenProcess = {
  readonly stdout: unknown;
  readonly exited: Promise<number>;
  readonly signalCode: string | number | null;
};

export type SpawnHidden = (
  argv: string[],
  options: {
    stdin: "ignore";
    stdout: "pipe";
    stderr: "ignore";
    windowsHide: true;
    timeout: number;
  },
) => HiddenProcess;

const bunSpawnHidden: SpawnHidden = (argv, options) => Bun.spawn(argv, options);

/** A finished lookup command, or a string saying why it did not finish. */
export type RunHidden = (argv: string[]) => Promise<{ stdout: string; code: number } | string>;

/** Runs a lookup command hidden, with a timeout; `spawn` is injectable for tests. */
export async function runHidden(
  argv: string[],
  spawn: SpawnHidden = bunSpawnHidden,
): Promise<{ stdout: string; code: number } | string> {
  try {
    const proc = spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
      timeout: LOOKUP_TIMEOUT_MS,
    });
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null) {
      return `${argv[0] ?? "lookup"} was stopped (${String(proc.signalCode)})`;
    }
    return { stdout, code };
  } catch (e) {
    return `${argv[0] ?? "lookup"} could not be started: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * Linux reads `/proc/<pid>/comm` directly: slim container images (the Bun Docker image among
 * them) ship without `ps`. The file is world-readable; a missing `/proc/<pid>` is a dead pid.
 */
export async function readLinuxComm(
  pid: number,
  procRoot = "/proc",
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<ProcessImageLookup> {
  try {
    // Only the kernel's line end goes: a name whose 15-byte cut ends in a space keeps it.
    const comm = stripOneNewline(await read(join(procRoot, String(pid), "comm")));
    return comm === ""
      ? { status: "unknown", detail: "empty comm" }
      : { status: "alive", image: comm };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") {
      return { status: "dead" };
    }
    return { status: "unknown", detail: `reading comm failed: ${String(code ?? e)}` };
  }
}

/** What {@link lookupProcessImageOn} reaches: the platform, the command runner, the comm reader. */
export type ProcessLookupDeps = {
  readonly platform: NodeJS.Platform;
  readonly run: RunHidden;
  readonly readComm: (pid: number) => Promise<ProcessImageLookup>;
};

/** The lookup with its platform and I/O injected, so every platform's arm runs on every OS. */
export async function lookupProcessImageOn(
  pid: number,
  deps: ProcessLookupDeps,
): Promise<ProcessImageLookup> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { status: "unknown", detail: `pid ${String(pid)} is not a process id` };
  }
  if (deps.platform === "win32") {
    const r = await deps.run(["tasklist", "/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"]);
    return typeof r === "string"
      ? { status: "unknown", detail: r }
      : parseTasklistCsv(r.stdout, r.code, pid);
  }
  if (deps.platform === "linux") {
    return deps.readComm(pid);
  }
  const r = await deps.run(["ps", "-p", String(pid), "-o", "comm="]);
  return typeof r === "string" ? { status: "unknown", detail: r } : parsePsComm(r.stdout, r.code);
}

/** The real lookup; tests of callers inject their own {@link LookupProcessImage}. */
export const lookupProcessImage: LookupProcessImage = (pid) =>
  lookupProcessImageOn(pid, {
    platform: process.platform,
    run: (argv) => runHidden(argv),
    readComm: (p) => readLinuxComm(p),
  });
