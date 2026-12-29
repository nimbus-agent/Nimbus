import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/ipc/client");
const rolePacks = vi.hoisted(() => ({ catalog: null as unknown }));
vi.mock("../../../src/hooks/useRolePacks", () => ({ useRolePacks: () => rolePacks }));

import { callMock, subscribeMock } from "../../../src/ipc/__mocks__/client";
import { ConnectorsPanel } from "../../../src/pages/settings/ConnectorsPanel";
import { useNimbusStore } from "../../../src/store";

const builtin = (id: string, displayName: string, signIn: string) => ({
  kind: "builtin",
  id,
  displayName,
  description: `About ${displayName}`,
  signIn,
});

const CATALOG = {
  agents: [],
  connectors: [
    builtin("slack", "Slack", "browser"),
    builtin("notion", "Notion", "browser"),
    builtin("monday", "monday.com", "token"),
    builtin("jira", "Jira", "atlassian"),
    builtin("github", "GitHub", "terminal"),
    builtin("filesystem", "Local Files", "local"),
    { kind: "extension", id: "@x/notes", serviceId: "ext_notes", name: "Notes" },
    { kind: "user-mcp", id: "mcp_mine", name: "mcp_mine" },
  ],
  suggestedConnectors: [],
};

const GITHUB_ON = { serviceId: "github", healthState: "healthy", enabled: true };

/** The gateway of one test: its status rows can change, and `auth` answers a sign-in. */
function gateway(auth: (params: unknown) => Promise<unknown> = async () => null) {
  const state: { rows: unknown[] | Error } = { rows: [GITHUB_ON] };
  callMock.mockImplementation(async (method: string, params: unknown) => {
    if (method === "connector.auth") return auth(params);
    if (method !== "connector.listStatus") throw new Error(`unexpected ${method}`);
    if (state.rows instanceof Error) throw state.rows;
    return state.rows;
  });
  return state;
}

const authCalls = () => callMock.mock.calls.filter(([m]) => m === "connector.auth");
const opener = () => screen.getByRole("button", { name: "Connect another service" });
const section = () => screen.getByRole("region", { name: "Connect another service" });
const listed = () =>
  within(section())
    .queryAllByRole("button", { name: /^Set up / })
    .map((b) => b.getAttribute("aria-label"));

async function openSection() {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <ConnectorsPanel />
    </MemoryRouter>,
  );
  await screen.findByTestId("connector-row-github");
  await user.click(opener());
  return user;
}

beforeEach(() => {
  localStorage.clear();
  rolePacks.catalog = CATALOG;
  callMock.mockReset();
  subscribeMock.mockReset();
  subscribeMock.mockResolvedValue(() => {});
  useNimbusStore.setState({
    connectorsList: [],
    perServiceInFlight: {},
    highlightService: null,
    browserSignIn: null,
    connectionState: "connected",
  });
});

describe("Settings → Connectors → Connect another service", () => {
  it("lists the built-in services that are not connected and can be signed in to, by name", async () => {
    gateway();
    await openSection();
    expect(listed()).toEqual(["Set up Jira", "Set up monday.com", "Set up Notion", "Set up Slack"]);
    expect(screen.getByLabelText("Search services")).toHaveFocus();
  });

  it("finds a service by name or id, and keeps the open one in view", async () => {
    gateway();
    const user = await openSection();
    const search = screen.getByLabelText("Search services");
    await user.type(search, "MON");
    expect(listed()).toEqual(["Set up monday.com"]);
    await user.click(screen.getByRole("button", { name: "Set up monday.com" }));
    await user.type(screen.getByLabelText("monday.com API token"), "tok");
    await user.clear(search);
    await user.type(search, "zzz");
    expect(screen.getByLabelText("monday.com API token")).toHaveValue("tok");
    await user.click(screen.getByRole("button", { name: "Set up monday.com" }));
    expect(listed()).toEqual([]);
    expect(screen.getByText("No service matches.")).toBeInTheDocument();
  });

  it("signs in to monday.com with its token, and says at once that it worked", async () => {
    gateway();
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up monday.com" }));
    await user.type(screen.getByLabelText("monday.com API token"), "tok-9");
    await user.click(screen.getByRole("button", { name: "Connect monday.com" }));
    expect(await screen.findByText(/Signed in\. Nimbus reads it at its next sync/)).toBeVisible();
    expect(authCalls()).toEqual([
      ["connector.auth", { service: "monday", personalAccessToken: "tok-9" }],
    ]);
    expect(screen.queryByLabelText("monday.com API token")).toBeNull();
  });

  it("offers the Atlassian form and, for the rest, the command without promising a sign-in", async () => {
    const state = gateway();
    state.rows = [{ serviceId: "github", healthState: "not_configured" }];
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Jira" }));
    expect(screen.getByLabelText("Jira site URL")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set up GitHub" }));
    expect(screen.queryByLabelText("Jira site URL")).toBeNull();
    expect(screen.getByText("nimbus connector auth github")).toBeInTheDocument();
    expect(screen.getByText(/or says what to set up instead/)).toBeInTheDocument();
  });

  it("runs one browser sign-in at a time, also after the section was closed", async () => {
    let finish: () => void = () => {};
    gateway(() => new Promise((resolve) => (finish = () => resolve(null))));
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    await user.click(screen.getByRole("button", { name: "Sign in to Slack" }));
    expect(screen.getByText("Finish signing in to Slack in your browser.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(opener()).toHaveFocus();
    await user.click(opener());
    await user.click(screen.getByRole("button", { name: "Set up Notion" }));
    expect(screen.getByRole("button", { name: "Sign in to Notion" })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sign in to Notion" })).toBeEnabled(),
    );
    expect(authCalls()).toEqual([["connector.auth", { service: "slack" }]]);
  });

  it("an abandoned sign-in can be let go, also from another service, and its end changes nothing", async () => {
    const ends: Array<(e: Error) => void> = [];
    gateway(() => new Promise((_resolve, reject) => ends.push(reject)));
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    await user.click(screen.getByRole("button", { name: "Sign in to Slack" }));
    await user.click(screen.getByRole("button", { name: "Set up Notion" }));
    expect(screen.getByText("Slack is waiting for you in the browser.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop waiting for Slack" }));
    await user.click(screen.getByRole("button", { name: "Sign in to Notion" }));
    await act(async () => ends[0]?.(new Error("OAuth authorization did not complete: timeout")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Finish signing in to Notion in your browser.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to Notion" })).toBeDisabled();
  });

  it("a sign-in that was stopped and still finished is taken as signed in", async () => {
    let finish: () => void = () => {};
    gateway(() => new Promise((resolve) => (finish = () => resolve(null))));
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    await user.click(screen.getByRole("button", { name: "Sign in to Slack" }));
    await user.click(screen.getByRole("button", { name: "Stop waiting for Slack" }));
    expect(screen.getByRole("button", { name: "Sign in to Slack" })).toBeEnabled();
    await act(async () => finish());
    expect(await screen.findByText(/Signed in\. Nimbus reads it at its next sync/)).toBeVisible();
  });

  it("shows why a sign-in failed, and it can be tried again", async () => {
    gateway(async () => {
      throw new Error("ERR_OAUTH_DENIED: the provider said no");
    });
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    await user.click(screen.getByRole("button", { name: "Sign in to Slack" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("the provider said no");
    expect(screen.getByRole("button", { name: "Sign in to Slack" })).toBeEnabled();
  });

  it("names a service that became connected and takes it off the list", async () => {
    const state = gateway();
    const user = await openSection();
    expect(within(section()).getByRole("status")).toBeEmptyDOMElement();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    state.rows = [GITHUB_ON, { serviceId: "slack", healthState: "healthy", enabled: true }];
    await user.click(screen.getByRole("button", { name: "Sign in to Slack" }));
    const message = within(section()).getByRole("status");
    await waitFor(() => expect(message).toHaveTextContent("Slack is connected."));
    expect(message).toHaveFocus();
    expect(listed()).not.toContain("Set up Slack");
  });

  it("claims nothing before the gateway has said what is connected", async () => {
    const state = gateway();
    state.rows = new Error("busy");
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ConnectorsPanel />
      </MemoryRouter>,
    );
    await user.click(opener());
    expect(listed()).toEqual([]);
    expect(within(section()).getByText(/not said yet which services/)).toBeInTheDocument();
  });

  it("cannot be opened, or sign in, while the gateway is away", async () => {
    gateway();
    const user = await openSection();
    await user.click(screen.getByRole("button", { name: "Set up Slack" }));
    act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
    expect(screen.getByRole("button", { name: "Sign in to Slack" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(opener()).toBeDisabled();
  });
});
