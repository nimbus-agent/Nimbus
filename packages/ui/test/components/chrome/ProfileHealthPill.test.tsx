import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProfileHealthPill } from "../../../src/components/chrome/ProfileHealthPill";

describe("ProfileHealthPill", () => {
  it("shows 'all healthy' for normal health", () => {
    render(<ProfileHealthPill profile="work" aggregateHealth="normal" />);
    expect(screen.getByText("all healthy")).toBeInTheDocument();
    expect(screen.getByText("work")).toBeInTheDocument();
  });

  it("shows 'degraded' for amber health", () => {
    render(<ProfileHealthPill profile="personal" aggregateHealth="amber" />);
    expect(screen.getByText("degraded")).toBeInTheDocument();
  });

  // 2026-12-12 Windows smoke pass: "unavailable" with the gateway up and three Google
  // connectors needing a sign-in. Red is connector health, so the pill counts them.
  it("names how many connectors need attention for red health, never 'unavailable'", () => {
    const { rerender } = render(
      <ProfileHealthPill profile="work" aggregateHealth="red" redConnectors={3} />,
    );
    expect(screen.getByText("3 connectors need attention")).toBeInTheDocument();
    rerender(<ProfileHealthPill profile="work" aggregateHealth="red" redConnectors={1} />);
    expect(screen.getByText("1 connector needs attention")).toBeInTheDocument();
    rerender(<ProfileHealthPill profile="work" aggregateHealth="red" />);
    expect(screen.getByText("needs attention")).toBeInTheDocument();
    expect(screen.queryByText("unavailable")).toBeNull();
  });

  it("counts degraded connectors for amber health", () => {
    render(<ProfileHealthPill profile="work" aggregateHealth="amber" amberConnectors={2} />);
    expect(screen.getByText("2 connectors degraded")).toBeInTheDocument();
  });
});
