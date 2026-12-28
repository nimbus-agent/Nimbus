import { lstatSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { readLine } from "../lib/read-line.ts";
import { needsPassphrase, PASSPHRASE_NEEDS_TERMINAL } from "../lib/vault-unlock.ts";
import { requireProfilePaths } from "../paths.ts";
import { awaitGatewayState } from "./init.ts";
import { ownerCommandIo } from "./owner-command-io.ts";
import { projectPlan, projectRun, renderPlan, renderRun } from "./panic-render.ts";
import { runStart } from "./start.ts";

/**
 * `nimbus panic [--plan] [--json] [--out <file> [--force]] [--yes]`: the owner thinks someone copied
 * data off this machine. One `panic.run` call severs every door Nimbus controls (the gateway runs
 * the fixed, audited steps); `--plan` prints the panic card (`panic.plan`) and changes nothing.
 *
 * Owner-only: the connection declares kind `cli` before either call, or the gateway refuses it.
 * The run asks the owner to type `panic`; `--yes` skips that for scripts. In a non-TTY without
 * `--yes` it refuses (exit 2) and reads nothing. The CLI never touches the Vault: a gateway that is
 * not running is offered a start in a TTY only.
 */

export const PANIC_USAGE = "Usage: nimbus panic [--plan] [--json] [--out <file> [--force]] [--yes]";

export const PANIC_CONFIRM_WORD = "panic";

export type PanicArgs = {
  plan: boolean;
  json: boolean;
  yes: boolean;
  force: boolean;
  out?: string;
};

export function parsePanicArgs(argv: readonly string[]): PanicArgs {
  const args: PanicArgs = { plan: false, json: false, yes: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--plan") args.plan = true;
    else if (a === "--json") args.json = true;
    else if (a === "--yes" || a === "-y") args.yes = true;
    else if (a === "--force") args.force = true;
    else if (a === "--out") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("-") || v === "") throw new Error(PANIC_USAGE);
      args.out = v;
      i++;
    } else throw new Error(PANIC_USAGE);
  }
  if (args.out !== undefined && !args.plan) {
    throw new Error(`--out only with --plan (the run's report goes to stdout)\n${PANIC_USAGE}`);
  }
  if (args.force && args.out === undefined) {
    throw new Error(`--force only with --out\n${PANIC_USAGE}`);
  }
  return args;
}

export interface PanicClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  call<T>(method: string, params?: unknown): Promise<T>;
}

/** File effects for `--out`, injected so a test can point them anywhere. */
export interface PanicFiles {
  readonly exists: (path: string) => boolean;
  /** Writes `text`; without `force`, fails rather than replace a file that appeared meanwhile. */
  readonly write: (path: string, text: string, force: boolean) => Promise<void>;
  readonly resolve: (path: string) => string;
}

/**
 * The card names every credential and peer: it is written owner-only (0600). `mode` applies only
 * when the file is created, so a `--force` over an existing file sets it again.
 */
export const REAL_PANIC_FILES: PanicFiles = {
  // A broken link counts as there: on Windows `wx` would write through it. A path that cannot be
  // looked at counts as free: the write then reports what is wrong with it.
  exists: (p) => {
    try {
      return lstatSync(p, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false;
    }
  },
  // `--force` removes the old path first and always creates a fresh file (`wx`, 0600): the card is
  // never written into an existing file's looser mode, and a symlink at the path is replaced, not
  // followed.
  write: async (p, text, force) => {
    if (force) await rm(p, { force: true });
    await writeFile(p, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  },
  resolve: (p) => resolve(p),
};

/** Every effect `nimbus panic` has, injected so a test never reads stdin or starts a process. */
export interface PanicIo {
  readonly isTty: boolean;
  /** One question; with `--json` it is written to stderr so stdout stays the JSON document. */
  readonly ask: (question: string, toStderr: boolean) => Promise<string>;
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly readState: () => Promise<{ socketPath: string } | undefined>;
  readonly makeClient: (socketPath: string) => PanicClient;
  /** Start the gateway with the CLI's own start path; true once its state file is readable. */
  readonly startGateway: (json: boolean) => Promise<boolean>;
  readonly files: PanicFiles;
  readonly demo: boolean;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The typed confirmation, or the non-TTY refusal. True when the run may go ahead. */
async function confirmRun(args: PanicArgs, io: PanicIo): Promise<boolean> {
  if (args.plan || args.yes) return true;
  if (!io.isTty) {
    io.err(
      "nimbus panic asks you to type `panic` to confirm; run it in a terminal, or pass --yes. Nothing was sent to the gateway.\n",
    );
    io.setExitCode(2);
    return false;
  }
  const answer = await io.ask(
    "nimbus panic stops LAN and ChatOps, deletes every HTTP bearer token, revokes every delegation, grant and LAN pairing, and rotates the identity and signing keys. Type `panic` to continue: ",
    args.json,
  );
  if (answer.trim() === PANIC_CONFIRM_WORD) return true;
  io.err("Nothing changed.\n");
  io.setExitCode(1);
  return false;
}

/** The gateway's socket, offering a start in a TTY. `undefined` means: stop, exit code set. */
async function gatewaySocket(args: PanicArgs, io: PanicIo): Promise<string | undefined> {
  const state = await io.readState();
  if (state !== undefined) return state.socketPath;
  const hint = gatewayNotRunningMessage(io.demo);
  if (!io.isTty) {
    io.err(`${hint}\n`);
    io.setExitCode(1);
    return undefined;
  }
  const answer = (
    await io.ask("The gateway is not running. Start the gateway now? [y/N] ", args.json)
  )
    .trim()
    .toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    io.err(`${hint}\n`);
    io.setExitCode(1);
    return undefined;
  }
  const started = await io.startGateway(args.json);
  const after = started ? await io.readState() : undefined;
  if (after === undefined) {
    io.err("The gateway did not start; nothing was changed.\n");
    io.setExitCode(1);
    return undefined;
  }
  return after.socketPath;
}

async function writeCard(args: PanicArgs, io: PanicIo, text: string): Promise<void> {
  const path = io.files.resolve(args.out ?? "");
  try {
    await io.files.write(path, text, args.force);
  } catch (e) {
    io.err(`Could not write the panic card to ${path}: ${errText(e)}\n`);
    io.setExitCode(1);
    return;
  }
  io.out(`Panic card written to ${path}\n`);
}

async function callGateway(args: PanicArgs, io: PanicIo, client: PanicClient): Promise<void> {
  await declareCliClientKind(client);
  if (args.plan) {
    const inv = projectPlan(await client.call<unknown>("panic.plan", {}));
    const text = args.json ? `${JSON.stringify(inv, null, 2)}\n` : renderPlan(inv);
    if (args.out === undefined) io.out(text);
    else await writeCard(args, io, text);
    return;
  }
  const result = projectRun(
    await client.call<unknown>("panic.run", { confirm: PANIC_CONFIRM_WORD }),
  );
  io.out(args.json ? `${JSON.stringify(result, null, 2)}\n` : renderRun(result));
  if (result.anyFailed) io.setExitCode(1);
}

export async function runPanicWithIo(argv: readonly string[], io: PanicIo): Promise<void> {
  let args: PanicArgs;
  try {
    args = parsePanicArgs(argv);
  } catch (e) {
    io.err(`${errText(e)}\n`);
    io.setExitCode(2);
    return;
  }
  // Refuse an existing card before anything is sent (the write itself refuses one too).
  if (args.out !== undefined && !args.force && io.files.exists(io.files.resolve(args.out))) {
    io.err(`${io.files.resolve(args.out)} already exists; pass --force to replace it.\n`);
    io.setExitCode(2);
    return;
  }
  if (!(await confirmRun(args, io))) return;
  const socketPath = await gatewaySocket(args, io);
  if (socketPath === undefined) return;
  const client = io.makeClient(socketPath);
  try {
    await client.connect();
    await callGateway(args, io, client);
  } catch (e) {
    io.err(`nimbus panic: ${errText(e)}\n`);
    io.setExitCode(1);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/** `runStart` reports through `process.exitCode`; read its verdict, then wait for the state file. */
export async function startGatewayForPanic(
  json: boolean,
  start: typeof runStart = runStart,
  readState: typeof readGatewayState = readGatewayState,
): Promise<boolean> {
  const paths = requireProfilePaths();
  if (json && needsPassphrase(paths)) {
    // The prompt writes to stdout, which has to stay one JSON document.
    console.error(PASSPHRASE_NEEDS_TERMINAL);
    return false;
  }
  process.exitCode = 0;
  await start(["--no-wizard"]);
  const failed = (process.exitCode ?? 0) !== 0;
  process.exitCode = 0;
  if (failed) return false;
  return await awaitGatewayState({ readState: () => readState(paths) });
}

function realIo(): PanicIo {
  return {
    ...ownerCommandIo(),
    ask: (q, toStderr) => readLine(q, undefined, toStderr ? process.stderr : process.stdout),
    startGateway: (json) => startGatewayForPanic(json),
    files: REAL_PANIC_FILES,
  };
}

export async function runPanic(argv: string[]): Promise<void> {
  await runPanicWithIo(argv, realIo());
}
