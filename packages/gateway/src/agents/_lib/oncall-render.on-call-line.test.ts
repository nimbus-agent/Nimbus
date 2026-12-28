import { describe, expect, test } from "bun:test";
import { renderOncall } from "./render.ts";
import { brief, NOW } from "./testing/oncall-render.test-helpers.ts";

describe("renderOncall: the on-call line (MB3)", () => {
  const shift = (over: Record<string, unknown> = {}) => ({
    userName: "Alice Ng",
    scheduleName: "Payments primary",
    policyName: "Payments policy",
    level: 1,
    endMs: NOW + 3_600_000,
    isMe: false,
    source: "pagerduty" as const,
    ...over,
  });
  const src = (over: Record<string, unknown> = {}) => ({
    source: "pagerduty" as const,
    oldestFetchedMs: NOW - 3 * 60_000,
    stale: false,
    ...over,
  });
  const now = (over: Record<string, unknown> = {}) => ({
    status: "ok" as const,
    asOfMs: NOW,
    shifts: [shift()],
    next: [],
    sources: [src()],
    gaps: [],
    ...over,
  });
  const line = (out: string): string =>
    out.split("\n").find((l) => l.startsWith("- **On call now:**")) ?? "";

  test("a current shift renders with its schedule, level, end and data age", () => {
    const out = line(renderOncall(brief({ onCallNow: now() })));
    expect(out).toContain("Alice Ng (Payments primary, level 1, until ");
    expect(out).toContain("(PagerDuty data 3 min old)");
  });

  test("two shifts are both listed in order, and the owner is marked", () => {
    const out = line(
      renderOncall(
        brief({
          onCallNow: now({ shifts: [shift(), shift({ userName: "Bob", level: 2, isMe: true })] }),
        }),
      ),
    );
    expect(out.indexOf("Alice Ng")).toBeLessThan(out.indexOf("Bob"));
    expect(out).toContain("Bob (Payments primary, level 2, until ");
    expect(out).toContain("(you)");
  });

  test("a JSM shift has no time, and a stale or unknown-age source says the shift may have changed", () => {
    const jsm = line(
      renderOncall(
        brief({
          onCallNow: now({
            shifts: [
              shift({
                source: "jsm",
                endMs: null,
                level: null,
                scheduleName: null,
                policyName: null,
              }),
            ],
            sources: [src({ source: "jsm", oldestFetchedMs: NOW - 3 * 3_600_000, stale: true })],
          }),
        }),
      ),
    );
    expect(jsm).toContain(
      "Alice Ng (Jira Service Management data 3 h old; the shift may have changed)",
    );
    const unknown = line(
      renderOncall(
        brief({ onCallNow: now({ sources: [src({ oldestFetchedMs: null, stale: true })] }) }),
      ),
    );
    expect(unknown).toContain("age unknown; the shift may have changed");
    const noSources = line(renderOncall(brief({ onCallNow: now({ sources: [] }) })));
    expect(noSources.endsWith(")")).toBe(true);
    expect(noSources).not.toContain("data");
  });

  test("none_on_call, no_data, no_match and no service id are each explicit", () => {
    const none = line(
      renderOncall(
        brief({
          onCallNow: now({
            status: "none_on_call",
            shifts: [],
            next: [shift({ userName: "Bob" })],
          }),
        }),
      ),
    );
    expect(none).toContain("_nobody on call per the index (next: Bob (Payments primary");
    expect(
      line(renderOncall(brief({ onCallNow: now({ status: "none_on_call", shifts: [] }) }))),
    ).toBe("- **On call now:** _nobody on call per the index (PagerDuty data 3 min old)_");
    expect(
      line(renderOncall(brief({ onCallNow: now({ status: "no_data", shifts: [] }) }))),
    ).toContain("_no on-call data indexed_");
    expect(
      line(renderOncall(brief({ onCallNow: now({ status: "no_match", shifts: [] }) }))),
    ).toContain("_no indexed schedule covers this service (PagerDuty data 3 min old)_");
    expect(line(renderOncall(brief({ onCallNow: null })))).toContain("_unknown (no service id)_");
  });

  test("a stale source qualifies nobody-on-call and no-match with its age", () => {
    const stale = [src({ oldestFetchedMs: NOW - 3 * 3_600_000, stale: true })];
    for (const status of ["none_on_call", "no_match"] as const) {
      const out = line(
        renderOncall(brief({ onCallNow: now({ status, shifts: [], sources: stale }) })),
      );
      expect(out).toContain("PagerDuty data 3 h old; the shift may have changed");
    }
  });

  test("the query gaps are rendered with the on-call result in every status", () => {
    const gap = "The service map was incomplete for some shifts, try the schedule name.";
    for (const status of ["ok", "none_on_call", "no_match"] as const) {
      const out = line(
        renderOncall(
          brief({
            onCallNow: now({ status, shifts: status === "ok" ? [shift()] : [], gaps: [gap] }),
          }),
        ),
      );
      expect(out).toContain(gap);
    }
    expect(line(renderOncall(brief({ onCallNow: now() })))).not.toContain("service map");
  });

  test("provider-supplied names are Markdown text, never a live link", () => {
    const out = line(
      renderOncall(
        brief({
          onCallNow: now({
            shifts: [
              shift({
                userName: "[Bob](https://example.invalid/u)",
                scheduleName: "[open rota](https://example.invalid/s)",
              }),
            ],
          }),
        }),
      ),
    );
    expect(out).not.toContain("[open rota](");
    expect(out).not.toContain("[Bob](");
    expect(out).toContain("\\[open rota\\](https://example.invalid/s)");
  });

  test("provider-supplied names cannot start a heading", () => {
    const out = renderOncall(
      brief({
        onCallNow: now({
          shifts: [shift({ userName: "Eve\n## Fake heading\n`x", scheduleName: "S\r\n# H" })],
        }),
      }),
    );
    expect(
      out.split("\n").some((l) => l.startsWith("## Fake heading") || l.startsWith("# H")),
    ).toBe(false);
    expect(line(out)).toContain("Eve## Fake heading`x");
  });
});
