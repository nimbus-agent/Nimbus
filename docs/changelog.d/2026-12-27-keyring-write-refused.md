- **2026-12-27: a credential the Linux keyring never took is refused (`vault/linux.ts`).**
  What changed: when `secret-tool` exited before it had read the value, Bun could report the failed
  write to the write's callback alone, and exit code 0 then counted as stored. A store now listens to
  the callback and to the stream's `error` event, and waits for both before it answers. Linux only.
  Stated bounds: unchanged. A value that fits the pipe buffer is accepted by the OS before the tool
  reads it, so a tool that drops one is caught only by its exit code.
  Who must act: nobody.
