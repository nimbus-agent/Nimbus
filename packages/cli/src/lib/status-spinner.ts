import { spinner } from "@clack/prompts";
import { hasOwnerTerminal, processTty, type TtyState } from "./owner-terminal.ts";

/** The part of clack's spinner that `nimbus start`, `stop` and `serve` use. */
export interface StatusSpinner {
  start(msg: string): void;
  message(msg: string): void;
  stop(msg: string): void;
}

/**
 * clack's spinner on a terminal, plain lines anywhere else. The spinner's `start` opens a readline
 * interface on stdin to hide typed keys, and under the desktop installer (NSIS `nsExec`, stdin a
 * pipe) Bun refuses that with `ENOTCONN: socket is not connected, open`: `nimbus stop` then threw
 * before it signalled the gateway, and the installer force-stopped it 20 s later (2026-12-12
 * Windows smoke pass). Progress `message`s are dropped off a terminal; `start` and `stop` print.
 */
export function statusSpinner(
  tty: TtyState = processTty(),
  write: (line: string) => void = (line) => console.log(line),
  makeSpinner: () => StatusSpinner = spinner,
): StatusSpinner {
  if (hasOwnerTerminal(tty)) return makeSpinner();
  return { start: write, message: () => undefined, stop: write };
}
