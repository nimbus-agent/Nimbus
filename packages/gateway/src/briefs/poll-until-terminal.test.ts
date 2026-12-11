import { afterEach, describe, expect, test } from "bun:test";

import { pollBriefUntilTerminal } from "./poll-until-terminal.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) void s.stop(true);
});

/** A loopback server answering GET /v1/briefs/:id from `answer(call)`. */
function briefServer(answer: (call: number, auth: string | null) => Response) {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      calls += 1;
      expect(new URL(req.url).pathname).toBe("/v1/briefs/run-1");
      return answer(calls, req.headers.get("authorization"));
    },
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${String(server.port)}`, calls: () => calls };
}

describe("pollBriefUntilTerminal", () => {
  test("polls past a running status and returns the terminal body, sending the bearer token", async () => {
    let auth: string | null = null;
    const s = briefServer((call, a) => {
      auth = a;
      return Response.json(call < 3 ? { status: "running" } : { status: "done", report: { n: 1 } });
    });
    const body = await pollBriefUntilTerminal(s.base, "tok-1", "run-1", { sleepMs: 1 });
    expect(body).toEqual({ status: "done", report: { n: 1 } });
    expect(s.calls()).toBe(3);
    expect(auth as string | null).toBe("Bearer tok-1");
  });

  test("a failed run is terminal too", async () => {
    const s = briefServer(() => Response.json({ status: "failed", failureReason: "boom" }));
    expect(await pollBriefUntilTerminal(s.base, "t", "run-1")).toEqual({
      status: "failed",
      failureReason: "boom",
    });
  });

  test("a non-200 answer throws immediately, naming the status", async () => {
    const s = briefServer(() => new Response("nope", { status: 500 }));
    await expect(pollBriefUntilTerminal(s.base, "t", "run-1")).rejects.toThrow(
      "unexpected GET status 500",
    );
    expect(s.calls()).toBe(1);
  });

  test("an exhausted budget throws naming the poll count and the last status seen", async () => {
    const s = briefServer(() => Response.json({ status: "running" }));
    await expect(
      pollBriefUntilTerminal(s.base, "t", "run-1", { budgetMs: 80, sleepMs: 5 }),
    ).rejects.toThrow(/never reached a terminal state: \d+ polls .*budget 80 ms.*"running"/s);
  });

  test("a zero budget never polls and says so", async () => {
    await expect(
      pollBriefUntilTerminal("http://127.0.0.1:1", "t", "run-1", { budgetMs: 0 }),
    ).rejects.toThrow('last status "<never polled>"');
  });
});
