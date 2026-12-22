export async function waitFor<T>(
  check: () => T | null | undefined,
  opts: { timeout?: number; interval?: number } = {},
): Promise<T> {
  const timeout = opts.timeout ?? 2000;
  const interval = opts.interval ?? 10;
  const start = Date.now();
  while (true) {
    try {
      const result = check();
      if (result) return result;
    } catch {
      // ignore and retry
    }
    if (Date.now() - start > timeout) {
      throw new Error(`waitFor timed out after ${timeout}ms`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}
