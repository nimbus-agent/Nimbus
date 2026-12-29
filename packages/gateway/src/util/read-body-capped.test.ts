import { describe, expect, test } from "bun:test";
import { readBodyCapped } from "./read-body-capped.ts";

const text = (bytes: Uint8Array | null): string | null =>
  bytes === null ? null : new TextDecoder().decode(bytes);

/** A body that yields `chunks` and, unless `endless`, ends. Says whether it was cancelled. */
function streamed(
  chunks: readonly string[],
  opts: { endless?: boolean; headers?: Record<string, string> } = {},
): { res: Response; cancelled: () => boolean; pulls: () => number } {
  let cancelled = false;
  let pulls = 0;
  const left = [...chunks];
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        pulls += 1;
        const next = left.shift();
        if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
        else if (opts.endless === true) await new Promise<void>(() => {});
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const res = new Response(body, opts.headers === undefined ? {} : { headers: opts.headers });
  return { res, cancelled: () => cancelled, pulls: () => pulls };
}

describe("readBodyCapped", () => {
  test("joins the chunks of a body that stays within the limit", async () => {
    const { res, cancelled } = streamed(["ab", "cd", "e"]);
    expect(text(await readBodyCapped(res, 5))).toBe("abcde");
    expect(cancelled()).toBe(false);
  });

  test("an empty and a missing body are no bytes", async () => {
    expect(await readBodyCapped(new Response(""), 5)).toEqual(new Uint8Array(0));
    expect(await readBodyCapped(new Response(null, { status: 204 }), 5)).toEqual(new Uint8Array(0));
  });

  test("stops reading at the first chunk that passes the limit", async () => {
    const { res, cancelled, pulls } = streamed(["abc", "def", "ghi", "jkl"]);
    expect(await readBodyCapped(res, 5)).toBeNull();
    expect(cancelled()).toBe(true);
    expect(pulls()).toBe(2);
  });

  test("refuses a body whose announced length is over the limit, without reading it", async () => {
    const { res, cancelled, pulls } = streamed(["abc"], { headers: { "content-length": "6" } });
    expect(await readBodyCapped(res, 5)).toBeNull();
    expect(cancelled()).toBe(true);
    expect(pulls()).toBe(0);
  });

  test("does not trust an announced length that is too small or no number", async () => {
    const small = streamed(["abc", "def"], { headers: { "content-length": "1" } });
    expect(await readBodyCapped(small.res, 5)).toBeNull();
    const odd = streamed(["abc"], { headers: { "content-length": "many" } });
    expect(text(await readBodyCapped(odd.res, 5))).toBe("abc");
  });

  test("a body that stops coming ends with the signal's reason, and is cancelled", async () => {
    const abort = new AbortController();
    const late = new Error("too late");
    const { res, cancelled } = streamed(["ab"], { endless: true });
    const reading = readBodyCapped(res, 5, abort.signal);
    await Bun.sleep(1);
    abort.abort(late);
    await expect(reading).rejects.toBe(late);
    expect(cancelled()).toBe(true);
  });

  test("an error of the stream reaches the caller", async () => {
    const broken = new Error("connection reset");
    const res = new Response(
      new ReadableStream({
        pull() {
          throw broken;
        },
      }),
    );
    await expect(readBodyCapped(res, 5)).rejects.toThrow("connection reset");
  });
});
