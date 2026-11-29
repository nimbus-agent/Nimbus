/** Argv parsing for `nimbus computer terminal` (split out of computer.ts to keep it from growing). */
import { resolve } from "node:path";
export interface ParsedComputerTerminalArgs {
  readonly cwd: string;
  readonly shellId?: string;
  readonly maxActions?: number;
  readonly maxWallClockMs?: number;
}

const TERMINAL_USAGE =
  "Usage: nimbus computer terminal --cwd <dir> [--shell <id>] [--max-actions <n>] [--timeout <seconds>]";

/**
 * Parse `nimbus computer terminal` argv.
 *
 * `--cwd` is REQUIRED and resolved CLIENT-side, for the reason `exec.ts` resolves its filesystem
 * grant paths here: the gateway's working directory is not the caller's, so a relative value would
 * be meaningless by the time it crossed IPC — and the gateway refuses a relative path outright
 * rather than resolving it against something the caller never saw.
 */
export function parseComputerTerminalArgs(args: readonly string[]): ParsedComputerTerminalArgs {
  let cwd: string | undefined;
  let shellId: string | undefined;
  let maxActions: number | undefined;
  let maxWallClockMs: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const next = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${flag} requires a value\n${TERMINAL_USAGE}`);
      return v;
    };
    switch (flag) {
      case "--cwd":
        cwd = resolve(next());
        break;
      case "--shell":
        shellId = next();
        break;
      case "--max-actions": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`--max-actions must be a positive integer\n${TERMINAL_USAGE}`);
        }
        maxActions = n;
        break;
      }
      case "--timeout": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`--timeout must be a positive integer (seconds)\n${TERMINAL_USAGE}`);
        }
        maxWallClockMs = n * 1000;
        break;
      }
      default:
        throw new Error(`Unknown flag: ${flag}\n${TERMINAL_USAGE}`);
    }
  }

  if (cwd === undefined) throw new Error(`--cwd is required\n${TERMINAL_USAGE}`);
  return {
    cwd,
    ...(shellId === undefined ? {} : { shellId }),
    ...(maxActions === undefined ? {} : { maxActions }),
    ...(maxWallClockMs === undefined ? {} : { maxWallClockMs }),
  };
}
