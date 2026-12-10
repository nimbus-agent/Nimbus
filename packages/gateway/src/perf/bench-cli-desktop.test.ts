import { describe, expect, test } from "bun:test";
import { stubReasonFor } from "./bench-cli.ts";
import { DESKTOP_APP_UNSET_REASON } from "./surfaces/bench-desktop-app.ts";
import { S9_STUB_REASON } from "./surfaces/bench-llm-roundtrip.ts";

/** Phase 9 slice 5c-2: S3 and S5 run only against a named built desktop app. */
describe("stubReasonFor — the desktop surfaces", () => {
  test("S3 and S5 are stubs until an app is named, and blank does not count", () => {
    for (const env of [{}, { NIMBUS_BENCH_DESKTOP_APP: "   " }]) {
      expect(stubReasonFor("S3", { env })).toBe(DESKTOP_APP_UNSET_REASON);
      expect(stubReasonFor("S5", { env })).toBe(DESKTOP_APP_UNSET_REASON);
    }
  });

  test("a named app drives S3 and S5 and leaves the other stubs alone", () => {
    const env = { NIMBUS_BENCH_DESKTOP_APP: "/apps/nimbus-desktop" };
    expect(stubReasonFor("S3", { env })).toBeUndefined();
    expect(stubReasonFor("S5", { env })).toBeUndefined();
    expect(stubReasonFor("S9", { env })).toBe(S9_STUB_REASON);
    expect(stubReasonFor("S4", { env })).toBeUndefined();
  });
});
