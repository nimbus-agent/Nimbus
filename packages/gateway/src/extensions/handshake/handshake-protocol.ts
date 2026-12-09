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
/** The hello line (excluding its CR+LF, framing.md §6; a leading BOM is not counted either) may not exceed this many bytes. */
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

/** Find the first non-empty line in `buffered` (empty = `\n` or `\r\n`), by scanning raw bytes. */
export function scanHelloLine(buffered: Uint8Array): HelloScan {
  let start = 0;
  // framing.md §5: a reader ignores a UTF-8 BOM at the very start of the stream (and only there).
  if (
    buffered.length < BOM.length &&
    BOM.slice(0, buffered.length).every((b, i) => buffered[i] === b)
  ) {
    if (buffered.length > 0) return { kind: "need-more" };
  } else if (BOM.every((b, i) => buffered[i] === b)) {
    start = BOM.length;
  }
  for (;;) {
    if (buffered[start] === LF) {
      start += 1;
    } else if (buffered[start] === CR && buffered[start + 1] === LF) {
      start += 2;
    } else {
      break;
    }
  }
  const lf = buffered.indexOf(LF, start);
  const end = lf === -1 ? buffered.length : lf;
  // framing.md §6 measures a frame after its CR+LF are removed, so one trailing CR (or a pending
  // CR on an unterminated buffer) does not count toward the cap.
  const lineEnd = buffered[end - 1] === CR ? end - 1 : end;
  if (lineEnd - start > HELLO_LINE_MAX_BYTES) return { kind: "too-long" };
  if (lf === -1) return { kind: "need-more" };
  return {
    kind: "line",
    // Deliberately non-fatal: invalid UTF-8 becomes U+FFFD (framing.md §4) and parseHello decides.
    line: new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffered.subarray(start, lineEnd)),
    rest: buffered.slice(lf + 1),
  };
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
