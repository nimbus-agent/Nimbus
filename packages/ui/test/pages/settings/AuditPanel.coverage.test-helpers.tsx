import { type RenderResult, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect } from "vitest";
import { AuditPanel } from "../../../src/pages/settings/AuditPanel";

export const T_NEW = 1745126400000;
export const T_MID = 1745122800000;
export const T_OLD = 1745119200000;

export const SAMPLE_ROWS = [
  { id: 3, actionType: "github.sync", hitlStatus: "approved", actionJson: "{}", timestamp: T_NEW },
  { id: 2, actionType: "data.delete", hitlStatus: "rejected", actionJson: "{}", timestamp: T_MID },
  { id: 1, actionType: "startup", hitlStatus: "not_required", actionJson: "{}", timestamp: T_OLD },
] as const;

export const DEFAULT_FILTER = {
  service: "",
  outcome: "all",
  sinceMs: null,
  untilMs: null,
} as const;

export function renderAt(url = "/settings/audit"): RenderResult {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <AuditPanel />
    </MemoryRouter>,
  );
}

export async function renderWithRows(count: number, url?: string): Promise<void> {
  renderAt(url);
  await waitFor(() => expect(screen.getAllByTestId("audit-row")).toHaveLength(count));
}
