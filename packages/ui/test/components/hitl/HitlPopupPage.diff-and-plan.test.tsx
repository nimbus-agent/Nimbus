import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HitlPopupPage } from "../../../src/components/hitl/HitlPopupPage";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const consentRespond = vi.fn();
vi.mock("../../../src/ipc/client", () => ({
  createIpcClient: () => ({ consentRespond }),
}));

const storeState: {
  pending: Array<{
    requestId: string;
    prompt: string;
    details?: Record<string, unknown>;
    receivedAtMs: number;
    actionType?: string;
    confirmText?: string;
  }>;
  resolve: (id: string, ok: boolean) => void;
} = { pending: [], resolve: vi.fn() };

vi.mock("../../../src/store", () => ({
  useNimbusStore: (sel: (s: typeof storeState) => unknown) => sel(storeState),
}));

beforeEach(() => {
  invoke.mockReset();
  consentRespond.mockReset();
});

describe("HitlPopupPage with a commit diff (D1c)", () => {
  const TEXT = "github/commit acme/api@feat/x";
  const goodDiff = {
    files: [
      {
        path: "a.ts",
        state: "new",
        additions: 1,
        deletions: 0,
        hunks: [
          { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ op: "+", text: "x" }] },
        ],
      },
    ],
    additions: 1,
    deletions: 0,
  };
  const commit = (diff: unknown) => [
    {
      requestId: "c1",
      prompt: "Commit?",
      receivedAtMs: 1,
      actionType: "github.file.commit",
      confirmText: TEXT,
      details: {
        kind: "connector-write",
        service: "github",
        actionType: "github.file.commit",
        target: "acme/api@feat/x",
        summary: "Commit",
        fields: [],
        otherFields: [],
        destination: { service: "github" },
        diff,
      },
    },
  ];

  it("a readable diff is shown and Approve is still gated by the typed text alone", () => {
    storeState.pending = commit(goodDiff);
    render(<HitlPopupPage />);
    expect(screen.getByTestId("connector-write-diff")).toBeInTheDocument();
    const approve = screen.getByRole("button", { name: /Approve/i });
    expect(approve).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: TEXT } });
    expect(approve).toBeEnabled();
  });

  it.each([
    ["github.file.commit", "github/commit acme/api@feat/x"],
    ["gitlab.commit.create", "gitlab/commit acme/api@feat/x"],
  ])("%s with NO diff key keeps Approve disabled even with the exact text typed", (type, text) => {
    const req = commit(goodDiff)[0];
    if (req === undefined) throw new Error("the commit fixture is empty");
    const { diff: _omitted, ...details } = (req as { details: Record<string, unknown> }).details;
    storeState.pending = [{ ...req, actionType: type, confirmText: text, details }];
    render(<HitlPopupPage />);
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: text } });
    expect(screen.getByRole("button", { name: /Approve/i })).toBeDisabled();
  });

  it("a write that carries no diff by design is not held back by the rule", () => {
    const req = commit(goodDiff)[0];
    if (req === undefined) throw new Error("the commit fixture is empty");
    const { diff: _omitted, ...details } = (req as { details: Record<string, unknown> }).details;
    storeState.pending = [{ ...req, actionType: "github.pr.merge", details }];
    render(<HitlPopupPage />);
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: TEXT } });
    expect(screen.getByRole("button", { name: /Approve/i })).toBeEnabled();
  });

  it("a malformed diff keeps Approve disabled even with the exact text typed; Reject still works", async () => {
    storeState.pending = commit({ files: "not a list" });
    consentRespond.mockResolvedValue(undefined);
    render(<HitlPopupPage />);
    expect(screen.getByTestId("connector-write-diff-error")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: TEXT } });
    expect(screen.getByRole("button", { name: /Approve/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Reject/i }));
    await waitFor(() => expect(consentRespond).toHaveBeenCalledWith("c1", false, ""));
  });
});

describe("HitlPopupPage with a plan-bound write (D2)", () => {
  const TEXT = "iac/apply /srv/infra/prod";
  const goodPlan = {
    lines: [
      "Deletes: 0, Replaces: 0, Creates: 1, Updates: 0",
      "End of plan: 1 changes (0 deletes, 0 replaces)",
    ],
    bytes: 90,
    sha256: "c".repeat(64),
  };
  const apply = (type: string, text: string, plan?: unknown) => [
    {
      requestId: "p1",
      prompt: "Apply?",
      receivedAtMs: 1,
      actionType: type,
      confirmText: text,
      details: {
        kind: "connector-write",
        service: "iac",
        actionType: type,
        target: "/srv/infra/prod",
        summary: "Apply",
        fields: [],
        otherFields: [],
        destination: { service: "iac" },
        ...(plan === undefined ? {} : { plan }),
      },
    },
  ];

  it("a readable plan is shown and Approve is gated by the typed text alone", () => {
    storeState.pending = apply("iac.terraform.apply", TEXT, goodPlan);
    render(<HitlPopupPage />);
    expect(screen.getByTestId("connector-write-plan")).toBeInTheDocument();
    const approve = screen.getByRole("button", { name: /Approve/i });
    expect(approve).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: TEXT } });
    expect(approve).toBeEnabled();
  });

  it.each([
    ["iac.terraform.apply", "iac/apply /srv/infra/prod"],
    ["iac.terraform.destroy", "iac/destroy /srv/infra/prod"],
    ["iac.cloudformation.deploy", "iac/deploy prod-stack"],
    ["kubernetes.manifest.apply", "kubernetes/apply prod/shop ConfigMap/cfg"],
  ])("%s with NO plan keeps Approve disabled even with the exact text typed", (type, text) => {
    storeState.pending = apply(type, text);
    render(<HitlPopupPage />);
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: text } });
    expect(screen.getByRole("button", { name: /Approve/i })).toBeDisabled();
  });

  it("a malformed plan keeps Approve disabled even with the exact text typed; Reject still works", async () => {
    storeState.pending = apply("iac.terraform.apply", TEXT, { lines: "nope" });
    consentRespond.mockResolvedValue(undefined);
    render(<HitlPopupPage />);
    expect(screen.getByTestId("connector-write-plan-error")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Type the text above/i), { target: { value: TEXT } });
    expect(screen.getByRole("button", { name: /Approve/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Reject/i }));
    await waitFor(() => expect(consentRespond).toHaveBeenCalledWith("p1", false, ""));
  });

  it.each([
    "iac.terraform.apply",
    "iac.terraform.destroy",
    "iac.cloudformation.deploy",
    "kubernetes.manifest.apply",
  ])("%s with a good plan but NO confirm text is never treated as matched", (type) => {
    const req = apply(type, "x", goodPlan)[0] as Record<string, unknown>;
    const { confirmText: _dropped, ...noConfirm } = req;
    storeState.pending = [noConfirm as never];
    render(<HitlPopupPage />);
    expect(screen.getByRole("button", { name: /Approve/i })).toBeDisabled();
  });

  it("a non-plan write with no confirm text is still approvable (the rule is for plan-bound types only)", () => {
    const req = apply("github.issue.create", "x")[0] as Record<string, unknown>;
    const { confirmText: _dropped, ...noConfirm } = req;
    storeState.pending = [noConfirm as never];
    render(<HitlPopupPage />);
    expect(screen.getByRole("button", { name: /Approve/i })).toBeEnabled();
  });
});
