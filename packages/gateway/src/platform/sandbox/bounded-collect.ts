// Drains a one-shot child under a wall clock and an output cap. Shared by the runners that spawn a
// child, read one document from its stdout and stop it if it overruns (`iac-cost-runner.ts`,
// `clips/pdf/pdf-extract-runner.ts`).
import type { ChildProcess } from "node:child_process";

export interface ChildOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly failure?: "spawn" | "timeout" | "overflow";
}

export interface Bounds {
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly maxStdoutBytes: number;
}

/** Drains the child under the time and output bounds. stderr is counted and discarded. */
export function collect(child: ChildProcess, bounds: Bounds): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: ChildOutcome["failure"];
    let done = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: "timeout" | "overflow", signal: "SIGTERM" | "SIGKILL"): void => {
      if (failure !== undefined) return;
      failure = why;
      child.kill(signal);
      if (signal === "SIGTERM") {
        escalation = setTimeout(() => {
          if (!done) child.kill("SIGKILL");
        }, bounds.killGraceMs);
      }
    };
    const timer = setTimeout(() => stop("timeout", "SIGTERM"), bounds.timeoutMs);
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (escalation !== undefined) clearTimeout(escalation);
      resolve({
        code,
        stdout: Buffer.concat(chunks).toString("utf8"),
        ...(failure === undefined ? {} : { failure }),
      });
    };
    child.stdout?.on("data", (c: Buffer) => {
      if (failure !== undefined) return;
      bytes += c.length;
      if (bytes > bounds.maxStdoutBytes) stop("overflow", "SIGKILL");
      else chunks.push(c);
    });
    child.stderr?.on("data", () => {
      // drained so a full pipe never stalls the child; never read (it can echo its input)
    });
    child.on("error", () => {
      failure ??= "spawn";
      finish(null);
    });
    child.on("close", (code: number | null) => finish(code));
  });
}
