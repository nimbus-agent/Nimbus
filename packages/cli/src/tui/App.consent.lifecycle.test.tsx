import { describe, expect, test } from "bun:test";
import { APPROVE_AFTER_SHOWN_MS } from "./constants.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";
import { FakeClock } from "./testing/fake-clock.ts";

const { renderApp } = setupAppLifecycleTests();

const MERGE = {
  requestId: "r-1",
  prompt: "Action requires your approval\n\nType: github.pr.merge\n\nPR: acme/api#7",
  actionType: "github.pr.merge",
};
const POST = { requestId: "r-2", prompt: "Post to #x?", actionType: "slack.message.post" };

function answers(stub: StubIpcClient): unknown[] {
  return stub.calls.filter((c) => c.method === "consent.respond").map((c) => c.params);
}

async function start(errors: Record<string, Error> = {}) {
  const stub = new StubIpcClient({ results: BASE_RESULTS, errors });
  const clock = new FakeClock();
  const app = renderApp(stub, WIDE, clock);
  await flush();
  /** The box has been read: an approving key counts now. */
  const read = async (): Promise<void> => {
    await flush();
    clock.advance(APPROVE_AFTER_SHOWN_MS);
  };
  return { stub, app, clock, read };
}

describe("a gateway consent.request", () => {
  test("prints the whole prompt and puts a two-choice box under it, Reject selected", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", MERGE);
    await flush();
    const frame = app.frame();
    expect(frame).toContain("● Approval needed: github.pr.merge");
    expect(frame).toContain("Type: github.pr.merge");
    expect(frame).toContain("PR: acme/api#7");
    expect(frame).toContain("1 of 1");
    expect(frame).toContain("❯ Reject  (r)");
    expect(frame.indexOf("PR: acme/api#7")).toBeLessThan(frame.indexOf("Approve (a)"));
    app.type("d");
    app.type("q");
    await flush();
    expect(answers(stub)).toEqual([]);
    expect(app.exits()).toBe(0);
  });

  test("'a' approves and 'r' rejects, each request answered on its own", async () => {
    const { stub, app, read } = await start();
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await read();
    expect(app.frame()).toContain("1 of 2");
    app.type("a");
    await flush();
    expect(app.frame()).toContain("Post to #x?");
    app.type("r");
    await flush();
    expect(answers(stub)).toEqual([
      { requestId: "r-1", approved: true, answerSource: "human" },
      { requestId: "r-2", approved: false, answerSource: "human" },
    ]);
    const frame = app.frame();
    expect(frame.indexOf("✓ approved github.pr.merge")).toBeGreaterThan(-1);
    expect(frame.indexOf("✓ approved github.pr.merge")).toBeLessThan(frame.indexOf("Post to #x?"));
    expect(frame).toContain("✗ rejected slack.message.post");
    expect(frame).not.toContain("Approve (a)");
  });

  test("two approving keys in one chunk approve neither request", async () => {
    const { stub, app, read } = await start();
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await read();
    app.type("aa");
    await flush();
    expect(answers(stub)).toEqual([]);
    expect(app.frame()).toContain("Read the action first");
  });

  test("Ctrl+C rejects everything, even when the replies fail, and prints one prompt", async () => {
    const { stub, app } = await start({ "consent.respond": new Error("gateway went away") });
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await flush();
    app.type("\x03");
    await flush();
    expect(answers(stub)).toEqual([
      { requestId: "r-1", approved: false, answerSource: "human" },
      { requestId: "r-2", approved: false, answerSource: "human" },
    ]);
    const frame = app.frame();
    expect(frame).toContain("✗ rejected slack.message.post");
    expect(frame).not.toContain("Post to #x?");
    expect(app.exits()).toBe(0);
  });

  test("an approval the gateway did not confirm is followed by an error", async () => {
    const { stub, app, read } = await start({ "consent.respond": new Error("gateway went away") });
    stub.emit("consent.request", MERGE);
    await read();
    app.type("a");
    await flush();
    expect(app.frame()).toContain("did not confirm your answer for github.pr.merge");
    const frame = app.frame();
    expect(frame.indexOf("✓ approved")).toBeLessThan(frame.indexOf("did not confirm"));
    expect(app.logs.filter((l) => l.fields["event"] === "tui.consent.error")).toHaveLength(1);
  });

  test("one that needs a typed phrase is declined at once, with the reason", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", { ...MERGE, confirmText: "merge acme/api" });
    await flush();
    expect(answers(stub)).toEqual([{ requestId: "r-1", approved: false, answerSource: "auto" }]);
    expect(app.frame()).toContain("needs a typed confirmation");
    expect(app.frame()).not.toContain("Approve (a)");
  });

  test("the prompt's terminal control text is dropped", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", { requestId: "r-1", prompt: "one\u202Etwo\rthree\n\tfour" });
    await flush();
    expect(app.frame()).toContain("onetwothree");
    expect(app.frame()).toContain("  four");
  });

  test("a payload with no request id is ignored; one with only an id can still be answered", async () => {
    const { stub, app } = await start();
    for (const bad of [null, "x", {}, { requestId: 1, prompt: "p" }]) {
      stub.emit("consent.request", bad);
    }
    await flush();
    expect(app.frame()).not.toContain("Approve (a)");
    stub.emit("consent.request", { requestId: "r-1" });
    await flush();
    expect(app.frame()).toContain("Approve action?");
  });

  test("a run that ends with its prompt open closes the banner and keeps the reply", async () => {
    const { stub, app } = await start();
    app.type("merge it\r");
    await flush();
    stub.emit("engine.streamToken", { streamId: "s-test", text: "not merged" });
    stub.emit("consent.request", MERGE);
    await flush();
    expect(app.frame()).toContain("Approve (a)");
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    const frame = app.frame();
    expect(frame).not.toContain("Approve (a)");
    expect(frame.split("\n").filter((l) => l.includes("not merged"))).toHaveLength(1);
    expect(frame).toContain("│ >");
  });
});
