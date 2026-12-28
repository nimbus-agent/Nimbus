export function sinkSpy(): {
  out: string[];
  err: string[];
  sink: { out: (s: string) => void; err: (s: string) => void };
} {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s) => out.push(s), err: (s) => err.push(s) } };
}
