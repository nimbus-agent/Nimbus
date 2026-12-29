/**
 * Asks the recorded gateway to stop by itself (`gateway.stop`). It works the same on every system: Windows has
 * no signal a process could answer (`process.kill` ends it at once), and a signal cannot be refused, which
 * the gateway does while an approved infrastructure change runs.
 */

import { asRecord } from "../../lib/json-object.ts";
import { createIpcClient } from "../../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../../lib/strip-terminal-text.ts";

/** An approved infrastructure change, as the gateway names it. */
export type RunningChange = { readonly what: string; readonly startedAt: number | undefined };

export type StopAnswer = {
  /** False: refused, because `changes` run; the gateway goes on working. */
  readonly stopping: boolean;
  readonly changes: readonly RunningChange[];
};

export type AskToStop = (
  gateway: { readonly pid: number; readonly socketPath: string },
  force: boolean,
  limitMs: number,
) => Promise<StopAnswer | undefined>;

/** The latest time a `Date` can hold. */
const MAX_DATE_MS = 8.64e15;
const MAX_NAME_LENGTH = 60;
const UNNAMED_CHANGE = "an infrastructure change";

/** The name goes to a terminal: anything but short plain text becomes a general word. */
function changeOf(raw: unknown): RunningChange {
  const { what, startedAt } = asRecord(raw);
  const name = typeof what === "string" ? stripTerminalText(what).trim() : "";
  return {
    what: name === "" || name.length > MAX_NAME_LENGTH ? UNNAMED_CHANGE : name,
    startedAt:
      typeof startedAt === "number" && startedAt > 0 && startedAt <= MAX_DATE_MS
        ? startedAt
        : undefined,
  };
}

function answerOf(reply: unknown): StopAnswer | undefined {
  const { stopping, changes } = asRecord(reply);
  if (typeof stopping !== "boolean") return undefined;
  return { stopping, changes: Array.isArray(changes) ? changes.map(changeOf) : [] };
}

/**
 * The gateway's answer, or undefined when there is none within `limitMs`: an older gateway does not know the
 * method, a hung or starting one is silent, and another gateway behind the socket refuses the pid. The
 * caller then ends the process by a signal.
 */
export const askGatewayToStop: AskToStop = async ({ pid, socketPath }, force, limitMs) => {
  const client = createIpcClient(socketPath, limitMs);
  const ask = async (): Promise<StopAnswer | undefined> => {
    await client.connect();
    return answerOf(await client.call("gateway.stop", force ? { pid, force } : { pid }));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  try {
    return await Promise.race([ask(), late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    await client.disconnect().catch(() => undefined);
  }
};

/** "Terraform apply, started 14:02; Kubernetes pod delete, started 14:05", in local time. */
export function describeChanges(changes: readonly RunningChange[]): string {
  if (changes.length === 0) return UNNAMED_CHANGE;
  const two = (n: number): string => String(n).padStart(2, "0");
  return changes
    .map(({ what, startedAt }) => {
      if (startedAt === undefined) return what;
      const at = new Date(startedAt);
      return `${what}, started ${two(at.getHours())}:${two(at.getMinutes())}`;
    })
    .join("; ");
}
