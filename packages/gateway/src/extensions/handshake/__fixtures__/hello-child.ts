/**
 * A child process for the `__nimbus-handshake` tests. The mode comes from argv[2]; every mode
 * writes `pid=<n>` to stderr first, so a test can check afterwards that the child is gone.
 *
 * - `speak`: the SDK-template connector shape (nimbus-sdk tools/create-connector/templates/
 *   typescript/main.ts): `performHandshake` with a caller-owned `NdjsonLineReader` over ONE stdin
 *   iterator, then every later line echoed to stdout as `echo:<line>`. It lists any
 *   `NIMBUS_HANDSHAKE*` env key it can see on stderr as `env=<key>`, and exits 0 on stdin EOF.
 * - `banner`: a non-JSON first line, then waits for stdin EOF.
 * - `silent-exit`: exits at once, saying nothing.
 * - `ignore-eof`: never says hello and keeps running after stdin EOF, until killed.
 * - `ignore-term`: `ignore-eof`, and SIGTERM ignored too (POSIX only), so only SIGKILL ends it.
 * - `stubborn`: a valid hello, then ignores stdin EOF (SIGTERM still ends it) — the extension the
 *   role's signal ladder exists for.
 * - `big`: its hello and a 2 MiB line in ONE write, then exits.
 */
import { encodeHello, NdjsonLineReader, performHandshake } from "@nimbus-dev/sdk/ipc";

const mode = process.argv[2];
// Before `pid=`: a test SIGTERMs as soon as it reads the pid, so the handler must already be there.
if (mode === "ignore-term") process.on("SIGTERM", () => {});
process.stderr.write(`pid=${process.pid}\n`);

// One iterator for the whole process, made on first use: `big` and `silent-exit` never touch stdin,
// and an open stdin reader would keep `big` alive until the parent closed it.
let stdinChunks: AsyncIterator<Uint8Array> | undefined;
async function readChunk(): Promise<Uint8Array | null> {
  stdinChunks ??= process.stdin[Symbol.asyncIterator]();
  const next = await stdinChunks.next();
  return next.done === true ? null : new Uint8Array(next.value);
}

async function drainStdin(): Promise<void> {
  let chunk = await readChunk();
  while (chunk !== null) chunk = await readChunk(); // NOSONAR S9382: stdin is drained one chunk at a time, in order
}

async function speak(): Promise<void> {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("NIMBUS_HANDSHAKE")) process.stderr.write(`env=${key}\n`);
  }
  const reader = new NdjsonLineReader();
  const result = await performHandshake(
    {
      read: readChunk,
      write: async (chunk) => {
        process.stdout.write(chunk);
      },
    },
    { localVersions: ["1"], reader },
  );
  if (!result.ok) {
    process.stderr.write(`refused: ${result.reason}\n`);
    process.exit(20);
  }
  for (const line of result.pending) process.stdout.write(`echo:${line}\n`);
  for (;;) {
    const chunk = await readChunk();
    if (chunk === null) break;
    for (const line of reader.push(chunk)) process.stdout.write(`echo:${line}\n`);
  }
  process.exitCode = 0;
}

if (mode === "speak") {
  await speak();
} else if (mode === "banner") {
  process.stdout.write("Welcome to the example server\n");
  await drainStdin();
} else if (mode === "silent-exit") {
  process.exit(0);
} else if (mode === "ignore-eof" || mode === "ignore-term") {
  setInterval(() => {}, 60_000);
  await drainStdin();
} else if (mode === "stubborn") {
  process.stdout.write(`${encodeHello(["1"])}\n`);
  setInterval(() => {}, 60_000);
  await drainStdin();
} else if (mode === "big") {
  process.stdout.write(`${encodeHello(["1"])}\n${"x".repeat(2_097_152)}\n`);
} else {
  process.stderr.write(`hello-child: unknown mode ${String(mode)}\n`);
  process.exit(2);
}
