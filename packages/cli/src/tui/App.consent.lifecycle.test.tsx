import { describe, expect, test } from "bun:test";

import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
} from "./testing/App.lifecycle.test-helpers.tsx";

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
  const app = renderApp(stub);
  await flush();
  return { stub, app };
}

describe("a gateway consent.request", () => {
  test("shows the whole prompt and switches to single-key input", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", MERGE);
    await flush();
    const frame = app.frame();
    expect(frame).toContain("consent required");
    expect(frame).toContain("Type: github.pr.merge");
    expect(frame).toContain("PR: acme/api#7");
    expect(frame).toContain("(1 of 1 pending)");
    expect(frame).toContain("nimbus[hitl]>");
    app.type("d");
    await flush();
    expect(answers(stub)).toEqual([]);
  });

  test("'a' approves and 'r' rejects, each request answered on its own", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await flush();
    expect(app.frame()).toContain("(1 of 2 pending)");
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
    expect(frame).toContain("✓ approved github.pr.merge");
    expect(frame).toContain("✗ rejected slack.message.post");
    expect(frame).not.toContain("consent required");
  });

  test("two keys in one chunk answer only the request that was on screen", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await flush();
    app.type("aa");
    await flush();
    expect(answers(stub)).toEqual([{ requestId: "r-1", approved: true, answerSource: "human" }]);
    expect(app.frame()).toContain("Post to #x?");
  });

  test("'q' rejects everything and exits, even when the replies fail", async () => {
    const { stub, app } = await start({ "consent.respond": new Error("gateway went away") });
    stub.emit("consent.request", MERGE);
    stub.emit("consent.request", POST);
    await flush();
    app.type("q");
    await flush();
    expect(app.exits()).toBe(1);
    expect(answers(stub)).toEqual([
      { requestId: "r-1", approved: false, answerSource: "human" },
      { requestId: "r-2", approved: false, answerSource: "human" },
    ]);
  });

  test("an approval the gateway did not confirm is an error, never '✓ approved'", async () => {
    const { stub, app } = await start({ "consent.respond": new Error("gateway went away") });
    stub.emit("consent.request", MERGE);
    await flush();
    app.type("a");
    await flush();
    expect(app.frame()).toContain("did not confirm your answer for github.pr.merge");
    expect(app.frame()).not.toContain("✓ approved");
    expect(app.logs.filter((l) => l.fields["event"] === "tui.consent.error")).toHaveLength(1);
  });

  test("one that needs a typed phrase is declined at once, with the reason", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", { ...MERGE, confirmText: "merge acme/api" });
    await flush();
    expect(answers(stub)).toEqual([{ requestId: "r-1", approved: false, answerSource: "auto" }]);
    expect(app.frame()).toContain("needs a typed confirmation");
    expect(app.frame()).not.toContain("consent required");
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
    expect(app.frame()).not.toContain("consent required");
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
    expect(app.frame()).toContain("consent required");
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    const frame = app.frame();
    expect(frame).not.toContain("consent required");
    expect(frame.split("\n").filter((l) => l.includes("not merged"))).toHaveLength(1);
    expect(frame).toContain("nimbus>");
  });
});
