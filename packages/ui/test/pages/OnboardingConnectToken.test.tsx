import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

import { callMock } from "../../src/ipc/__mocks__/client";
import { Connect } from "../../src/pages/onboarding/Connect";
import { useNimbusStore } from "../../src/store";

const CATALOG = {
  agents: [],
  connectors: [
    {
      kind: "builtin",
      id: "monday",
      displayName: "monday.com",
      description: "Work boards",
      signIn: "token",
    },
  ],
  suggestedConnectors: ["monday"],
};

function gateway(auth: () => Promise<unknown>) {
  callMock.mockImplementation(async (method: string) => {
    if (method === "catalog.list") return CATALOG;
    if (method === "connector.listStatus") return [];
    if (method === "connector.auth") return auth();
    throw new Error(`unexpected ${method}`);
  });
}

const renderAt = () =>
  render(
    <MemoryRouter>
      <Connect />
    </MemoryRouter>,
  );

describe("Onboarding → Connect with a personal token", () => {
  beforeEach(() => {
    callMock.mockReset();
    useNimbusStore.getState().resetOnboarding();
  });

  it("warns what the token can do, sends it once and clears it", async () => {
    gateway(async () => null);
    renderAt();
    const token = (await screen.findByLabelText("monday.com API token")) as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(screen.getByText(/can do everything its user can/)).toBeTruthy();
    fireEvent.change(token, { target: { value: " tok-9 " } });
    fireEvent.click(screen.getByRole("button", { name: "Connect monday.com" }));
    await waitFor(() =>
      expect(callMock.mock.calls.filter(([m]) => m === "connector.auth")).toEqual([
        ["connector.auth", { service: "monday", personalAccessToken: "tok-9" }],
      ]),
    );
    await waitFor(() => expect(token.value).toBe(""));
  });

  it("clears the token and shows the reason when the gateway refuses it", async () => {
    gateway(async () => {
      throw new Error("ERR_X: refused");
    });
    renderAt();
    const token = (await screen.findByLabelText("monday.com API token")) as HTMLInputElement;
    fireEvent.change(token, { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect monday.com" }));
    expect(await screen.findByText("refused")).toBeTruthy();
    expect(token.value).toBe("");
  });
});
