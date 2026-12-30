import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/ipc/client");

import { IncidentProposals } from "../../../src/components/incidents/IncidentProposals";
import { callMock } from "../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../src/store";

const RECORD = "inc_0123456789abcdef";

const PROPOSAL = {
  id: "prp_0123456789abcdef",
  kind: "rollback",
  toolId: "deploy.rollback",
  input: { revision: 4 },
  evidence: {
    rule: "recent-deploy",
    items: ["deploy 42"],
    blast: {
      service: null,
      environment: "prod",
      dependents: ["web", "api"],
      dependentsTruncated: true,
    },
    // As a gateway of an earlier version sends it.
    confidence: { terms: [{ name: "deploy-before-alert", weight: 2, met: true }], total: 2 },
    ranBefore: true,
    reasons: ["The last deployment of its service before the alert, 5 min before it"],
    dryRun: "would roll back to 4",
    target: "checkout",
  },
  confidence: 40,
  reversibility: "reversible",
  irreversibleReason: "drops the queue",
  status: "proposed",
  expiresAtMs: 0,
};

function reply(over: Record<string, unknown> = {}) {
  callMock.mockResolvedValue({
    recordId: RECORD,
    advisory: false,
    proposals: [PROPOSAL],
    unavailable: [{ kind: "scale", code: "no_target", reason: "nothing to scale" }],
    ...over,
  });
}

beforeEach(() => {
  callMock.mockReset();
  useNimbusStore.setState({ connectionState: "connected" });
});

describe("IncidentProposals", () => {
  it("shows the evidence, what was not proposed, and the command to run", async () => {
    reply();
    render(<IncidentProposals recordId={RECORD} />);
    expect(await screen.findByText("Irreversible: drops the queue")).toBeInTheDocument();
    expect(
      screen.getByText("Blast radius: unknown service (prod); dependents: web, api and more"),
    ).toBeInTheDocument();
    const reasons = screen.getByRole("list", { name: "Reasons" }).querySelectorAll("li");
    expect([...reasons].map((r) => r.textContent)).toEqual([
      "Nimbus ran a rollback of this application here before",
      "The last deployment of its service before the alert, 5 min before it",
      "Timing only, not a proven cause.",
    ]);
    const region = document.body.textContent ?? "";
    expect(region).not.toMatch(/confidence|40|deploy-before-alert/i);
    expect(screen.getByText("Evidence: deploy 42")).toBeInTheDocument();
    expect(screen.getByText("Not proposed (scale): nothing to scale")).toBeInTheDocument();
    expect(
      screen.getByText(`nimbus incident remediate ${RECORD} --pick ${PROPOSAL.id}`),
    ).toBeInTheDocument();
  });

  it("offers no command in advisory mode", async () => {
    reply({ advisory: true });
    render(<IncidentProposals recordId={RECORD} />);
    expect(await screen.findByText(/Advisory mode is on/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
  });

  it("tells how to renew a closed proposal, and says when nothing is affected", async () => {
    const closed = {
      ...PROPOSAL,
      status: "expired",
      evidence: {
        ...PROPOSAL.evidence,
        items: [],
        confidence: null,
        ranBefore: undefined,
        reasons: undefined,
        blast: {
          service: "checkout",
          environment: null,
          dependents: [],
          dependentsTruncated: false,
        },
      },
    };
    reply({ proposals: [closed], unavailable: [] });
    render(<IncidentProposals recordId={RECORD} />);
    expect(await screen.findByText(/This proposal is expired/)).toBeInTheDocument();
    expect(screen.getByText("Blast radius: checkout; dependents: none known")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Reasons" })).toBeNull();
  });

  it("says so when no remediation is proposed", async () => {
    reply({ proposals: [] });
    render(<IncidentProposals recordId={RECORD} />);
    expect(await screen.findByText("No remediation is proposed.")).toBeInTheDocument();
  });

  it("stays loading for a reply about another record", async () => {
    reply({ recordId: "inc_ffffffffffffffff" });
    render(<IncidentProposals recordId={RECORD} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(callMock).toHaveBeenCalled();
    expect(screen.getByText("Loading proposals...")).toBeInTheDocument();
  });

  it("names the terminal command when the proposals cannot be loaded", async () => {
    callMock.mockRejectedValue(new Error("gateway away"));
    render(<IncidentProposals recordId={RECORD} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("gateway away");
    expect(screen.getByRole("alert")).toHaveTextContent(`nimbus incident remediate ${RECORD}`);
  });
});
