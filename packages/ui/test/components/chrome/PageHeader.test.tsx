import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const { storeState } = vi.hoisted(() => ({
  storeState: {
    aggregateHealth: "normal" as "normal" | "amber" | "red",
    active: null as string | null,
    redConnectors: 0,
    amberConnectors: 0,
  },
}));

vi.mock("../../../src/store", () => ({
  useNimbusStore: (sel: (s: typeof storeState) => unknown) => sel(storeState),
}));

import { PageHeader } from "../../../src/components/chrome/PageHeader";

describe("PageHeader", () => {
  it("renders the title and profile name", () => {
    render(<PageHeader title="Dashboard" profile="work" />);
    expect(screen.getByRole("heading", { level: 1, name: /Dashboard/ })).toBeInTheDocument();
    expect(screen.getByText(/work/)).toBeInTheDocument();
  });

  it("shows 'all healthy' when aggregate is normal", () => {
    render(<PageHeader title="Dashboard" profile="work" />);
    expect(screen.getByText(/all healthy/i)).toBeInTheDocument();
  });

  it("falls back to 'default' profile when prop is absent and no named profile is active", () => {
    storeState.active = null;
    render(<PageHeader title="Dashboard" />);
    expect(screen.getByText(/default/)).toBeInTheDocument();
  });

  // 2026-12-12 Windows smoke pass: after a switch to "smoketest" the pill still said "default".
  it("shows the gateway's active profile when no prop names one", () => {
    storeState.active = "smoketest";
    render(<PageHeader title="Dashboard" />);
    expect(screen.getByText(/smoketest/)).toBeInTheDocument();
    expect(screen.queryByText(/default/)).toBeNull();
    storeState.active = null;
  });
});
