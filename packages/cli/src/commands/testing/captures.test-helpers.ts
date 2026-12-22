export const ROW = {
  id: "cap_1",
  kind: "note",
  state: "live",
  title: "Why WAL",
  clientLabel: "claude-code",
  createdAt: 1_000,
  decidedAt: null,
  expiresAt: null,
};

// Mirrors captures-format.ts's UNSAFE_TEXT_RANGES minus C0/C1 (asserted separately). Built from
// numeric code points at runtime: the format hook can rewrite regex escapes into the invisibles.
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];
export const HIDDEN_RE = new RegExp(
  HIDDEN_RANGES.map(([lo, hi]) => `[${String.fromCodePoint(lo)}-${String.fromCodePoint(hi)}]`).join(
    "|",
  ),
  "u",
);
export const cp = (n: number): string => String.fromCodePoint(n);

export function fake(impl: (m: string, p: unknown) => unknown) {
  const calls: Array<[string, unknown]> = [];
  return {
    calls,
    client: {
      call: async <T>(m: string, p?: unknown): Promise<T> => {
        calls.push([m, p]);
        return impl(m, p) as T;
      },
    },
  };
}
