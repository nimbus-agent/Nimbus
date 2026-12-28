import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type OutcomeSink,
  renderToolInvokeOutcome,
  renderToolList,
  renderToolOutcome,
  renderToolSaveOutcome,
} from "./tool.ts";

describe("renderToolInvokeOutcome", () => {
  function sunk(): { sink: OutcomeSink; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return { sink: { out: (t) => out.push(t), err: (t) => err.push(t) }, out, err };
  }

  test("renders a string result bare, an object pretty, and nothing as (no output)", () => {
    const { sink, out } = sunk();
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: "hello", durationMs: 1 },
      sink,
      false,
    );
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: { a: 1 }, durationMs: 1 },
      sink,
      false,
    );
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: undefined, durationMs: 1 },
      sink,
      false,
    );
    expect(out[0]).toBe("hello\n");
    expect(out[1]).toContain('"a": 1');
    expect(out[2]).toBe("(no output)\n");
  });

  test("a null result also renders as (no output)", () => {
    const { sink, out } = sunk();
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: null, durationMs: 1 },
      sink,
      false,
    );
    expect(out[0]).toBe("(no output)\n");
  });

  test("--json serializes the result even when it is a string", () => {
    const { sink, out } = sunk();
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: "hello", durationMs: 1 },
      sink,
      true,
    );
    expect(out[0]).toBe(`${JSON.stringify("hello", null, 2)}\n`);
  });

  test("a failed outcome prints the error to stderr with the nimbus: prefix", () => {
    const { sink, err } = sunk();
    renderToolInvokeOutcome(
      { status: "failed", toolId: "t", error: "boom", durationMs: 1 },
      sink,
      false,
    );
    expect(err[0]).toBe("nimbus: boom\n");
  });

  test("a refused outcome prints the code and reason to stderr", () => {
    const { sink, err } = sunk();
    renderToolInvokeOutcome(
      { status: "refused", toolId: "t", code: "ERR_TOOLGEN_NOT_SAVED", reason: "not saved" },
      sink,
      false,
    );
    expect(err.join("")).toContain("ERR_TOOLGEN_NOT_SAVED");
    expect(err.join("")).toContain("not saved");
  });

  // The duration goes to STDERR, never stdout: stdout carries the tool's result verbatim so it can
  // be piped, and a timing line appended there would corrupt exactly the output a script consumes.
  test("an executed run reports its duration on stderr and leaves stdout as the bare result", () => {
    const { sink, out, err } = sunk();
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: "hello", durationMs: 42 },
      sink,
      false,
    );
    expect(out).toEqual(["hello\n"]);
    expect(err).toEqual(["nimbus: completed in 42 ms\n"]);
  });

  test("a failed run reports how long it ran, after the error", () => {
    const { sink, err } = sunk();
    renderToolInvokeOutcome(
      { status: "failed", toolId: "t", error: "boom", durationMs: 7 },
      sink,
      false,
    );
    expect(err).toEqual(["nimbus: boom\n", "nimbus: failed after 7 ms\n"]);
  });

  test("--json prints no duration at all — its output is the result and nothing else", () => {
    const { sink, err } = sunk();
    renderToolInvokeOutcome(
      { status: "executed", toolId: "t", result: "hello", durationMs: 42 },
      sink,
      true,
    );
    expect(err).toEqual([]);
  });

  test("an outcome without durationMs (a refusal, or an older gateway) prints no duration", () => {
    const { sink, err } = sunk();
    renderToolInvokeOutcome({ status: "executed", toolId: "t", result: "x" }, sink, false);
    renderToolInvokeOutcome({ status: "refused", toolId: "t", code: "ERR_X" }, sink, false);
    expect(err.join("")).not.toContain(" ms");
  });
});

function fakeSink(): OutcomeSink & { readonly errText: string; readonly outText: string } {
  const errChunks: string[] = [];
  const outChunks: string[] = [];
  return {
    out: (s) => outChunks.push(s),
    err: (s) => errChunks.push(s),
    get errText() {
      return errChunks.join("");
    },
    get outText() {
      return outChunks.join("");
    },
  };
}

describe("renderToolOutcome — the drafting refusal is surfaced honestly", () => {
  // PR 1's special-cased ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED message (naming the design spec) is
  // gone -- the stub it explained no longer exists as a permanent-for-this-release refusal, so it
  // now falls through to the same generic "refused (<code>)" line as any other refusal code.
  test("ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED falls through to the generic refusal message", () => {
    const sink = fakeSink();
    renderToolOutcome({ status: "refused", code: "ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED" }, sink);
    expect(sink.errText).toContain("nimbus: refused (ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED)");
  });

  test("a different refused code still gets an honest, distinguishable message", () => {
    const err: string[] = [];
    renderToolOutcome(
      { status: "refused", code: "ERR_TOOLGEN_DISABLED" },
      { out: () => {}, err: (s) => err.push(s) },
    );
    expect(err.join("")).toContain("ERR_TOOLGEN_DISABLED");
  });

  test("registered prints the tool id to stdout", () => {
    const out: string[] = [];
    renderToolOutcome(
      { status: "registered", toolId: "tg_a" },
      { out: (s) => out.push(s), err: () => {} },
    );
    expect(out.join("")).toContain("tg_a");
  });

  test("ERR_TOOLGEN_DRAFT_INVALID from a local model names both ways out", () => {
    const sink = fakeSink();
    renderToolOutcome(
      { status: "refused", code: "ERR_TOOLGEN_DRAFT_INVALID", locality: "local" },
      sink,
    );
    expect(sink.errText).toContain("allow-remote");
    expect(sink.errText).toContain("min_reasoning_params");
  });

  // Suggesting a bigger local model to someone already on a frontier model is noise, not help.
  test("ERR_TOOLGEN_DRAFT_INVALID from a REMOTE model does NOT show the local-model hint", () => {
    const sink = fakeSink();
    renderToolOutcome(
      { status: "refused", code: "ERR_TOOLGEN_DRAFT_INVALID", locality: "remote" },
      sink,
    );
    expect(sink.errText).not.toContain("min_reasoning_params");
    expect(sink.errText).not.toContain("allow-remote");
  });

  // A refusal decided before drafting (e.g. disabled/policy) never carries a locality at all --
  // the hint must not fire just because the code happens to match with no locality present.
  test("ERR_TOOLGEN_DRAFT_INVALID with no locality at all does NOT show the hint", () => {
    const sink = fakeSink();
    renderToolOutcome({ status: "refused", code: "ERR_TOOLGEN_DRAFT_INVALID" }, sink);
    expect(sink.errText).not.toContain("min_reasoning_params");
  });

  test("ERR_TOOLGEN_DRAFT_NOT_IMPLEMENTED is gone from the CLI", () => {
    // Anchored to this test file's own directory, not the process cwd: the coverage-floor build
    // (scripts/coverage-floor/build-lcov.sh) `cd`s into each package before running its tests, so
    // a repo-root-relative path resolves wrong there even though it looks fine from repo root.
    const parts = readdirSync(join(import.meta.dir, "tool")).map((f) => join("tool", f));
    for (const file of ["tool.ts", ...parts]) {
      expect(readFileSync(join(import.meta.dir, file), "utf8")).not.toContain(
        "DRAFT_NOT_IMPLEMENTED",
      );
    }
  });
});

describe("renderToolOutcome -- every status arm", () => {
  function sunk(): { sink: OutcomeSink; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return { sink: { out: (s) => out.push(s), err: (s) => err.push(s) }, out, err };
  }

  test("a DENIAL is reported on stderr and is not confused with a refusal", () => {
    const s = sunk();
    renderToolOutcome({ status: "denied" }, s.sink);
    expect(s.err.join("")).toContain("denied");
    // The owner said no; there is no error code to show and none is invented.
    expect(s.err.join("")).not.toContain("refused");
    expect(s.out).toHaveLength(0);
  });

  test("a registered outcome with no toolId says so rather than printing 'undefined'", () => {
    const s = sunk();
    renderToolOutcome({ status: "registered" }, s.sink);
    expect(s.out.join("")).toContain("(unknown id)");
  });

  test("a refusal with no code at all still names itself a refusal", () => {
    const s = sunk();
    renderToolOutcome({ status: "refused" }, s.sink);
    expect(s.err.join("")).toContain("unknown");
  });
});

describe("renderToolList -- a nonsensical approvedAt is disclosed, not rendered as a fake date", () => {
  test("a non-finite timestamp prints the raw value rather than 'Invalid Date'", () => {
    const rendered = renderToolList([
      {
        toolId: "tg_a",
        toolName: "t",
        description: "d",
        approvedHosts: ["api.example.com"],
        credentialHosts: [],
        approvedAt: Number.NaN,
        saved: false,
        needsCredentials: false,
        disabledReason: null,
      },
    ]);
    expect(rendered).toContain("unknown (NaN)");
  });
});

describe("renderToolSaveOutcome -- an outcome missing its id or code still says what happened", () => {
  test.each([
    ["saved", "Tool saved: (unknown id). It will now survive a gateway restart.\n"],
    [
      "already_saved",
      "Tool (unknown id) is already saved with these exact contents; nothing to do.\n",
    ],
    [
      "repaired",
      "Tool (unknown id)'s saved copy was repaired -- its content was already approved.\n",
    ],
  ])("%s with no toolId prints a placeholder, never 'undefined'", (status, expected) => {
    const sink = fakeSink();
    renderToolSaveOutcome({ status }, sink);
    expect(sink.outText).toBe(expected);
    expect(sink.errText).toBe("");
  });

  test("a refusal with no code still names itself a refusal", () => {
    const sink = fakeSink();
    renderToolSaveOutcome({ status: "refused" }, sink);
    expect(sink.errText).toBe("nimbus: save refused (unknown)\n");
    expect(sink.outText).toBe("");
  });
});

describe("renderToolInvokeOutcome -- an absent field renders a stated placeholder", () => {
  test("--json on an executed run with NO result prints the JSON literal null", () => {
    const sink = fakeSink();
    renderToolInvokeOutcome({ status: "executed", durationMs: 4 }, sink, true);
    expect(sink.outText).toBe("null\n");
    expect(JSON.parse(sink.outText)).toBeNull();
    // --json prints nothing but the result -- not even the duration.
    expect(sink.errText).toBe("");
  });

  test("a failed run with no error text says 'unknown error'", () => {
    const sink = fakeSink();
    renderToolInvokeOutcome({ status: "failed" }, sink, false);
    expect(sink.errText).toBe("nimbus: unknown error\n");
    expect(sink.outText).toBe("");
  });

  test("a refusal with no code and an EMPTY reason prints no blank reason line", () => {
    const sink = fakeSink();
    renderToolInvokeOutcome({ status: "refused", reason: "" }, sink, false);
    expect(sink.errText).toBe("nimbus: refused (unknown)\n");
  });
});
