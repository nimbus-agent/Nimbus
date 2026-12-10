export type SpawnMode = "marker" | "exit";

export interface SpawnAndTimeOptions {
  cmd: string;
  args: string[];
  mode: SpawnMode;
  marker?: RegExp;
  timeoutMs?: number;
  spawn?: typeof Bun.spawn;
  env?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 30_000;

interface ProcSubset {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal?: number | NodeJS.Signals) => void;
}

async function readUntilMatch(
  stream: ReadableStream<Uint8Array>,
  marker: RegExp,
  onMatch: (match: RegExpExecArray) => void,
  signal: AbortSignal,
  onChunk?: (chunk: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      const chunk = decoder.decode(value, { stream: true });
      onChunk?.(chunk);
      buf += chunk;
      const match = marker.exec(buf);
      if (match !== null) {
        onMatch(match);
        return;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/** The output streams a marker watch reads. */
export interface MarkerStreams {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

export interface MarkerWatchHooks {
  /** Runs once, synchronously, at the first sighting and before `matched` resolves. */
  onFirstMatch?: (match: RegExpExecArray) => void;
  /** Receives each decoded stderr chunk as it is read. */
  onStderrChunk?: (chunk: string) => void;
}

export interface MarkerWatch {
  /** Resolves at the first sighting; never rejects, and stays pending if the marker never shows. */
  readonly matched: Promise<void>;
  /** Resolves once both streams were read to their end (or to the marker); never rejects. */
  readonly closed: Promise<void>;
  isMatched(): boolean;
}

/**
 * Reads a child's stdout AND stderr for `marker` and reports the first sighting on either stream:
 * the TUI writes its first-frame marker to stderr, the gateway its ready banner to stdout. Each
 * stream is read until it shows the marker or ends; once either has shown it, the other stops at
 * its next chunk. Deadlines and exit handling stay with the caller, because they differ per bench.
 */
export function watchForMarker(
  streams: MarkerStreams,
  marker: RegExp,
  hooks: MarkerWatchHooks = {},
): MarkerWatch {
  const ac = new AbortController();
  let matched = false;
  let resolveMatched!: () => void;
  const matchedPromise = new Promise<void>((resolve) => {
    resolveMatched = resolve;
  });
  const onMatch = (match: RegExpExecArray): void => {
    if (matched) return;
    matched = true;
    hooks.onFirstMatch?.(match);
    ac.abort();
    resolveMatched();
  };
  const reads = [
    readUntilMatch(streams.stdout, marker, onMatch, ac.signal),
    readUntilMatch(streams.stderr, marker, onMatch, ac.signal, hooks.onStderrChunk),
  ];
  const closed = Promise.allSettled(reads).then(() => undefined);
  return { matched: matchedPromise, closed, isMatched: () => matched };
}

/** How long an exited child's remaining output is read before "exited before marker" is final. */
const EXIT_DRAIN_GRACE_MS = 500;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function validateMarkerOpts(opts: SpawnAndTimeOptions): void {
  if (opts.mode !== "marker") return;
  if (opts.marker === undefined) {
    throw new Error("spawnAndTimeToMarker: mode='marker' requires a marker RegExp");
  }
  if (opts.marker.global || opts.marker.sticky) {
    throw new Error("spawnAndTimeToMarker: marker must not have the g or y flag");
  }
}

function spawnChild(opts: SpawnAndTimeOptions): ProcSubset {
  const spawn = opts.spawn ?? Bun.spawn;
  const stdio = opts.mode === "exit" ? "ignore" : "pipe";
  const child = spawn([opts.cmd, ...opts.args], {
    stdin: "ignore",
    stdout: stdio,
    stderr: stdio,
    // Matches how the Gateway spawns in production, so the measured cost is the real one.
    windowsHide: true,
    ...(opts.env !== undefined && { env: { ...process.env, ...opts.env } }),
  });
  // Bun's Subprocess types stdout/stderr as `ReadableStream | undefined` (the
  // "ignore" case); ProcSubset narrows them. The shapes are runtime-compatible
  // for what the bench reads, so bridge through unknown.
  return child as unknown as ProcSubset; // NOSONAR S4325: required Bun-Subprocess→ProcSubset bridge
}

async function runExitMode(proc: ProcSubset, start: number, timeoutMs: number): Promise<number> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await Promise.race([
      proc.exited,
      new Promise<number>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`spawn-and-time timeout after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    const elapsed = performance.now() - start;
    if (exitCode !== 0) {
      throw new Error(`child exited with code ${exitCode}`);
    }
    return elapsed;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

/** The time to the marker and the marker's match. */
export interface MarkerHit {
  readonly elapsedMs: number;
  readonly match: RegExpExecArray;
}

async function runMarkerMode(
  proc: ProcSubset,
  marker: RegExp,
  start: number,
  timeoutMs: number,
): Promise<MarkerHit> {
  let elapsed = 0;
  let found: RegExpExecArray | undefined;
  const watch = watchForMarker(proc, marker, {
    onFirstMatch: (match) => {
      elapsed = performance.now() - start;
      found = match;
    },
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const racers: Promise<unknown>[] = [
    watch.matched,
    new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        if (!watch.isMatched()) reject(new Error(`spawn-and-time timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
    proc.exited.then(async (code) => {
      // Any exit before the marker, 0 included: a single-instance app hands over to a running
      // copy and exits 0, which used to surface only as a misleading timeout. The exit can be
      // seen before the last output is read, so read what is left first; a grandchild holding the
      // pipe open (a gateway the app started) is not waited for past a short grace.
      await Promise.race([watch.closed, sleepMs(EXIT_DRAIN_GRACE_MS)]);
      if (!watch.isMatched()) {
        throw new Error(`child exited with code ${code} before marker matched`);
      }
    }),
  ];

  try {
    await Promise.race(racers);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    try {
      await proc.exited;
    } catch {
      /* ignore */
    }
  }

  if (!watch.isMatched() || found === undefined) {
    throw new Error(`marker not found before timeout (${timeoutMs}ms)`);
  }
  return { elapsedMs: elapsed, match: found };
}

export async function spawnAndTimeToMarker(opts: SpawnAndTimeOptions): Promise<number> {
  validateMarkerOpts(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = performance.now();
  const proc = spawnChild(opts);
  if (opts.mode === "exit") {
    return runExitMode(proc, start, timeoutMs);
  }
  return (await runMarkerMode(proc, opts.marker as RegExp, start, timeoutMs)).elapsedMs;
}

/**
 * Like `spawnAndTimeToMarker` in marker mode, returning the match too, so a marker can carry a
 * value the child measured itself. End the marker at its line break when it captures a number, or
 * a chunk boundary inside the number cuts it short.
 */
export async function spawnAndCaptureMarker(
  opts: Omit<SpawnAndTimeOptions, "mode">,
): Promise<MarkerHit> {
  const full: SpawnAndTimeOptions = { ...opts, mode: "marker" };
  validateMarkerOpts(full);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = performance.now();
  return runMarkerMode(spawnChild(full), opts.marker as RegExp, start, timeoutMs);
}
