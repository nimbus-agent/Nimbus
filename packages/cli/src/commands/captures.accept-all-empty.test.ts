import { describe, expect, test } from "bun:test";

import { parseCapturesArgs, runCapturesWith } from "./captures.ts";

const TTY = { stdin: true, stdout: true };

/** Every list the gateway answers is empty. */
const nothingProposed = { call: async <T>() => ({ captures: [] }) as T };

function sink() {
  const o: string[] = [];
  const e: string[] = [];
  return { sink: { out: (s: string) => o.push(s), err: (s: string) => e.push(s) }, o, e };
}

async function acceptAll(flags: string[]) {
  const a = parseCapturesArgs(["accept", "--all", ...flags]);
  if (a === undefined) throw new Error("did not parse");
  const s = sink();
  const code = await runCapturesWith(nothingProposed, a, s.sink, TTY);
  return { code, out: s.o.join(""), err: s.e.join("") };
}

describe("accept --all with nothing proposed", () => {
  test("says so, asks nothing and exits 0", async () => {
    expect(await acceptAll([])).toEqual({
      code: 0,
      out: "No proposed decisions, terms or links to accept.\n",
      err: "",
    });
  });

  test("answers --json with an empty result document", async () => {
    expect(await acceptAll(["--json"])).toEqual({
      code: 0,
      out: '{"accepted":0,"total":0,"more":false,"results":[]}\n',
      err: "",
    });
  });
});
