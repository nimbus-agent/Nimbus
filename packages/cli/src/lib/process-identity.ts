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

function imageBase(image: string): string {
  const parts = image.trim().split(/[\\/]/);
  return (parts.at(-1) ?? "").toLowerCase();
}

function imageStem(image: string): string {
  const base = imageBase(image);
  return base.endsWith(".exe") ? base.slice(0, -".exe".length) : base;
}

/**
 * The first {@link LINUX_COMM_MAX} UTF-8 BYTES of `name`, as the kernel keeps them in `comm`, but
 * never ending inside a multibyte character: a cut that splits one drops the partial character.
 */
export function truncateToCommBytes(name: string): string {
  let out = "";
  let bytes = 0;
  for (const ch of name) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > LINUX_COMM_MAX) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/**
 * `comm` as `readLinuxComm` decodes it: a kernel cut inside a multibyte character leaves a partial
 * sequence that decodes to trailing U+FFFD; dropping those matches {@link truncateToCommBytes}.
 */
function normaliseLinuxComm(comm: string): string {
  return imageBase(comm).replace(/�+$/u, "");
}

/**
 * True when `image` (a bare name or a full path, as the platform's lookup reports it) is one of
 * the gateway's executables, or the base name of `NIMBUS_GATEWAY_EXECUTABLE` when that override
 * is set. Case-insensitive. On Windows and macOS a trailing `.exe` is ignored; on Linux `comm` is
 * compared against each FULL base name (`.exe` kept) cut to the 15 UTF-8 bytes `comm` keeps.
 */
export function isNimbusGatewayImage(
  image: string,
  platform: NodeJS.Platform,
  overrideExecutable?: string,
): boolean {
  const override = overrideExecutable?.trim();
  const hasOverride = override !== undefined && override !== "";
  if (platform === "linux") {
    const comm = normaliseLinuxComm(image);
    if (comm === "") {
      return false;
    }
    const accepted = [...GATEWAY_IMAGE_STEMS];
    if (hasOverride) {
      accepted.push(imageBase(override));
    }
    return accepted.some((name) => name !== "" && truncateToCommBytes(name) === comm);
  }
  const stem = imageStem(image);
  if (stem === "") {
    return false;
  }
  const accepted = [...GATEWAY_IMAGE_STEMS];
  if (hasOverride) {
    accepted.push(imageStem(override));
  }
  return accepted.includes(stem);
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

/** Parses `ps -p <pid> -o comm=`: exit 1 with no output means no such process. */
export function parsePsComm(stdout: string, exitCode: number): ProcessImageLookup {
  const image = stdout.trim();
  if (exitCode === 0 && image !== "") {
    return { status: "alive", image };
  }
  if (exitCode === 1 && image === "") {
    return { status: "dead" };
  }
  return { status: "unknown", detail: `ps exited ${String(exitCode)}` };
}

async function runHidden(argv: string[]): Promise<{ stdout: string; code: number } | string> {
  try {
    const proc = Bun.spawn(argv, {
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
export async function readLinuxComm(pid: number, procRoot = "/proc"): Promise<ProcessImageLookup> {
  try {
    const comm = (await readFile(join(procRoot, String(pid), "comm"), "utf8")).trim();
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

/** The real lookup; tests of callers inject their own {@link LookupProcessImage}. */
export const lookupProcessImage: LookupProcessImage = async (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { status: "unknown", detail: `pid ${String(pid)} is not a process id` };
  }
  if (process.platform === "win32") {
    const r = await runHidden(["tasklist", "/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"]);
    return typeof r === "string"
      ? { status: "unknown", detail: r }
      : parseTasklistCsv(r.stdout, r.code, pid);
  }
  if (process.platform === "linux") {
    return readLinuxComm(pid);
  }
  const r = await runHidden(["ps", "-p", String(pid), "-o", "comm="]);
  return typeof r === "string" ? { status: "unknown", detail: r } : parsePsComm(r.stdout, r.code);
};
