import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

import { SignInBody } from "../../src/components/connectors/SignInBody";
import { callMock } from "../../src/ipc/__mocks__/client";

const SERVICE = {
  id: "azure_devops",
  displayName: "Azure DevOps",
  description: "Tickets",
  signIn: "token",
} as const;

function fill() {
  const org = screen.getByLabelText("Azure DevOps organization") as HTMLInputElement;
  const token = screen.getByLabelText("Azure DevOps API token") as HTMLInputElement;
  const button = screen.getByRole("button", { name: "Connect Azure DevOps" }) as HTMLButtonElement;
  return { org, token, button };
}

describe("Connect Azure DevOps", () => {
  beforeEach(() => {
    callMock.mockReset();
  });

  it("asks for the organization and the token, sends both once and clears both", async () => {
    callMock.mockResolvedValue(null);
    const connected = vi.fn();
    render(<SignInBody service={SERVICE} onConnected={connected} />);
    const { org, token, button } = fill();
    expect([org.type, token.type]).toEqual(["text", "password"]);
    expect(screen.getByText(/Work Items \(Read\)/)).toBeTruthy();
    fireEvent.change(token, { target: { value: "tok" } });
    expect(button.disabled).toBe(true);
    fireEvent.change(org, { target: { value: " acme " } });
    fireEvent.click(button);
    await waitFor(() => expect(connected).toHaveBeenCalledOnce());
    expect(callMock.mock.calls).toEqual([
      ["connector.auth", { service: "azure_devops", org: "acme", personalAccessToken: "tok" }],
    ]);
    expect([org.value, token.value]).toEqual(["", ""]);
  });

  it("shows what the token cannot do before it goes on", async () => {
    callMock.mockResolvedValue({ ok: true, note: "Nimbus could not read pull requests." });
    const connected = vi.fn();
    render(<SignInBody service={SERVICE} onConnected={connected} />);
    const { org, token, button } = fill();
    fireEvent.change(org, { target: { value: "acme" } });
    fireEvent.change(token, { target: { value: "tok" } });
    fireEvent.click(button);
    expect(await screen.findByText(/connected.*could not read pull requests/)).toBeTruthy();
    expect(connected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(connected).toHaveBeenCalledOnce();
  });

  it("clears both and shows the reason when the gateway refuses", async () => {
    callMock.mockRejectedValue(new Error("ERR_X: refused"));
    render(<SignInBody service={SERVICE} onConnected={() => {}} />);
    const { org, token, button } = fill();
    fireEvent.change(org, { target: { value: "acme" } });
    fireEvent.change(token, { target: { value: "tok" } });
    fireEvent.click(button);
    expect(await screen.findByText("refused")).toBeTruthy();
    expect([org.value, token.value]).toEqual(["", ""]);
  });
});
