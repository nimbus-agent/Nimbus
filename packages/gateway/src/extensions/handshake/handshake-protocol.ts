/**
 * The pure decision half of the contract-version handshake (nimbus-sdk
 * docs/spec/negotiation/v1/contract-version.md §3, §5, §6, §7). No I/O: the process around it
 * (`handshake-process.ts`, through `handshake-phase.ts`) feeds bytes in and acts on the verdict.
 *
 * Why this scans raw bytes and never uses the SDK's `NdjsonLineReader`: that reader owns a private
 * buffer, so bytes after the hello could not be recovered intact (`flushFrames` would corrupt
 * them), and it caps EVERY frame at 1 MiB, which would wrongly bound the post-hello stream the
 * relay must pass through untouched. Bytes after the hello's LF — a partial frame, half a UTF-8
 * character, a lone CR — are returned verbatim in `rest`.
 */
import { declaredVersionsMatch, negotiateContractVersion } from "@nimbus-dev/sdk";
import { encodeHello, type HelloRefusalReason, parseHello } from "@nimbus-dev/sdk/ipc";

/**
 * Wall-clock budget for the connector to emit its hello, timed from the spawn of the sandbox wrapper
 * (so it covers wrapper setup, AppContainer profile creation and a cold Bun import; spec §8 leaves
 * the value to the supervisor). It must fire before the MCP client gives up on the connect, so the
 * owner sees this reason rather than a bare timeout: `@mastra/mcp` 2.10.0's stdio connect waits for
 * the MCP request timeout, 60 s (`connectStdio` passes `serverConfig.timeout ?? this.timeout`; the
 * 3 s `DEFAULT_SERVER_CONNECT_TIMEOUT_MSEC` is the HTTP path's).
 */
export const HANDSHAKE_TIMEOUT_MS = 30_000;
/**
 * The child's pre-hello bytes may not exceed this many: the hello line (excluding its CR+LF,
 * framing.md §6, and a stream-start BOM) together with the empty lines skipped before it.
 */
export const HELLO_LINE_MAX_BYTES = 1_048_576;
/** Upper bound on stdin bytes held back while the handshake is pending. */
export const HELD_STDIN_MAX_BYTES = 1_048_576;

export type HandshakeRefusal = HelloRefusalReason | "no-common-version" | "declaration-mismatch";

export type HelloScan =
  | { kind: "need-more" }
  | { kind: "too-long" }
  | { kind: "line"; line: string; rest: Uint8Array };

const LF = 0x0a;
const CR = 0x0d;
const BOM = [0xef, 0xbb, 0xbf] as const;

/**
 * The child's pre-hello bytes, scanned incrementally: each chunk is looked at once, and nothing is
 * re-scanned or re-joined until the hello's LF arrives (the earlier one-shot scan re-joined every
 * chunk on every chunk, quadratic in the pre-hello stream).
 *
 * The cap bounds the WHOLE pre-hello stream, not only the hello line: the empty lines a reader
 * skips (LF, CR+LF) count toward {@link HELLO_LINE_MAX_BYTES} together with the line itself, so
 * a child that sends nothing but newlines is refused `too-long` once it passes the cap instead of
 * being read forever. Two framing pieces stay outside the count, as framing.md §5 and §6 put them
 * outside a frame: the stream-start BOM (at most 3 bytes) and the hello line's own CR+LF. What is
 * retained is bounded the same way: skipped empty lines are counted, never kept, and at most the
 * incomplete hello line (cap + a pending CR) is held between chunks.
 */
export class HelloScanner {
  /** BOM bytes matched so far at the stream start; `undefined` once the BOM question is settled. */
  #bomMatched: number | undefined = 0;
  /** A CR seen where an empty line may start, waiting on the next byte to say whether it is one. */
  #pendingCr = false;
  #inLine = false;
  #blankBytes = 0;
  readonly #line: Uint8Array[] = [];
  #lineBytes = 0;
  #copied = 0;
  #done = false;

  /** Bytes held between chunks (the incomplete hello line). */
  get retainedBytes(): number {
    return this.#lineBytes;
  }

  /** Bytes copied out of the pushed chunks so far: each line byte once, plus the final join. */
  get copiedBytes(): number {
    return this.#copied;
  }

  /** Feed the next chunk. The scanner copies whatever it keeps, so the caller may reuse `chunk`. */
  push(chunk: Uint8Array): HelloScan {
    if (this.#done) throw new Error("HelloScanner: push after a final result");
    let data = this.#takeBom(chunk);
    if (data === undefined) return NEED_MORE;
    let at = 0;
    if (!this.#inLine) {
      at = this.#skipEmptyLines(data);
      if (!this.#inLine) return this.#overCap(0) ? this.#finish({ kind: "too-long" }) : NEED_MORE;
      if (this.#pendingCr) {
        // The CR that began this "line" was not followed by LF: it is the line's first byte.
        this.#pendingCr = false;
        data = prepend([CR], data.subarray(at));
        at = 0;
      }
    }
    const lf = data.indexOf(LF, at);
    const segment = data.subarray(at, lf === -1 ? data.length : lf);
    if (lf === -1) {
      this.#keep(segment);
      // A CR pending at the end may be the line's terminator, so it does not count yet either.
      const measured = this.#lineBytes - this.#lastCr();
      return this.#overCap(measured) ? this.#finish({ kind: "too-long" }) : NEED_MORE;
    }
    this.#keep(segment);
    const whole = this.#joinLine();
    // framing.md §6 measures a frame after its CR+LF are removed, so one trailing CR does not count.
    const lineEnd = whole.length - trailingCr(whole);
    if (this.#overCap(lineEnd)) return this.#finish({ kind: "too-long" });
    return this.#finish({
      kind: "line",
      // Deliberately non-fatal: invalid UTF-8 becomes U+FFFD (framing.md §4) and parseHello decides.
      line: new TextDecoder("utf-8", { ignoreBOM: true }).decode(whole.subarray(0, lineEnd)),
      rest: data.slice(lf + 1),
    });
  }

  /**
   * framing.md §5: a reader ignores a UTF-8 BOM at the very start of the stream, and only there.
   * Returns the chunk's bytes past any BOM, `undefined` while a BOM prefix is still undecided, and
   * puts back the matched bytes of a prefix that turned out not to be a BOM.
   */
  #takeBom(chunk: Uint8Array): Uint8Array | undefined {
    const matched0 = this.#bomMatched;
    if (matched0 === undefined) return chunk;
    let matched = matched0;
    let i = 0;
    while (matched < BOM.length && i < chunk.length && chunk[i] === BOM[matched]) {
      matched += 1;
      i += 1;
    }
    if (matched === BOM.length) {
      this.#bomMatched = undefined;
      return chunk.subarray(i);
    }
    if (i === chunk.length) {
      this.#bomMatched = matched;
      return undefined;
    }
    this.#bomMatched = undefined;
    if (matched === 0) return chunk;
    // A partial BOM is only held across chunks (`i < matched` then); this chunk broke it, so its
    // bytes are data, in order: the held prefix, then this chunk from where the match stopped.
    return prepend(BOM.slice(0, matched - i), chunk);
  }

  /** Count and drop empty lines from `data`; returns where the next line starts. */
  #skipEmptyLines(data: Uint8Array): number {
    let i = 0;
    while (i < data.length) {
      const b = data[i];
      if (this.#pendingCr) {
        if (b !== LF) break;
        this.#pendingCr = false;
        this.#blankBytes += 2;
        i += 1;
      } else if (b === LF) {
        this.#blankBytes += 1;
        i += 1;
      } else if (b === CR) {
        this.#pendingCr = true;
        i += 1;
      } else {
        break;
      }
    }
    this.#inLine = i < data.length;
    return i;
  }

  #keep(segment: Uint8Array): void {
    if (segment.length === 0) return;
    this.#line.push(segment.slice());
    this.#lineBytes += segment.length;
    this.#copied += segment.length;
  }

  #joinLine(): Uint8Array {
    const out = new Uint8Array(this.#lineBytes);
    let at = 0;
    for (const c of this.#line) {
      out.set(c, at);
      at += c.length;
    }
    this.#copied += out.length;
    return out;
  }

  #lastCr(): number {
    const last = this.#line.at(-1);
    return last === undefined ? 0 : trailingCr(last);
  }

  #overCap(lineBytes: number): boolean {
    return this.#blankBytes + lineBytes > HELLO_LINE_MAX_BYTES;
  }

  #finish(scan: HelloScan): HelloScan {
    this.#done = true;
    this.#line.length = 0;
    this.#lineBytes = 0;
    return scan;
  }
}

const NEED_MORE: HelloScan = { kind: "need-more" };

/** `head` then `tail`, without spreading `tail` (a chunk can be megabytes, past the argument limit). */
function prepend(head: readonly number[], tail: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + tail.length);
  out.set(head, 0);
  out.set(tail, head.length);
  return out;
}

function trailingCr(b: Uint8Array): number {
  return b[b.length - 1] === CR ? 1 : 0;
}

/** Scan one complete buffer: {@link HelloScanner} fed a single chunk. */
export function scanHelloLine(buffered: Uint8Array): HelloScan {
  return new HelloScanner().push(buffered);
}

/** Decision order: parseHello, declaredVersionsMatch, negotiateContractVersion. */
export function decideHello(
  line: string,
  declared: readonly string[],
  local: readonly string[],
): { ok: true; version: string } | { ok: false; reason: HandshakeRefusal } {
  const hello = parseHello(line);
  if (!hello.ok) return { ok: false, reason: hello.reason };
  if (!declaredVersionsMatch(declared, hello.contractVersions)) {
    return { ok: false, reason: "declaration-mismatch" };
  }
  const negotiated = negotiateContractVersion(local, hello.contractVersions);
  if (!negotiated.ok) return { ok: false, reason: negotiated.reason };
  return { ok: true, version: negotiated.version };
}

/** The gateway's own hello, LF-terminated. */
export function gatewayHelloBytes(local: readonly string[]): Uint8Array {
  return new TextEncoder().encode(`${encodeHello(local)}\n`);
}
