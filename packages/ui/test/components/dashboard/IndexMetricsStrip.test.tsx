import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IndexMetricsStrip } from "../../../src/components/dashboard/IndexMetricsStrip";

const hookState = { data: null as unknown, error: null as string | null, isLoading: false };

vi.mock("../../../src/hooks/useIpcQuery", () => ({
  useIpcQuery: () => hookState,
}));

describe("IndexMetricsStrip", () => {
  it("renders 4 metric tiles from the gateway's index.metrics field names", () => {
    // The gateway's real payload carries more fields; the strip reads four of them.
    hookState.data = {
      totalItems: 124_387,
      embeddingCoveragePercent: 83,
      queryLatencyP50Ms: 3,
      queryLatencyP95Ms: 42,
      queryLatencyP99Ms: 90,
      indexSizeBytes: 2_147_483_648,
      itemCountByService: { github: 124_387 },
    };
    render(<IndexMetricsStrip />);
    expect(screen.getByText("124,387")).toBeInTheDocument();
    expect(screen.getByText("83%")).toBeInTheDocument();
    expect(screen.getByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("2.0 GB")).toBeInTheDocument();
  });

  it("renders em-dashes when no data and error is present", () => {
    hookState.data = null;
    hookState.error = "boom";
    render(<IndexMetricsStrip />);
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(4);
  });

  it("shows a dash for a field the gateway did not send instead of crashing", () => {
    hookState.error = null;
    hookState.data = {
      itemsTotal: 5,
      embeddingCoveragePct: 1,
      queryP95Ms: 2,
      indexSizeBytes: 1024,
    };
    render(<IndexMetricsStrip />);
    expect(screen.getByText("1.0 KB")).toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(3);
  });
});
