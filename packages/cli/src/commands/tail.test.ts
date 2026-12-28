// packages/cli/src/commands/tail.test.ts
import { describe, expect, test } from "bun:test";
import { parseTailArgs, renderEvent, type TailCategory } from "./tail.ts";

const DEFAULT_CATEGORIES: readonly TailCategory[] = [
  "connector",
  "watcher",
  "sync",
  "extension",
  "hitl",
  "oncall",
  "briefing",
  "incident",
  "egress",
];

describe("parseTailArgs", () => {
  test("defaults to every category and human output", () => {
    const a = parseTailArgs([]);
    expect(a.categories).toEqual(DEFAULT_CATEGORIES);
    expect(a.json).toBe(false);
  });

  test("accepts a COMMA-SEPARATED list", () => {
    expect(parseTailArgs(["--filter", "connector,sync"]).categories).toEqual(["connector", "sync"]);
  });

  test("is REPEATABLE and unions the results", () => {
    expect(parseTailArgs(["--filter", "watcher", "--filter", "hitl"]).categories).toEqual([
      "watcher",
      "hitl",
    ]);
  });

  test("an unknown category FAILS FAST naming the valid set", () => {
    // A filter that silently matches nothing is indistinguishable from a quiet system — the exact
    // failure this command exists to prevent.
    expect(() => parseTailArgs(["--filter", "foobar"])).toThrow(/connector, watcher, sync/);
  });

  test("a --filter that resolves to ZERO categories FAILS FAST naming the valid set", () => {
    // The same failure class as the unknown-category check above, arrived at from the other
    // side: nothing was rejected by name, but nothing was selected either. Before this, both
    // `,` and `" , "` split into all-blank parts, `picked` stayed empty, and empty `picked` fell
    // back to ALL_CATEGORIES — a script assembling the flag value programmatically and landing on
    // an empty/comma-only string got an unfiltered firehose with no signal anything went wrong.
    expect(() => parseTailArgs(["--filter", ","])).toThrow(/connector, watcher, sync/);
    expect(() => parseTailArgs(["--filter", " , "])).toThrow(/connector, watcher, sync/);
  });

  test("a --filter with no value at all still fails as before (unchanged by the zero-category check)", () => {
    // `flagValue` already rejects a missing/blank value before the zero-category check is ever
    // reached, on a DIFFERENT message — pinning that this fix didn't change what a bare `--filter`
    // or `--filter ""` does.
    expect(() => parseTailArgs(["--filter"])).toThrow(/requires a value/);
    expect(() => parseTailArgs(["--filter", ""])).toThrow(/requires a value/);
  });

  test("--help throws the usage text, which states follow-only", () => {
    expect(() => parseTailArgs(["--help"])).toThrow(/follow-only/);
  });

  test("-h is a synonym for --help", () => {
    expect(() => parseTailArgs(["-h"])).toThrow(/follow-only/);
  });

  test("--json sets the json flag without changing the default categories", () => {
    const a = parseTailArgs(["--json"]);
    expect(a.json).toBe(true);
    expect(a.categories).toEqual(DEFAULT_CATEGORIES);
  });

  test("an unknown --flag fails fast naming it", () => {
    expect(() => parseTailArgs(["--foo"])).toThrow(/Unknown flag: --foo/);
  });

  test("a bare positional argument fails fast naming it", () => {
    expect(() => parseTailArgs(["extra"])).toThrow(/Unexpected argument: extra/);
  });

  test("a duplicate category within one --filter value is deduped, not appended twice", () => {
    expect(parseTailArgs(["--filter", "connector,connector"]).categories).toEqual(["connector"]);
  });
});

describe("renderEvent", () => {
  test("renders a health change in the desktop's field names", () => {
    const line = renderEvent("connector.healthChanged", {
      name: "github",
      health: "degraded",
      fromState: "healthy",
      reason: "rate limited",
      occurredAt: 1_789_300_000_000,
    });
    expect(line).toContain("[connector]");
    expect(line).toContain("github");
    expect(line).toContain("healthy -> degraded");
    expect(line).toContain("rate limited");
  });

  test("renders a sync completion with item deltas", () => {
    const line = renderEvent("gateway.event", {
      kind: "sync.completed",
      ts: 1_789_300_000_000,
      payload: {
        serviceId: "slack",
        itemsUpserted: 14,
        itemsDeleted: 0,
        durationMs: 182,
        hasMore: false,
      },
    });
    expect(line).toContain("[sync]");
    expect(line).toContain("slack");
    expect(line).toContain("+14");
  });

  test("renders a watcher firing with its name and summary", () => {
    const line = renderEvent("gateway.event", {
      kind: "watcher.fired",
      ts: 1_789_300_000_000,
      payload: {
        watcherId: "w-42",
        name: "release branch watcher",
        summary: "3 new commits on release/7.22",
        firedAt: 1_789_300_000_000,
      },
    });
    expect(line).toContain("[watcher]");
    expect(line).toContain("release branch watcher");
    expect(line).toContain("3 new commits on release/7.22");
  });

  test("renders a failed extension action WITH its error", () => {
    // The reason this field exists at all: `extension.update` has ten non-applied outcomes
    // (signature check failed, downgrade refused, an update already in flight, ...) that read as
    // one indistinguishable `ok:false` without it.
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: {
        extensionId: "nimbus-web-clipper",
        action: "update",
        ok: false,
        error: "signature_failed",
      },
    });
    expect(line).toContain("[extension]");
    expect(line).toContain("nimbus-web-clipper");
    expect(line).toContain("update");
    expect(line).toContain("failed: signature_failed");
  });

  test("renders a failed extension action with NO error cleanly", () => {
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: { extensionId: "nimbus-web-clipper", action: "install", ok: false },
    });
    expect(line).toContain("(failed)");
    expect(line).not.toContain("(failed:");
  });

  test("renders a successful extension action with no failure suffix at all", () => {
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: { extensionId: "nimbus-web-clipper", action: "enable", ok: true },
    });
    expect(line).not.toContain("failed");
  });

  test("renders a hitl request with its action type, never the rendered prompt", () => {
    // The broadcast carries `{requestId, actionType}` — never `prompt`, which would hand every
    // connected session the redacted action arguments of a request nobody has approved yet. A
    // `prompt` field on the payload (were one ever to appear there again) must not leak through.
    const line = renderEvent("gateway.event", {
      kind: "hitl.requested",
      ts: 1_789_300_000_000,
      payload: {
        requestId: "req-9",
        actionType: "slack.message.post",
        prompt: "Approve deleting 3 stale branches?",
      },
    });
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    expect(line).toContain("requested");
    expect(line).toContain("slack.message.post");
    expect(line).not.toContain("Approve deleting 3 stale branches?");
  });

  test("collapses a genuinely multi-line hitl resolution reason onto one line", () => {
    // Mirrors a real, multi-line reason string reaching `hitl.resolved`. Interpolated raw, this
    // printed multiple lines with the `[hitl]` prefix on only the first — breaking `grep`,
    // `head -n`, `wc -l` and any log shipper reading this line-oriented stream.
    const realShapedReason =
      "Action requires your approval\n\nType: connector.remove\n\nDetails: " +
      '{"serviceId":"jira","reason":"stale credential"}';
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: realShapedReason },
    });
    expect(line).not.toBeNull();
    expect(line).not.toContain("\n");
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    // Collapsed, not dropped: the substance of the reason survives on the single line.
    expect(line).toContain("Type: connector.remove");
    expect(line).toContain('"serviceId":"jira"');
  });

  test("truncates an overlong free-text field with an ellipsis rather than printing it in full", () => {
    const longReason = `Action requires your approval\n\nDetails: ${"x".repeat(400)}`;
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: longReason },
    });
    expect(line).not.toBeNull();
    expect(line).not.toContain("\n");
    expect(line).toContain("…");
    // Bounded well under the untruncated length (400+ chars of "x" alone).
    expect((line ?? "").length).toBeLessThan(300);
  });

  test("renders a rejected hitl resolution WITH its reason", () => {
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: "owner denied" },
    });
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    expect(line).toContain("rejected");
    expect(line).toContain("owner denied");
  });

  test("renders an approved hitl resolution with NO reason cleanly", () => {
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: true },
    });
    expect(line).toContain("approved");
    expect(line).not.toContain(" — ");
  });

  test("an UNKNOWN future kind still prints rather than being dropped", () => {
    // A stream that silently discards what it does not recognise is the same failure class as a
    // brief rendering a missing section as empty.
    const line = renderEvent("gateway.event", {
      kind: "some.future.kind",
      ts: 1_789_300_000_000,
      payload: { a: 1 },
    });
    expect(line).toContain("unknown: some.future.kind");
  });

  test("a malformed notification returns null instead of throwing", () => {
    expect(renderEvent("gateway.event", null)).toBeNull();
    expect(renderEvent("gateway.event", { kind: 7 })).toBeNull();
  });

  test("an unrecognised method (neither connector.healthChanged nor gateway.event) returns null", () => {
    expect(renderEvent("some.other.method", {})).toBeNull();
  });

  test("connector.healthChanged with no name returns null", () => {
    expect(renderEvent("connector.healthChanged", { health: "degraded" })).toBeNull();
  });

  test("connector.healthChanged with no health returns null", () => {
    expect(renderEvent("connector.healthChanged", { name: "github" })).toBeNull();
  });

  test("connector.healthChanged falls back fromState to 'unknown', drops the reason suffix, and falls back the timestamp to now when all three are absent", () => {
    const line = renderEvent("connector.healthChanged", { name: "gh", health: "ok" });
    expect(line).not.toBeNull();
    // `at` is the real current time (occurredAt was absent), so only its SHAPE is checked; the
    // rest of the line is otherwise deterministic and asserted verbatim.
    expect(line).toMatch(/^\S+ \[connector\] gh: unknown -> ok$/);
  });

  test("sync.completed with no payload at all falls every field back to its placeholder", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "sync.completed", ts: 1 });
    expect(line).toBe(`${at} [sync]      ?: +undefined items, -undefined (undefinedms)`);
  });

  test("watcher.fired with an empty payload falls name and summary back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "watcher.fired", ts: 1, payload: {} });
    expect(line).toBe(`${at} [watcher]   ?: `);
  });

  test("extension.stateChanged with a bare payload falls extensionId and action back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1,
      payload: { ok: true },
    });
    expect(line).toBe(`${at} [extension] ?: ?`);
  });

  test("hitl.requested with an empty payload falls requestId and actionType back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "hitl.requested", ts: 1, payload: {} });
    expect(line).toBe(`${at} [hitl]      ?: requested — ?`);
  });

  test("hitl.resolved with no requestId falls back to the placeholder", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1,
      payload: { approved: true },
    });
    expect(line).toBe(`${at} [hitl]      ?: approved`);
  });
});

describe("renderEvent -- oncall.briefPushed without an incident id", () => {
  test("is shown raw as an unknown event, never as a brief 'for null'", () => {
    const line = renderEvent("gateway.event", {
      kind: "oncall.briefPushed",
      ts: 0,
      payload: { status: "ok" },
    });
    expect(line).toBe('1970-01-01T00:00:00.000Z [unknown: oncall.briefPushed] {"status":"ok"}');
  });
});
