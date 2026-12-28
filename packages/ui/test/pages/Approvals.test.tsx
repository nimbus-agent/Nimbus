import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  replies: new Map<string, unknown>(),
  errors: new Map<string, string>(),
  refetch: vi.fn(),
  notify: [] as ((p: unknown) => void)[],
  queries: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../../src/hooks/useIpcQuery", () => ({
  useIpcQuery: (method: string) => {
    h.queries.push(method);
    return {
      data: h.replies.get(method) ?? null,
      error: h.errors.get(method) ?? null,
      isLoading: false,
      refetch: h.refetch,
    };
  },
}));
vi.mock("../../src/hooks/useIpcSubscription", () => ({
  useIpcSubscription: (_event: string, handler: (p: unknown) => void) => {
    h.notify.push(handler);
  },
}));

import { useApprovalsWaiting } from "../../src/hooks/useApprovals";
import { Approvals } from "../../src/pages/Approvals";
import { ApprovalsProvider } from "../../src/providers/ApprovalsProvider";

const ID = "cap_0123456789abcdef0123456789abcdef";
const OTHER = "cap_fedcba9876543210fedcba9876543210";
const proposal = {
  id: ID,
  actionType: "github.pr.merge",
  wave: 2,
  typedConfirm: false,
  label: "claude\u202ecode",
  labelSource: "declared",
  summary: "merge it",
  createdAt: Date.now(),
  expiresAt: Date.now() + 7_200_000,
};
const detail = { ...proposal, state: "proposed", inputLines: ["{", '  "number": 7', "}"] };

function ui(path = `/approvals?id=${ID}`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ApprovalsProvider>
        <Waiting />
        <Approvals />
      </ApprovalsProvider>
    </MemoryRouter>,
  );
}

/** What the sidebar shows beside the page. */
function Waiting() {
  return <span data-testid="waiting">{useApprovalsWaiting() ?? "unknown"}</span>;
}

beforeEach(() => {
  h.invoke.mockReset();
  h.refetch.mockReset();
  h.errors.clear();
  h.notify = [];
  h.queries = [];
  h.replies.clear();
  h.replies.set("approvals.list", { proposals: [proposal] });
  h.replies.set("approvals.get", detail);
});

async function approveAnd(): Promise<string> {
  await userEvent.click(screen.getByRole("button", { name: "Approve…" }));
  return (await screen.findByRole("status")).textContent ?? "";
}

describe("Approvals", () => {
  it("shares one list with the sidebar's count, and needs its provider", () => {
    ui("/approvals");
    expect(h.queries).toEqual(["approvals.list"]);
    expect(screen.getByTestId("waiting")).toHaveTextContent("1");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<Waiting />)).toThrow(/ApprovalsProvider/);
    vi.restoreAllMocks();
  });

  it("lists what waits and says so when nothing does", () => {
    const { unmount } = ui("/approvals");
    expect(screen.getByRole("link", { name: /github\.pr\.merge/ })).toHaveAttribute(
      "href",
      `/approvals?id=${ID}`,
    );
    unmount();
    h.replies.set("approvals.list", { proposals: [] });
    ui("/approvals");
    expect(screen.getByText("No agent is waiting for you.")).toBeInTheDocument();
  });

  it("shows the whole input, the unverified name with hidden characters visible, and the limit", () => {
    ui();
    expect(screen.getByTestId("proposal-input").textContent).toBe('{\n  "number": 7\n}');
    expect(screen.getByText(/not verified, the name it gave/).textContent).not.toContain("\u202e");
    expect(screen.getByText(/could imitate this app/)).toBeInTheDocument();
  });

  it("asks the shell with the id only, and never calls approvals.approve itself", async () => {
    h.invoke.mockResolvedValue({
      outcome: "settled",
      result: { state: "executed", outcomeRef: "https://example.test/7" },
    });
    ui();
    expect(await approveAnd()).toBe("Done: https://example.test/7");
    expect(h.invoke.mock.calls).toEqual([["approve_proposal", { id: ID }]]);
    expect(h.refetch).toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /example\.test/ })).toBeNull();
  });

  it.each([
    [{ outcome: "cancelled" }, /Nothing was run/],
    [{ outcome: "unknown" }, /may have run/],
    [
      { outcome: "settled", result: { state: "rejected", reason: "no" } },
      /Not done \(rejected\): no/,
    ],
  ])("says how it ended: %j", async (answer, text) => {
    h.invoke.mockResolvedValue(answer);
    ui();
    expect(await approveAnd()).toMatch(text);
  });

  it.each([
    ["ERR_APPROVE_WAIT:9", /in 9 seconds/],
    ["ERR_APPROVE_TOO_LONG", /in a terminal/],
    ["ERR_APPROVE_BUSY", /Another approval is open/],
    ["ERR_APPROVE_RUNNING", /not finished yet/],
    ["ERR_APPROVE_CONNECTION_CHANGED", /Nothing was sent/],
    ['{"code":-32000,"message":"refused by the gateway"}', /refused by the gateway/],
  ])("explains a refusal: %s", async (code, text) => {
    h.invoke.mockRejectedValue(code);
    ui();
    expect(await approveAnd()).toMatch(text);
  });

  it("says that an approved action still runs, holds the next approval, and keeps its end", async () => {
    const other = { ...proposal, id: OTHER, actionType: "jira.issue.create" };
    h.replies.set("approvals.list", { proposals: [proposal, other] });
    const first = Promise.withResolvers<unknown>();
    h.invoke.mockReturnValueOnce(first.promise);
    ui();
    await userEvent.click(screen.getByRole("button", { name: "Approve…" }));
    expect(screen.getByTestId("last-approval")).toHaveTextContent(
      /^github\.pr\.merge: not finished yet/,
    );
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();

    h.replies.set("approvals.get", { ...detail, ...other });
    await userEvent.click(screen.getByRole("link", { name: /jira\.issue\.create/ }));
    expect(screen.getByTestId("last-approval")).toHaveTextContent(/^github\.pr\.merge/);
    expect(screen.getByRole("button", { name: "Approve…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();

    first.resolve({ outcome: "settled", result: { state: "executed", outcomeRef: "PR 7" } });
    await waitFor(() =>
      expect(screen.getByTestId("last-approval")).toHaveTextContent("github.pr.merge: Done: PR 7"),
    );
    h.invoke.mockResolvedValueOnce({ outcome: "cancelled" });
    expect(await approveAnd()).toBe("Cancelled. Nothing was run.");
    expect(screen.queryByTestId("last-approval")).toBeNull();
    expect(h.invoke.mock.calls.map((c) => c[1])).toEqual([{ id: ID }, { id: OTHER }]);
  });

  it("keeps how it ended in view while its proposal loads again, and when that fails", async () => {
    const other = { ...proposal, id: OTHER, actionType: "jira.issue.create" };
    h.replies.set("approvals.list", { proposals: [proposal, other] });
    h.invoke.mockResolvedValue({ outcome: "unknown" });
    ui();
    expect(await approveAnd()).toMatch(/may have run/);

    h.replies.set("approvals.get", { ...detail, ...other });
    await userEvent.click(screen.getByRole("link", { name: /jira\.issue\.create/ }));
    // The action may still run after a lost connection, but nothing can say when it ends.
    expect(screen.getByRole("button", { name: "Approve…" })).toBeEnabled();

    h.replies.delete("approvals.get");
    await userEvent.click(screen.getByRole("link", { name: /github\.pr\.merge/ }));
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/may have run/);

    await userEvent.click(screen.getByRole("link", { name: /jira\.issue\.create/ }));
    expect(screen.queryByRole("status")).toBeNull();
    h.errors.set("approvals.get", "gone");
    await userEvent.click(screen.getByRole("link", { name: /github\.pr\.merge/ }));
    expect(screen.getByText(/Could not load this proposal: gone/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/may have run/);
  });

  it("asks the shell once for two approvals in the same moment", async () => {
    h.invoke.mockReturnValue(new Promise(() => undefined));
    ui();
    const button = screen.getByRole("button", { name: "Approve…" });
    act(() => {
      button.click();
      button.click();
    });
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it("declines from the page", async () => {
    h.invoke.mockResolvedValue({});
    ui();
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect((await screen.findByRole("status")).textContent).toBe("Declined. Nothing was run.");
    expect(h.invoke).toHaveBeenCalledWith("rpc_call", {
      method: "approvals.decline",
      params: { id: ID },
    });
  });

  it("offers no buttons once the proposal is settled, and warns of a typed confirmation before", () => {
    h.replies.set("approvals.get", { ...detail, typedConfirm: true });
    const { unmount } = ui();
    expect(screen.getByText(/asked to type a confirmation/)).toBeInTheDocument();
    unmount();
    h.replies.set("approvals.get", { ...detail, state: "executed" });
    ui();
    expect(screen.queryByRole("button", { name: "Approve…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("refreshes when the gateway says the queue changed, and only then", async () => {
    ui("/approvals");
    h.notify[0]?.({ method: "connector.healthChanged" });
    expect(h.refetch).not.toHaveBeenCalled();
    h.notify[0]?.({ method: "approvals.changed" });
    await waitFor(() => expect(h.refetch).toHaveBeenCalled());
  });

  it("says when loading failed", () => {
    h.replies.clear();
    h.errors.set("approvals.list", "boom");
    h.errors.set("approvals.get", "gone");
    ui();
    expect(screen.getByText(/Could not load the proposals: boom/)).toBeInTheDocument();
    expect(screen.getByText(/Could not load this proposal: gone/)).toBeInTheDocument();
  });
});
