import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/ipc/client");

import { RegistryBrowse } from "../../../src/components/registry/RegistryBrowse";
import { callMock } from "../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../src/store";

const HIT = {
  registry: "acme",
  id: "com.acme.tool",
  name: "Tool",
  publisherId: "acme",
  latestStable: null,
  latestBeta: "0.1.0",
  blocked: true,
  verifiedPublisher: null,
  quality: null,
};

const INFO = {
  registry: "acme",
  id: "com.acme.tool",
  publisherId: "acme",
  publisherFingerprint: "ab".repeat(16),
  reportUrl: null,
  provenance: null,
  license: null,
  evidence: {
    baseline: { text: "no baseline" },
    tested: { text: "not tested" },
    history: { text: "one version" },
    checked: { text: "no checks published" },
  },
  evidenceFor: { version: "0.1.0", channel: "beta" },
  verifiedPublisher: null,
  versions: [],
};

function stub(search: unknown, info?: unknown) {
  callMock.mockImplementation(async (method: string) => {
    const r = method === "registry.search" ? search : info;
    if (method === "registry.list") return { registries: [] };
    if (r instanceof Error) throw r;
    return r;
  });
}

async function search() {
  render(<RegistryBrowse offline={false} />);
  await userEvent.type(screen.getByLabelText("Search registries"), "tool");
  await userEvent.click(screen.getByRole("button", { name: "Search" }));
}

async function open() {
  await userEvent.click(await screen.findByRole("button", { name: /^Show com\.acme\.tool/ }));
}

beforeEach(() => {
  callMock.mockReset();
  useNimbusStore.setState({ connectionState: "connected" });
});

describe("RegistryBrowse: replies", () => {
  it("reports a failed search and one it cannot read", async () => {
    stub(new Error("registry down"));
    await search();
    expect(await screen.findByText("registry down")).toBeInTheDocument();
    stub({ nonsense: true });
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(
      await screen.findByText("The registry search returned an unexpected reply."),
    ).toBeInTheDocument();
  });

  it("says when nothing matches and when the air gap skipped the official registry", async () => {
    stub({ results: [], errors: [], builtinSkippedForAirGap: true });
    await search();
    expect(await screen.findByText("No extension matches.")).toBeInTheDocument();
    expect(screen.getByText(/Air gap is on/)).toBeInTheDocument();
  });

  it("reports a failed lookup and one it cannot read", async () => {
    stub({ results: [HIT], errors: [] }, new Error("no index"));
    await search();
    await open();
    expect(await screen.findByText("no index")).toBeInTheDocument();
    stub({ results: [HIT], errors: [] }, { nonsense: true });
    await open();
    expect(
      await screen.findByText("The registry returned an unexpected reply."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("registry-tile")).toBeNull();
  });

  it("states what an unverified, unscored extension does not have", async () => {
    stub({ results: [HIT], errors: [] }, INFO);
    await search();
    expect(await screen.findByText("blocked")).toBeInTheDocument();
    expect(screen.getByText("com.acme.tool 0.1.0")).toBeInTheDocument();
    await open();
    const tile = await screen.findByTestId("registry-tile");
    expect(tile).toHaveTextContent("Score: not scored");
    expect(tile).toHaveTextContent("License: not declared");
    expect(tile).toHaveTextContent("Declared network: none");
    expect(tile).not.toHaveTextContent("Verified publisher");
    expect(screen.queryByTestId("registry-funding")).toBeNull();
    expect(screen.queryByTestId("registry-blocked")).toBeNull();
  });
});
