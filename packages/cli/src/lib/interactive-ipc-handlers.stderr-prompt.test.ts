import { afterEach, beforeEach, expect, test } from "bun:test";

import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { registerConsentFor } from "./interactive-ipc-handlers.ts";

const { stdoutChunks, install, restore } = createStreamCapture();
const script = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
beforeEach(() => {
  delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
  stdoutChunks.length = 0;
  install();
});
afterEach(() => {
  restore();
  if (script !== undefined) process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = script;
});

/** Answers one plain and one typed request, and returns the stream each prompt was drawn on. */
async function streamsFor(transcript?: "stderr"): Promise<unknown[]> {
  let deliver: ((params: unknown) => Promise<void>) | undefined;
  const client = {
    onNotification: (_method: string, handler: (params: unknown) => Promise<void>) => {
      deliver = handler;
    },
    call: async () => undefined,
  } as unknown as IPCClient;
  const streams: unknown[] = [];
  registerConsentFor(
    client,
    transcript === undefined ? { kind: "prompt" } : { kind: "prompt", transcript },
    {
      confirm: async (o) => {
        streams.push(o.output);
        return true;
      },
      text: async (o) => {
        streams.push(o.output);
        return "x";
      },
    },
  );
  await deliver?.({ requestId: "1", prompt: "Send it?" });
  await deliver?.({ requestId: "2", prompt: "Delete it?", confirmText: "x" });
  return streams;
}

test("a command whose stdout is a machine-read reply prompts on stderr", async () => {
  expect(await streamsFor("stderr")).toEqual([process.stderr, process.stderr]);
  expect(stdoutChunks.join("")).toBe("");
});

test("every other command keeps its prompts on stdout", async () => {
  expect(await streamsFor()).toEqual([undefined, undefined]);
  expect(stdoutChunks.join("")).toContain("Delete it?");
});
