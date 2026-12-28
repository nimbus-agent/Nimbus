import { PlatformInitError } from "./errors.ts";

/** A listener's port is taken. Its message is all the owner needs, so the start reports it as it is. */
export class PortInUseError extends PlatformInitError {}

export interface ChosenPort {
  /** What listens there, as the start of a sentence: "LAN access". */
  readonly what: string;
  readonly port: number;
  /** The setting that chose the port. */
  readonly setting: string;
}

/** `err`, or the sentence for a port that another program holds. */
export function explainTakenPort(err: unknown, { what, port, setting }: ChosenPort): unknown {
  if (!(err instanceof Error && "code" in err && err.code === "EADDRINUSE")) return err;
  return new PortInUseError(
    `${what} cannot start: another program already uses port ${String(port)}. Stop that program, or choose another port with ${setting}.`,
  );
}

export function namingTheTakenPort<T>(chosen: ChosenPort, listen: () => T): T {
  try {
    return listen();
  } catch (err) {
    throw explainTakenPort(err, chosen);
  }
}
