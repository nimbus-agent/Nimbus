/**
 * The pure decision half of the contract-version handshake (nimbus-sdk
 * docs/spec/negotiation/v1/contract-version.md §3, §5, §6, §7). No I/O: the process around it
 * (Task 4) feeds bytes in and acts on the verdict.
 *
 * Why this scans raw bytes and never uses the SDK's `NdjsonLineReader`: that reader owns a private
 * buffer, so bytes after the hello could not be recovered intact (`flushFrames` would corrupt
 * them), and it caps EVERY frame at 1 MiB, which would wrongly bound the post-hello stream the
 * relay must pass through untouched. Bytes after the hello's LF — a partial frame, half a UTF-8
 * character, a lone CR — are returned verbatim in `rest`.
 */
import { declaredVersionsMatch, negotiateContractVersion } from "@nimbus-dev/sdk";
import { encodeHello, type HelloRefusalReason, parseHello } from "@nimbus-dev/sdk/ipc";

/** Wall-clock budget for the connector to emit its hello. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;
/** The hello line (excluding its LF) may not exceed this many bytes. */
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

/** Find the first non-empty line in `buffered` (empty = `\n` or `\r\n`), by scanning raw bytes. */
export function scanHelloLine(buffered: Uint8Array): HelloScan {
  let start = 0;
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
  if (end - start > HELLO_LINE_MAX_BYTES) return { kind: "too-long" };
  if (lf === -1) return { kind: "need-more" };
  const lineEnd = buffered[lf - 1] === CR && lf - 1 >= start ? lf - 1 : lf;
  return {
    kind: "line",
    line: new TextDecoder().decode(buffered.subarray(start, lineEnd)),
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
