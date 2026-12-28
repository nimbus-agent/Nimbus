import { render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const emit = vi.hoisted(() => vi.fn(async (_event: string, _payload: unknown) => undefined));
const answer = vi.hoisted((): { data: unknown } => ({ data: null }));
vi.mock("@tauri-apps/api/event", () => ({ emit, listen: async () => () => undefined }));
vi.mock("../../src/hooks/useIpcQuery", () => ({
  useIpcQuery: () => ({ data: answer.data, error: null, refetch: () => undefined }),
}));

import { ApprovalsProvider } from "../../src/providers/ApprovalsProvider";

it("tells the tray how many proposals wait, again only when the number changes", async () => {
  const view = render(<ApprovalsProvider>x</ApprovalsProvider>);
  await waitFor(() => expect(emit).toHaveBeenCalledWith("tray://approvals-waiting", 0));
  answer.data = { proposals: [{ id: "a" }, { id: "b" }] };
  view.rerender(<ApprovalsProvider>x</ApprovalsProvider>);
  await waitFor(() => expect(emit).toHaveBeenLastCalledWith("tray://approvals-waiting", 2));
  view.rerender(<ApprovalsProvider>y</ApprovalsProvider>);
  expect(emit).toHaveBeenCalledTimes(2);
});
