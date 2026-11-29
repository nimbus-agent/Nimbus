/**
 * Make this process look like it has an interactive terminal (stdin AND stdout TTY), for a test of
 * a command that checks for one before it sends an owner approval (OR-P2-NOTTY). Returns the
 * function that puts both back exactly as they were.
 */
export function forceOwnerTty(value = true): () => void {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, writable: true, value });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, writable: true, value });
  return () => {
    for (const [stream, saved] of [
      [process.stdin, stdin],
      [process.stdout, stdout],
    ] as const) {
      if (saved === undefined) Reflect.deleteProperty(stream, "isTTY");
      else Object.defineProperty(stream, "isTTY", saved);
    }
  };
}
