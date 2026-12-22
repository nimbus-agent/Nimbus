import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIRM_TEXT_DENIED_LINE,
  registerAutoApproveConsentHandler,
  registerConsentPromptHandler,
  registerScriptConsentHandler,
} from "./interactive-ipc-handlers.ts";
import { makeMultiClient } from "./testing/interactive-ipc-handlers.test-helpers.ts";

describe("type-to-confirm (Phase 9.7 D0a)", () => {
  const CONFIRM = "github/acme/api#42";
  const noConfirm = async (): Promise<boolean | symbol> => {
    throw new Error("the yes/no prompt must not be used for a confirm request");
  };

  function captureStdio(): { restore: () => void; out: () => string; err: () => string } {
    let out = "";
    let err = "";
    const o = process.stdout.write.bind(process.stdout);
    const e = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((c: unknown) => {
      out += String(c);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((c: unknown) => {
      err += String(c);
      return true;
    }) as typeof process.stderr.write;
    return {
      restore: () => {
        process.stdout.write = o;
        process.stderr.write = e;
      },
      out: () => out,
      err: () => err,
    };
  }

  test("the prompt handler asks for text, says it is compared exactly, and sends approved + typed", async () => {
    const { client, fire, calls } = makeMultiClient();
    const messages: string[] = [];
    const textFn = async (o: { message: string }): Promise<string | symbol> => {
      messages.push(o.message);
      return CONFIRM;
    };
    const cap = captureStdio();
    try {
      registerConsentPromptHandler(client, noConfirm, textFn);
      await fire("consent.request", {
        requestId: "w4",
        prompt: "Merge PR?\n\nTo approve, type exactly: github/acme/api#42",
        confirmText: CONFIRM,
      });
    } finally {
      cap.restore();
    }
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "w4", approved: true, typed: CONFIRM, answerSource: "human" },
      },
    ]);
    expect(cap.out()).toContain("Merge PR?");
    expect(messages[0]).toContain(CONFIRM);
    expect(messages[0]).toContain("compared exactly as typed");
  });

  test("the typed text is sent untrimmed (the gateway decides)", async () => {
    const { client, fire, calls } = makeMultiClient();
    const cap = captureStdio();
    try {
      registerConsentPromptHandler(client, noConfirm, async () => ` ${CONFIRM}`);
      await fire("consent.request", { requestId: "w4s", prompt: "p", confirmText: CONFIRM });
    } finally {
      cap.restore();
    }
    expect(calls[0]?.params).toEqual({
      requestId: "w4s",
      approved: true,
      typed: ` ${CONFIRM}`,
      answerSource: "human",
    });
  });

  test("a cancelled or empty answer sends approved false with empty typed", async () => {
    for (const answer of [Symbol("cancel"), ""]) {
      const { client, fire, calls } = makeMultiClient();
      const cap = captureStdio();
      try {
        registerConsentPromptHandler(client, noConfirm, async () => answer);
        await fire("consent.request", { requestId: "w4c", prompt: "p", confirmText: CONFIRM });
      } finally {
        cap.restore();
      }
      expect(calls).toEqual([
        {
          method: "consent.respond",
          params: { requestId: "w4c", approved: false, typed: "", answerSource: "human" },
        },
      ]);
    }
  });

  test("an empty confirmText is not a confirm request: the yes/no prompt is used", async () => {
    const { client, fire, calls } = makeMultiClient();
    registerConsentPromptHandler(
      client,
      async () => true,
      async () => "x",
    );
    await fire("consent.request", { requestId: "plain", prompt: "p", confirmText: "" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "plain", approved: true, answerSource: "human" },
      },
    ]);
  });

  test("--yes denies a confirm request with the fixed stderr line", async () => {
    const { client, fire, calls } = makeMultiClient();
    const cap = captureStdio();
    try {
      registerAutoApproveConsentHandler(client);
      await fire("consent.request", { requestId: "w4y", prompt: "p", confirmText: CONFIRM });
    } finally {
      cap.restore();
    }
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "w4y", approved: false, answerSource: "auto" },
      },
    ]);
    expect(cap.err()).toBe(CONFIRM_TEXT_DENIED_LINE);
    expect(cap.err()).not.toContain("auto-approving");
  });

  test("scripted consent denies a confirm request, consumes no decision, and sends no typed", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "script-consent-w4-"));
    const source = join(tmpDir, "d.jsonl");
    writeFileSync(source, '{"approved":true,"typed":"x"}\n', "utf8");
    const { client, fire, calls } = makeMultiClient();
    const cap = captureStdio();
    try {
      registerScriptConsentHandler(client, source);
      await fire("consent.request", { requestId: "w4j", prompt: "p", confirmText: CONFIRM });
      await fire("consent.request", { requestId: "after", prompt: "Plain" });
    } finally {
      cap.restore();
    }
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "w4j", approved: false, answerSource: "script" },
      },
      {
        method: "consent.respond",
        params: { requestId: "after", approved: true, answerSource: "script" },
      },
    ]);
    expect(cap.err()).toBe(CONFIRM_TEXT_DENIED_LINE);
  });
});

describe("a multi-file commit prompt on the typed-confirm path (D1c)", () => {
  const CONFIRM = "github/commit acme/api@feat/x";
  const FOOTER = "End of diff: 2 files, +1200 -3";

  test("the whole prompt (diff last, then the footer and the typed line) is written ONCE; the text prompt stays one short line", async () => {
    const body = Array.from({ length: 1200 }, (_, i) => `+line ${String(i)} of the new file`);
    const prompt = [
      "Service: github",
      "Target:  acme/api@feat/x",
      "",
      "=== src/a.ts (modified)",
      "@@ -1,3 +1,1200 @@",
      ...body,
      FOOTER,
      "",
      `To approve, type exactly: ${CONFIRM}`,
    ].join("\n");
    expect(prompt.length).toBeGreaterThan(30_000);
    const { client, fire, calls } = makeMultiClient();
    const writes: string[] = [];
    const messages: string[] = [];
    const o = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: unknown) => {
      writes.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      registerConsentPromptHandler(
        client,
        async () => {
          throw new Error("the yes/no prompt must not be used");
        },
        async (opts) => {
          messages.push(opts.message);
          return CONFIRM;
        },
      );
      await fire("consent.request", { requestId: "c1", prompt, confirmText: CONFIRM });
    } finally {
      process.stdout.write = o;
    }
    const full = writes.filter((w) => w.includes("line 1199 of the new file"));
    expect(full).toHaveLength(1);
    expect(full[0]).toBe(`${prompt}\n`);
    // the diff is last: the footer is the final line before the blank line and the typed text line
    const lines = prompt.split("\n");
    expect(lines.at(-3)).toBe(FOOTER);
    expect(lines.at(-1)).toBe(`To approve, type exactly: ${CONFIRM}`);
    // the interactive prompt never redraws the diff
    expect(messages).toHaveLength(1);
    expect(messages[0]?.length).toBeLessThan(300);
    expect(messages[0]).not.toContain("line 5 of");
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "c1", approved: true, typed: CONFIRM, answerSource: "human" },
      },
    ]);
  });
});

describe("a plan-bound write prompt on the typed-confirm path (D2)", () => {
  const CONFIRM = "iac/apply /srv/infra/prod";
  const FOOTER = "End of plan: 2 changes (0 deletes, 1 replaces)";

  test("the plan prompt (counts first, ONE footer, then the typed line) is written once, verbatim", async () => {
    const prompt = [
      "Service: iac",
      "Target:  /srv/infra/prod",
      "",
      "Deletes: 0, Replaces: 1, Creates: 1, Updates: 0",
      "Terraform 1.9.5",
      `Plan SHA-256: ${"a".repeat(64)}`,
      "[replace: delete, create] aws_instance.web (aws_instance, registry.terraform.io/hashicorp/aws)",
      "[create] aws_s3_bucket.new (aws_s3_bucket, registry.terraform.io/hashicorp/aws)",
      FOOTER,
      "",
      `To approve, type exactly: ${CONFIRM}`,
    ].join("\n");
    const { client, fire, calls } = makeMultiClient();
    const writes: string[] = [];
    const o = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: unknown) => {
      writes.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      registerConsentPromptHandler(
        client,
        async () => {
          throw new Error("the yes/no prompt must not be used");
        },
        async () => CONFIRM,
      );
      await fire("consent.request", { requestId: "p1", prompt, confirmText: CONFIRM });
    } finally {
      process.stdout.write = o;
    }
    const shown = writes.filter((w) => w.includes("Deletes: 0, Replaces: 1"));
    expect(shown).toEqual([`${prompt}\n`]);
    expect(prompt.split("\n").filter((l) => l.startsWith("End of "))).toHaveLength(1);
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "p1", approved: true, typed: CONFIRM, answerSource: "human" },
      },
    ]);
  });
});
