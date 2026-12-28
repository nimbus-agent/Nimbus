import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../src/ipc/client", () => ({ createIpcClient: () => ({}) }));

const storeState: { pending: Array<Record<string, unknown>>; resolve: () => void } = {
  pending: [],
  resolve: vi.fn(),
};
vi.mock("../../../src/store", () => ({
  useNimbusStore: (sel: (s: typeof storeState) => unknown) => sel(storeState),
}));

import { HitlPopupPage } from "../../../src/components/hitl/HitlPopupPage";

const LINES = [
  "Customer data: a recipient is not in these records, which this message holds data from",
  "- zendesk Refund for a lost parcel",
];

function show(confirmText: string | undefined, customerData: unknown) {
  storeState.pending = [
    {
      requestId: "r1",
      prompt: "Send?",
      receivedAtMs: 1,
      actionType: "email.send",
      details: { to: "sam@acme.io", customerData },
      ...(confirmText === undefined ? {} : { confirmText }),
    },
  ];
  render(<HitlPopupPage />);
  return screen.queryByTestId("customer-data");
}

describe("HitlPopupPage: a mail that holds customer data", () => {
  beforeEach(() => {
    storeState.pending = [];
  });
  afterEach(() => vi.clearAllMocks());

  it("names the records beside the text to type", () => {
    expect(show("send customer data", LINES)?.textContent).toBe(LINES.join("\n"));
    expect(screen.getByTestId("confirm-text").textContent).toBe("send customer data");
  });

  it("does not show a payload's own `customerData` as the guard speaking", () => {
    expect(show(undefined, LINES)).toBeNull();
    expect(show("something else", LINES)).toBeNull();
  });

  it("shows nothing for lines it cannot read", () => {
    expect(show("send customer data", "not a list")).toBeNull();
  });
});
