/**
 * Test preload — on macOS, a child's end is never reported while `Bun.spawn` is still running.
 *
 * https://github.com/oven-sh/bun/issues/45483: under `bun test` on macOS a quick child's `onExit`
 * can be called before `spawn` has returned. `node:child_process` then emits `exit` and `close`
 * before anyone can listen, and the test hangs until its timeout. Remove this preload once the Bun
 * this repository uses has the fix.
 */

/**
 * Wraps `Bun.spawn`, in both call forms. An `onExit` that arrives during the call is delivered with
 * `setImmediate`, not a microtask: a waiting `await proc.exited` must still resume first.
 */
export function deferEarlyExit<Spawn extends (...args: never[]) => unknown>(spawn: Spawn): Spawn {
  return new Proxy(spawn, {
    apply(target, thisArg, args: unknown[]): unknown {
      const at = Array.isArray(args[0]) ? 1 : 0;
      const options = args[at] as { onExit?: unknown } | undefined;
      const onExit = options?.onExit;
      if (typeof onExit !== "function") return Reflect.apply(target, thisArg, args);

      let returned = false;
      const inOrder = function (this: unknown, ...exit: unknown[]): void {
        if (returned) Reflect.apply(onExit, this, exit);
        else setImmediate(() => Reflect.apply(onExit, this, exit));
      };
      const child = Reflect.apply(target, thisArg, args.with(at, { ...options, onExit: inOrder }));
      returned = true;
      return child;
    },
  });
}

if (process.platform === "darwin") Bun.spawn = deferEarlyExit(Bun.spawn);
