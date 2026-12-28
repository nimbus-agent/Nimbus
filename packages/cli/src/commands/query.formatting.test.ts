import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { runQuery, setupMock } from "./testing/query.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runQuery — formatQueryCell branches via kv blocks", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  // Exercise boolean, object, null/undefined, number, string in kv-block cells.
  // All these go through formatQueryCell (via printKvBlock for non-_at fields).
  it("renders boolean values as 'true'/'false' strings", async () => {
    setupMock([
      {
        rows: [{ flag_active: true, flag_deleted: false }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT flag_active, flag_deleted FROM t", "--pretty"]);
    expect(out.stdout).toContain("flag_active: true");
    expect(out.stdout).toContain("flag_deleted: false");
  });

  it("renders object values as JSON in kv block", async () => {
    setupMock([
      {
        rows: [{ meta: { key: "val" } }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT meta FROM t", "--pretty"]);
    expect(out.stdout).toContain('{"key":"val"}');
  });

  it("renders null cell values as empty string in kv block", async () => {
    setupMock([
      {
        rows: [{ field_a: null, field_b: undefined }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT field_a, field_b FROM t", "--pretty"]);
    // null/undefined → empty string → "field_a: "
    expect(out.stdout).toContain("field_a:");
  });

  // Values the JSON transport cannot carry still go through formatQueryCell's own arms: a symbol
  // renders by its description, and a function renders as an EMPTY cell, never as its source.
  it("renders a symbol cell by its description and a function cell as empty", async () => {
    setupMock([
      {
        rows: [{ tag: Symbol("marker"), fn: () => "function-source-text" }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT tag, fn FROM t", "--pretty"]);
    expect(out.stdout).toBe(
      "── #1 ──\n  tag: Symbol(marker)\n  fn: \n\n(1 row · use --json for raw)\n",
    );
  });

  // formatTimestampField with non-finite number falls back to formatQueryCell
  it("renders non-finite _at field via formatQueryCell fallback", async () => {
    setupMock([
      {
        rows: [{ created_at: Number.NaN }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT created_at FROM t", "--pretty"]);
    // NaN → formatQueryCell → String(NaN) = "NaN"
    expect(out.stdout).toContain("created_at: NaN");
  });

  // _at field with a valid finite timestamp hits the ISO+relative branch
  it("renders finite _at field as ISO local + relative", async () => {
    const nowMs = Date.now();
    setupMock([
      {
        rows: [{ updated_at: nowMs }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT updated_at FROM t", "--pretty"]);
    // Should contain the ISO-like prefix (YYYY-MM-DD HH:MM) and "ago"
    expect(out.stdout).toMatch(/updated_at:.*\d{4}-\d{2}-\d{2}/);
    expect(out.stdout).toContain("ago");
  });
});

describe("runQuery — formatRelative time branches", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  // Each test drives a different formatRelative branch via modifiedAt on an item card.
  // We use --pretty so printItemCard is called with formatTimestampField on modifiedAt.

  it("formatRelative: seconds ago (< 60s)", async () => {
    const ms = Date.now() - 30 * 1000; // 30s ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+s ago/);
  });

  it("formatRelative: minutes ago (< 60 min)", async () => {
    const ms = Date.now() - 5 * 60 * 1000; // 5 min ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+m ago/);
  });

  it("formatRelative: hours ago (< 24h)", async () => {
    const ms = Date.now() - 3 * 60 * 60 * 1000; // 3h ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+h ago/);
  });

  it("formatRelative: days ago (< 30d)", async () => {
    const ms = Date.now() - 10 * 24 * 60 * 60 * 1000; // 10d ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+d ago/);
  });

  it("formatRelative: months ago (< 12 months)", async () => {
    const ms = Date.now() - 60 * 24 * 60 * 60 * 1000; // ~2 months ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+mo ago/);
  });

  it("formatRelative: years ago (>= 12 months)", async () => {
    const ms = Date.now() - 400 * 24 * 60 * 60 * 1000; // ~13 months ago
    setupMock([
      { items: [{ name: "T", service: "svc", modifiedAt: ms }], meta: { limit: 50, total: 1 } },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).toMatch(/\d+y ago/);
  });
});

describe("runQuery — printItemCard field-presence branches", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  // Card with no itemType, no modifiedAt → meta only has service
  it("renders card without itemType or modifiedAt (meta = service only)", async () => {
    setupMock([
      {
        items: [{ name: "Bare item", service: "notion" }],
        meta: { limit: 50, total: 1 },
      },
    ]);
    await runQuery(["--service", "notion", "--pretty"]);
    expect(out.stdout).toContain("Bare item");
    expect(out.stdout).toContain("notion");
  });

  // body_preview is a raw-row-only field (dropped from the queryItems wire shape),
  // so these exercise the card path via index.querySql instead.
  // body_preview present but equals title → body line suppressed
  it("suppresses body_preview when it equals the title (raw querySql row)", async () => {
    setupMock([
      {
        rows: [{ title: "same", service: "svc", body_preview: "same" }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT title, service, body_preview FROM items", "--pretty"]);
    expect(out.stdout).toContain("same");
    // body_preview === title → the body line is suppressed, so "same" renders exactly
    // once (the title line). If it were NOT suppressed it would appear twice.
    const occurrences = out.stdout.split("same").length - 1;
    expect(occurrences).toBe(1);
  });

  // body_preview longer than 120 chars → gets truncated (covers truncate() long-string branch)
  it("truncates long body_preview to 120 chars with ellipsis (raw querySql row)", async () => {
    const longBody = "A".repeat(200);
    setupMock([
      {
        rows: [{ title: "card", service: "svc", body_preview: longBody }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT title, service, body_preview FROM items", "--pretty"]);
    // Truncated to 119 chars + ellipsis char (≤ 121 display chars total)
    expect(out.stdout).toContain("…");
    // Should not contain the full 200-char string
    expect(out.stdout).not.toContain("A".repeat(200));
  });

  // The other side of truncate(): a body that fits is printed whole, with no ellipsis -- and a
  // body of EXACTLY the 120-char budget fits, so an off-by-one cannot clip the last character.
  it("prints a body of up to 120 chars in full, whitespace collapsed (raw querySql row)", async () => {
    const exact = "B".repeat(120);
    setupMock([
      {
        rows: [
          { title: "short", service: "svc", body_preview: "line one\n\n  line   two" },
          { title: "edge", service: "svc", body_preview: exact },
        ],
        meta: { count: 2 },
      },
    ]);
    await runQuery(["--sql", "SELECT title, service, body_preview FROM items", "--pretty"]);
    expect(out.stdout).toContain("     line one line two\n");
    expect(out.stdout).toContain(`     ${exact}\n`);
    expect(out.stdout).not.toContain("…");
  });

  // url absent → no url line printed
  it("renders card without url when url field is absent", async () => {
    setupMock([
      {
        items: [{ name: "No URL", service: "svc" }],
        meta: { limit: 50, total: 1 },
      },
    ]);
    await runQuery(["--service", "svc", "--pretty"]);
    expect(out.stdout).not.toContain("http");
  });

  // body_preview present but empty string → body line suppressed
  it("suppresses body_preview when it is an empty string (raw querySql row)", async () => {
    setupMock([
      {
        rows: [{ title: "Has empty body", service: "svc", body_preview: "" }],
        meta: { count: 1 },
      },
    ]);
    await runQuery(["--sql", "SELECT title, service, body_preview FROM items", "--pretty"]);
    expect(out.stdout).toContain("Has empty body");
  });
});
