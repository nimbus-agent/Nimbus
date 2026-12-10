import { describe, expect, it, vi } from "vitest";
import { adoptHashRoute } from "../../src/lib/hash-route";

/** Phase 9 slice 5c-2: the shell's `index.html#/<route>` windows reach their route. */
describe("adoptHashRoute", () => {
  it("moves a #/route fragment into the pathname, keeping the query", () => {
    const replace = vi.fn();
    expect(adoptHashRoute({ hash: "#/hitl-popup", search: "?a=1" }, replace)).toBe("/hitl-popup");
    expect(replace).toHaveBeenCalledWith("/hitl-popup?a=1");
  });

  it("leaves a window with no route fragment alone", () => {
    const replace = vi.fn();
    expect(adoptHashRoute({ hash: "", search: "" }, replace)).toBeNull();
    expect(adoptHashRoute({ hash: "#section", search: "" }, replace)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});
