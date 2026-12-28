/**
 * Raw Snappy (the block format, no framing), which GitHub stores attestation bundles in. Written
 * here because the input is untrusted and small: every length and offset is checked before use, and
 * the input and the output must end exactly together.
 */

/** Why the input was refused; never a partial result. */
export class SnappyError extends Error {
  constructor(detail: string) {
    super(`snappy: ${detail}`);
    this.name = "SnappyError";
  }
}

/** The uncompressed length at the front: a little-endian base-128 number of at most 5 bytes. */
function readLength(input: Uint8Array): { readonly length: number; readonly next: number } {
  let length = 0;
  for (let i = 0; i < 5; i += 1) {
    const byte = input[i];
    if (byte === undefined) break;
    length += (byte & 0x7f) * 2 ** (7 * i);
    if (byte < 0x80) return { length, next: i + 1 };
  }
  throw new SnappyError("bad length");
}

/** `count` little-endian bytes at `at`. */
function readInt(input: Uint8Array, at: number, count: number): number {
  if (at + count > input.length) throw new SnappyError("input ends early");
  let value = 0;
  for (let i = count - 1; i >= 0; i -= 1) value = value * 256 + (input[at + i] ?? 0);
  return value;
}

interface Step {
  readonly length: number;
  /** Bytes back in the output for a copy; `undefined` for a literal. */
  readonly offset: number | undefined;
  /** Where the literal's bytes, or the next tag, start. */
  readonly next: number;
}

function readLiteral(input: Uint8Array, tag: number, at: number): Step {
  const short = tag >> 2;
  if (short < 60) return { length: short + 1, offset: undefined, next: at };
  const extra = short - 59;
  return { length: readInt(input, at, extra) + 1, offset: undefined, next: at + extra };
}

function readCopy(input: Uint8Array, tag: number, at: number): Step {
  switch (tag & 3) {
    case 1:
      return {
        length: ((tag >> 2) & 7) + 4,
        offset: (tag >> 5) * 256 + readInt(input, at, 1),
        next: at + 1,
      };
    case 2:
      return { length: (tag >> 2) + 1, offset: readInt(input, at, 2), next: at + 2 };
    default:
      return { length: (tag >> 2) + 1, offset: readInt(input, at, 4), next: at + 4 };
  }
}

/** Puts the step's bytes into `output` at `written`; returns where the next tag starts. */
function applyStep(input: Uint8Array, output: Uint8Array, written: number, step: Step): number {
  const { length, offset, next } = step;
  if (written + length > output.length) throw new SnappyError("output overruns its length");
  if (offset === undefined) {
    if (next + length > input.length) throw new SnappyError("input ends early");
    output.set(input.subarray(next, next + length), written);
    return next + length;
  }
  if (offset < 1 || offset > written) throw new SnappyError("bad offset");
  // Byte by byte: a copy may overlap what it is writing, and then repeats it.
  for (let i = 0; i < length; i += 1) {
    output[written + i] = output[written + i - offset] ?? 0;
  }
  return next;
}

/** Decodes `input`, whose declared size may be at most `maxOutput` bytes. */
export function decodeSnappy(input: Uint8Array, maxOutput: number): Uint8Array {
  const { length, next } = readLength(input);
  if (length > maxOutput) throw new SnappyError("too large");
  const output = new Uint8Array(length);
  let written = 0;
  let at = next;
  while (at < input.length) {
    const tag = input[at] ?? 0;
    const step = (tag & 3) === 0 ? readLiteral(input, tag, at + 1) : readCopy(input, tag, at + 1);
    at = applyStep(input, output, written, step);
    written += step.length;
  }
  if (written !== length) throw new SnappyError("output ends early");
  return output;
}
