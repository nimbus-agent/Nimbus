import { expect, test } from "bun:test";
import { dropBody } from "./drop-body.ts";

test("the body is cancelled, and a missing or failing one is no error", async () => {
  let cancelled = 0;
  const body = (fail: boolean): ReadableStream =>
    new ReadableStream({
      cancel() {
        cancelled += 1;
        if (fail) throw new Error("gone");
      },
    });
  await dropBody(new Response(body(false)));
  await dropBody(new Response(body(true)));
  await dropBody(new Response(null));
  expect(cancelled).toBe(2);
});
