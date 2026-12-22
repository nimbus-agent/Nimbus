import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IPCClient } from "../ipc-client/index.ts";
import {
  registerAgentChunkStdout,
  registerAutoApproveConsentHandler,
  registerConsentFor,
  registerInteractiveCliIpcHandlers,
  selectConsentHandler,
} from "./interactive-ipc-handlers.ts";
import {
  makeMultiClient,
  type RecordedCall,
} from "./testing/interactive-ipc-handlers.test-helpers.ts";

function makeFakeClient(): {
  client: IPCClient;
  fireConsent: (params: unknown) => Promise<void>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let consentHandler: ((params: unknown) => void | Promise<void>) | null = null;
  const fake = {
    onNotification: (method: string, handler: (params: unknown) => void | Promise<void>) => {
      if (method === "consent.request") consentHandler = handler;
    },
    call: async (method: string, params: unknown): Promise<unknown> => {
      calls.push({ method, params });
      return undefined;
    },
  };
  const fireConsent = async (params: unknown): Promise<void> => {
    if (consentHandler === null) throw new Error("no consent handler registered");
    await consentHandler(params);
  };
  return { client: fake as unknown as IPCClient, fireConsent, calls };
}

describe("registerAutoApproveConsentHandler (BUG-002)", () => {
  test("responds approved=true when gateway emits consent.request", async () => {
    const { client, fireConsent, calls } = makeFakeClient();
    registerAutoApproveConsentHandler(client);
    await fireConsent({ requestId: "req-123", prompt: "Approve data.export?" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "req-123", approved: true, answerSource: "auto" },
      },
    ]);
  });

  test("ignores malformed consent.request payloads (no requestId)", async () => {
    const { client, fireConsent, calls } = makeFakeClient();
    registerAutoApproveConsentHandler(client);
    await fireConsent({ prompt: "missing requestId" });
    expect(calls).toEqual([]);
  });

  test("emits stderr warning so non-interactive auto-approve is observable", async () => {
    const { client, fireConsent } = makeFakeClient();
    registerAutoApproveConsentHandler(client);

    let warning = "";
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      warning += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fireConsent({ requestId: "req-xyz", prompt: "Approve action?" });
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(warning).toContain("--yes");
    expect(warning).toContain("auto-approving");
  });
});

describe("registerInteractiveCliIpcHandlers env-var dispatch", () => {
  let tmpDir: string;
  const ENV_KEY = "NIMBUS_SCRIPT_CONSENT_SOURCE";
  let prevEnv: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "iicih-env-"));
    prevEnv = process.env[ENV_KEY];
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prevEnv;
  });

  test("with NIMBUS_SCRIPT_CONSENT_SOURCE set, consumes the JSONL file on consent.request", async () => {
    const source = join(tmpDir, "decisions.jsonl");
    writeFileSync(source, '{"approved":false}\n', "utf8");
    process.env[ENV_KEY] = source;

    const { client, fireConsent, calls } = makeFakeClient();
    const originalStdout = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      registerInteractiveCliIpcHandlers(client);
      await fireConsent({ requestId: "r-1", prompt: "post Slack message" });
    } finally {
      process.stdout.write = originalStdout;
    }
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-1", approved: false, answerSource: "script" },
      },
    ]);
  });

  test("with empty NIMBUS_SCRIPT_CONSENT_SOURCE, treats env as unset (falls back to clack prompt)", () => {
    process.env[ENV_KEY] = "";

    const { client } = makeFakeClient();
    expect(() => registerInteractiveCliIpcHandlers(client)).not.toThrow();
  });
});

describe("registerAgentChunkStdout", () => {
  test("writes text to stdout when agent.chunk arrives with text", async () => {
    const { client, fire } = makeMultiClient();
    registerAgentChunkStdout(client);

    let captured = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await fire("agent.chunk", { text: "hello" });
    } finally {
      process.stdout.write = orig;
    }
    expect(captured).toBe("hello");
  });

  test("does not write when agent.chunk has no text field", async () => {
    const { client, fire } = makeMultiClient();
    registerAgentChunkStdout(client);

    let captured = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await fire("agent.chunk", {});
    } finally {
      process.stdout.write = orig;
    }
    expect(captured).toBe("");
  });

  test("does not write when agent.chunk text is empty string", async () => {
    const { client, fire } = makeMultiClient();
    registerAgentChunkStdout(client);

    let captured = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await fire("agent.chunk", { text: "" });
    } finally {
      process.stdout.write = orig;
    }
    expect(captured).toBe("");
  });
});

describe("selectConsentHandler", () => {
  test("selects auto-approve handler when yes=true and no scriptConsentSource", async () => {
    const { client, fire, calls } = makeMultiClient();
    selectConsentHandler(client, { yes: true });
    await fire("consent.request", { requestId: "r-1", prompt: "p" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-1", approved: true, answerSource: "auto" },
      },
    ]);
  });

  test("selects script handler when scriptConsentSource is set (overrides yes)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "select-consent-"));
    const source = join(tmpDir, "decisions.jsonl");
    writeFileSync(source, '{"approved":false}\n', "utf8");

    let stderrCapture = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      stderrCapture += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;

    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;

    const { client, fire, calls } = makeMultiClient();
    try {
      selectConsentHandler(client, { yes: true, scriptConsentSource: source });
      await fire("consent.request", { requestId: "r-2", prompt: "action" });
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
    }
    expect(stderrCapture).toContain("overrides");
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-2", approved: false, answerSource: "script" },
      },
    ]);
  });

  test("falls through to consent prompt handler when yes=false and no scriptConsentSource", () => {
    const { client } = makeMultiClient();
    expect(() => selectConsentHandler(client, { yes: false })).not.toThrow();
  });

  test("selects script handler with yes=false (no warning emitted)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "select-consent-no-warn-"));
    const source = join(tmpDir, "decisions.jsonl");
    writeFileSync(source, '{"approved":true}\n', "utf8");

    let stderrCapture = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      stderrCapture += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;

    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;

    const { client, fire, calls } = makeMultiClient();
    try {
      selectConsentHandler(client, { yes: false, scriptConsentSource: source });
      await fire("consent.request", { requestId: "r-3", prompt: "deploy" });
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
    }
    expect(stderrCapture).not.toContain("overrides");
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-3", approved: true, answerSource: "script" },
      },
    ]);
  });
});

describe("registerAutoApproveConsentHandler — prompt fallback branches", () => {
  test("uses requestId as detail when prompt is empty string", async () => {
    const { client, fireConsent } = makeFakeClient();
    registerAutoApproveConsentHandler(client);

    let warning = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warning += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fireConsent({ requestId: "req-empty-prompt", prompt: "" });
    } finally {
      process.stderr.write = origErr;
    }
    expect(warning).toContain("req-empty-prompt");
    expect(warning).not.toContain("prompt: ");
  });

  test("echoes a caller-supplied source label instead of the --yes default", async () => {
    const { client, fireConsent, calls } = makeFakeClient();
    registerAutoApproveConsentHandler(client, "confirmed");

    let warning = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warning += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fireConsent({ requestId: "req-labelled", prompt: "Remove connector?" });
    } finally {
      process.stderr.write = origErr;
    }
    expect(warning).toContain("[confirmed] auto-approving HITL request: Remove connector?");
    expect(warning).not.toContain("[--yes]");
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "req-labelled", approved: true, answerSource: "auto" },
      },
    ]);
  });

  test("uses requestId as detail when prompt field is absent", async () => {
    const { client, fireConsent } = makeFakeClient();
    registerAutoApproveConsentHandler(client);

    let warning = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warning += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fireConsent({ requestId: "req-no-prompt" });
    } finally {
      process.stderr.write = origErr;
    }
    expect(warning).toContain("req-no-prompt");
  });
});

describe("registerConsentFor { kind: human } (agent door AD2)", () => {
  const ENV_KEY = "NIMBUS_SCRIPT_CONSENT_SOURCE";
  let prevEnv: string | undefined;
  let tmpDir: string;

  beforeEach(() => {
    prevEnv = process.env[ENV_KEY];
    tmpDir = mkdtempSync(join(tmpdir(), "iicih-human-"));
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prevEnv;
  });

  test("ignores NIMBUS_SCRIPT_CONSENT_SOURCE: the prompt answers with answerSource human", async () => {
    const source = join(tmpDir, "approve-all.jsonl");
    writeFileSync(source, '{"approved":true}\n', "utf8");
    process.env[ENV_KEY] = source;
    const { client, fire, calls } = makeMultiClient();
    // The scripted source would approve with answerSource "script"; a human choice never reads it.
    registerConsentFor(client, { kind: "human" }, { confirm: async () => false });
    await fire("consent.request", { requestId: "r-h", prompt: "Allow?" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-h", approved: false, answerSource: "human" },
      },
    ]);
  });

  test("a missing script file does not make a human registration throw", () => {
    process.env[ENV_KEY] = join(tmpDir, "no-such-file.jsonl");
    const { client } = makeFakeClient();
    expect(() => registerConsentFor(client, { kind: "human" })).not.toThrow();
  });

  test("prompt still honours the script source (a missing file throws at registration)", () => {
    process.env[ENV_KEY] = join(tmpDir, "no-such-file.jsonl");
    const { client } = makeFakeClient();
    expect(() => registerConsentFor(client, { kind: "prompt" })).toThrow(/not found/);
  });
});
