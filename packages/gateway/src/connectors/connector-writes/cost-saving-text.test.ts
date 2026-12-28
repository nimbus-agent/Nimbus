import { describe, expect, test } from "bun:test";

import { savingText } from "./cost-saving-text.ts";

describe("savingText: a recommendation's saving as the before-state shows it", () => {
  test("amount, currency and period read as one line", () => {
    expect(savingText({ saving: { amount: 123.4, currency: "USD", period: "month" } })).toBe(
      "123.4 USD per month",
    );
  });

  test("a missing currency or period is left out, not shown as a gap", () => {
    expect(savingText({ saving: { amount: "50", period: "year" } })).toBe("50 per year");
    expect(savingText({ saving: { amount: 7, currency: "EUR" } })).toBe("7 EUR");
    expect(savingText({ saving: { amount: 7 } })).toBe("7");
  });

  test("no amount means no saving line, whatever else the reply has", () => {
    expect(savingText({ saving: { currency: "USD", period: "month" } })).toBeUndefined();
    expect(savingText({ saving: { amount: Number.NaN, currency: "USD" } })).toBeUndefined();
    expect(savingText({})).toBeUndefined();
    expect(savingText(null)).toBeUndefined();
  });
});
