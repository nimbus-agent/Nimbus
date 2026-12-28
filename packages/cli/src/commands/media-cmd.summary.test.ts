import { describe, expect, test } from "bun:test";
import { type CliSummary, renderSummary } from "./media-cmd.ts";
import { zeroReasons } from "./testing/media-cmd.test-helpers.ts";

describe("renderSummary", () => {
  test("names the total AND breaks skips out by reason", () => {
    const out = renderSummary({
      understood: 42,
      skipped: 2,
      skippedByReason: { ...zeroReasons, over_byte_cap: 1, no_local_model: 1 },
      lastItemId: "x",
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    });
    expect(out).toContain("Understood 42 of 44");
    expect(out).toContain("over_byte_cap: 1");
    expect(out).toContain("no_local_model: 1");
    // Zero-count reasons are noise, not disclosure.
    expect(out).not.toContain("fetch_miss");
  });

  test("every gateway SkipReason has a CLI label — a missing one printed nothing and crashed", () => {
    // Mirrors the gateway's `SkipReason` (packages/cli may not import gateway source, so this is a
    // literal list rather than an import) — the guard against the § 17 crash recurring: a reason
    // added to the gateway's union without a matching mirror member here does not fail typecheck
    // at the boundary, since the summary arrives as JSON, not a typed value.
    for (const reason of [
      "over_byte_cap",
      "no_local_model",
      "no_remote_grant",
      "unresolvable_modality",
      "fetch_miss",
      "path_outside_roots",
      "transcode_failed",
      "transcribe_failed",
      "describe_failed",
      "unsupported_image_format",
      "not_configured",
      "rate_limited",
    ] as const) {
      const rendered = renderSummary({
        understood: 0,
        skipped: 1,
        skippedByReason: { ...zeroReasons, [reason]: 1 },
        lastItemId: null,
        stopReason: "completed",
        cloudBytesFetched: 0,
        preflightRefusal: null,
      });
      expect(rendered).toContain(reason);
    }
  });

  test("says so plainly when nothing was skipped", () => {
    const out = renderSummary({
      understood: 3,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "x",
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    });
    expect(out).toContain("Understood 3 of 3");
  });

  test("always states cloud bytes fetched, even when zero", () => {
    const out = renderSummary({
      understood: 1,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "x",
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    });
    expect(out).toContain("Cloud bytes fetched: 0");
  });

  test("a completed run prints no stop/resume guidance at all", () => {
    const out = renderSummary({
      understood: 1,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "x",
      stopReason: "completed",
      cloudBytesFetched: 12,
      preflightRefusal: null,
    });
    expect(out).not.toContain("stopped");
    expect(out).not.toContain("Resumable");
  });

  test("a budget-stopped summary prints resume guidance", () => {
    const out = renderSummary({
      understood: 12,
      skipped: 3,
      skippedByReason: { ...zeroReasons, over_byte_cap: 3 },
      lastItemId: "google_drive:f42",
      stopReason: "budget_exhausted",
      cloudBytesFetched: 2_147_483_648,
      preflightRefusal: null,
    });
    expect(out).toContain("stopped: byte budget reached");
    expect(out).toContain("--budget");
    expect(out).not.toContain("--renditions");
    expect(out).toContain("nimbus media understand");
  });

  test("a PRE-FLIGHT refusal prints the priced numbers, the budget, and the flag", () => {
    const out = renderSummary({
      understood: 0,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "budget_exhausted",
      cloudBytesFetched: 0,
      preflightRefusal: {
        candidateCount: 200,
        cloudCount: 143 + 57,
        knownBytes: 3_900_000_000,
        knownCount: 143,
        unknownCount: 57,
        budgetBytes: 2_000_000_000,
      },
    });
    // The numbers the gateway computed, not generic guidance over an all-zero summary: this is the
    // ONLY screen the user sees, and the refusal repeats verbatim every run until they act.
    expect(out).toContain("200 artifacts");
    expect(out).toContain("143 with known size");
    expect(out).toContain("3.9 GB");
    expect(out).toContain("57 unknown");
    expect(out).toContain("2.0 GB");
    // The one flag that changes the outcome.
    expect(out).toContain("--budget");
    expect(out).not.toContain("--renditions");
    expect(out).not.toContain("google_photos");
    // The mid-run stop block must NOT also appear: nothing was fetched or attempted here.
    expect(out).not.toContain("byte budget reached before every candidate");
    // "Understood 0 of 0" would say there was nothing to do, when a whole page was found and
    // refused — the refusal replaces the ordinary summary rather than sitting under it.
    expect(out).not.toContain("Understood 0 of 0");
    expect(out).toContain("200 candidates found, none attempted");
  });

  test("a PRE-FLIGHT refusal of a single candidate is worded in the singular", () => {
    const out = renderSummary({
      understood: 0,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "budget_exhausted",
      cloudBytesFetched: 0,
      preflightRefusal: {
        candidateCount: 1,
        cloudCount: 1,
        knownBytes: 3_000_000_000,
        knownCount: 1,
        unknownCount: 0,
        budgetBytes: 2_000_000_000,
      },
    });
    expect(out).toStartWith(
      "Refused before fetching anything: 1 candidate found, none attempted.\n",
    );
    expect(out).not.toContain("1 candidates");
    // All-cloud page: the LOCAL-candidates sentence must not appear at all.
    expect(out).not.toContain("are LOCAL");
  });

  test("a PRE-FLIGHT refusal states that the LOCAL candidates in the page are blocked too", () => {
    const out = renderSummary({
      understood: 0,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "budget_exhausted",
      cloudBytesFetched: 0,
      preflightRefusal: {
        candidateCount: 10,
        cloudCount: 4,
        knownBytes: 9_000_000_000,
        knownCount: 4,
        unknownCount: 0,
        budgetBytes: 1_000_000_000,
      },
    });
    // Six of the ten need no network at all and are refused anyway, because the refusal returns
    // before the candidate loop. Omitting this let a reader assume their local media still ran.
    expect(out).toContain("6 of those 10 are LOCAL");
    expect(out).toContain("blocked too");
    // And it must NOT claim local candidates on an all-cloud page: a sentence that reads as a
    // contradiction is a disclosure that gets ignored.
    const allCloud = renderSummary({
      understood: 0,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: null,
      stopReason: "budget_exhausted",
      cloudBytesFetched: 0,
      preflightRefusal: {
        candidateCount: 5,
        cloudCount: 5,
        knownBytes: 9_000_000_000,
        knownCount: 5,
        unknownCount: 0,
        budgetBytes: 1_000_000_000,
      },
    });
    expect(allCloud).not.toContain("are LOCAL");
  });

  test("a MID-RUN budget stop keeps the resume block and prints no refusal numbers", () => {
    // The distinction the two blocks exist to make: this run DID fetch, DID move the cursor onto
    // the last completed item, and resumes on its own next run. Borrowing the refusal's wording
    // ("nothing was fetched", "refused identically until you act") would be false here.
    const out = renderSummary({
      understood: 12,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "google_drive:f42",
      stopReason: "budget_exhausted",
      cloudBytesFetched: 2_147_483_648,
      preflightRefusal: null,
    });
    expect(out).toContain("stopped: byte budget reached");
    expect(out).toContain("Understood 12 of 12");
    expect(out).not.toContain("Refusing:");
    expect(out).not.toContain("none attempted");
  });

  test("a rate-limited summary names the reason and is resumable", () => {
    const out = renderSummary({
      understood: 4,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "onedrive:x",
      stopReason: "rate_limited",
      cloudBytesFetched: 500,
      preflightRefusal: null,
    });
    expect(out).toContain("rate-limiting");
    expect(out).toContain("Resumable");
    expect(out).toContain("nimbus media understand");
  });

  test("a summary from a version-skewed gateway with no preflightRefusal field renders normally", () => {
    // Simulates the wire, not the compiler: a gateway daemon that predates `preflightRefusal`
    // sends a summary object with the field ABSENT entirely, not set to `null`. `CliSummary`
    // requires the field, so we build a complete object and delete it behind a narrow, commented
    // cast to reproduce exactly what `JSON.parse` on that older payload would hand `renderSummary`.
    const full: CliSummary = {
      understood: 3,
      skipped: 0,
      skippedByReason: { ...zeroReasons },
      lastItemId: "x",
      stopReason: "completed",
      cloudBytesFetched: 0,
      preflightRefusal: null,
    };
    // Narrow, commented cast (never `any` — see CLAUDE.md): simulating a version-skewed IPC
    // payload missing a required field, since `delete` on a non-optional property needs an
    // escape from the type it obeys.
    delete (full as unknown as Record<string, unknown>)["preflightRefusal"];
    expect(() => renderSummary(full)).not.toThrow();
    const out = renderSummary(full);
    expect(out).toContain("Understood 3 of 3");
    expect(out).not.toContain("Refusing:");
  });
});
