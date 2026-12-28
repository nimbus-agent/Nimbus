import type { ChildProcess } from "node:child_process";

/** How long a process outside the group may hold the child's pipes open after the child's exit. */
const PIPE_GRACE_MS = 1_000;

/**
 * Ends what `child` started together with it, and runs `cleanUp`: when the child exits, or when this
 * process does while the child still runs. `child` must lead its own process group (`detached`). It
 * gives macOS what bwrap's pid namespace gives Linux and the helper's job object gives Windows, with
 * two limits: a process that started a session of its own is outside the group, and nothing runs when
 * this process crashes, is killed, or gets a signal it does not handle.
 */
export function endGroupWithChild(child: ChildProcess, cleanUp: () => void): void {
  const { pid } = child;
  if (pid === undefined) {
    cleanUp(); // It never started.
    return;
  }
  const end = (): void => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Nobody is left in the group.
    }
    cleanUp();
  };
  process.once("exit", end);
  child.once("exit", () => {
    process.removeListener("exit", end);
    end();
    // `close` waits for everyone who holds a pipe of the child, a process outside the group too.
    const letGo = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, PIPE_GRACE_MS);
    child.once("close", () => clearTimeout(letGo));
  });
}
