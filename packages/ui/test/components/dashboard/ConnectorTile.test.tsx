import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConnectorTile } from "../../../src/components/dashboard/ConnectorTile";
import type { ConnectorHealth, ConnectorStatus } from "../../../src/ipc/types";

describe("ConnectorTile", () => {
  it("shows the connector name and last-sync relative time", () => {
    const c: ConnectorStatus = {
      name: "drive",
      health: "healthy",
      lastSyncAt: new Date(Date.now() - 120_000).toISOString(),
    };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByText(/Google Drive/)).toBeInTheDocument();
    expect(screen.getByText(/m ago/)).toBeInTheDocument();
  });

  it("renders degradation reason for degraded state", () => {
    const c: ConnectorStatus = {
      name: "slack",
      health: "rate_limited",
      degradationReason: "rate-limited by upstream",
    };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByText(/rate-limited/i)).toBeInTheDocument();
  });

  it("shows why a paused connector is paused (the migration's last_error)", () => {
    const c: ConnectorStatus = {
      name: "readwise",
      health: "paused",
      lastError: "Moving to the signed Readwise extension: approve it in Marketplace",
    };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByTestId("connector-reason")).toHaveTextContent(/signed Readwise extension/);
  });

  it("shows no reason line for a paused connector with no lastError", () => {
    render(<ConnectorTile status={{ name: "readwise", health: "paused" }} highlighted={false} />);
    expect(screen.queryByTestId("connector-reason")).toBeNull();
  });

  it("shows 'not synced yet' when lastSyncAt is missing", () => {
    const c: ConnectorStatus = { name: "gmail", health: "healthy" };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByText(/not synced yet/i)).toBeInTheDocument();
  });

  it("applies a highlight ring when highlighted=true", () => {
    const c: ConnectorStatus = { name: "notion", health: "healthy" };
    const { container } = render(<ConnectorTile status={c} highlighted={true} />);
    const el = container.querySelector('[data-connector="notion"]');
    expect(el?.className).toMatch(/ring/);
  });

  it.each<[ConnectorHealth, string]>([
    ["error", "color-error"],
    ["unauthenticated", "color-error"],
    ["paused", "color-fg-muted"],
    ["not_configured", "color-fg-muted"],
  ])("dot colour for '%s' health maps to CSS var containing %s", (health, expectedClass) => {
    const c: ConnectorStatus = { name: "github", health };
    const { container } = render(<ConnectorTile status={c} highlighted={false} />);
    const dot = container.querySelector('[aria-hidden="true"]');
    expect(dot?.className).toMatch(new RegExp(expectedClass));
  });

  it("renders a 'Not configured' label for not_configured, NOT green and NOT the error colour", () => {
    const c: ConnectorStatus = { name: "jira", health: "not_configured" };
    const { container } = render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByText("Not configured")).toBeInTheDocument();
    const dot = container.querySelector('[aria-hidden="true"]');
    expect(dot?.className).not.toMatch(/color-ok/);
    expect(dot?.className).not.toMatch(/color-error/);
  });

  it("does not render the 'not synced yet' placeholder when not_configured — the label replaces it", () => {
    const c: ConnectorStatus = { name: "jira", health: "not_configured" };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.queryByText(/not synced yet/i)).not.toBeInTheDocument();
  });

  it("falls back to the raw name for unknown connector identifiers", () => {
    const c: ConnectorStatus = { name: "my-custom-connector", health: "healthy" };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByText("my-custom-connector")).toBeInTheDocument();
  });
});

describe("ConnectorTile: lastError is shown only for a paused or rate-limited connector", () => {
  it("shows why a rate-limited connector waits", () => {
    const c: ConnectorStatus = {
      name: "jira",
      health: "rate_limited",
      lastError: "today's calls are used up",
    };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.getByTestId("connector-reason")).toHaveTextContent("today's calls are used up");
  });

  it("hides lastError on a connector in any other state", () => {
    const c: ConnectorStatus = { name: "github", health: "error", lastError: "HTTP 500 from host" };
    render(<ConnectorTile status={c} highlighted={false} />);
    expect(screen.queryByTestId("connector-reason")).toBeNull();
    expect(screen.queryByText(/HTTP 500/)).toBeNull();
  });
});
