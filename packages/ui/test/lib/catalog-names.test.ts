import { describe, expect, it } from "vitest";
import { agentNames, byDisplayName, connectorNames } from "../../src/lib/catalog-names";

// Shaped like the gateway's `catalog.list`: a built-in row carries `displayName`, an extension and
// an owner-added MCP server carry `name`.
const CATALOG = {
  agents: [{ name: "standup", displayName: "Standup", visible: true }],
  connectors: [
    { kind: "builtin", id: "google_drive", displayName: "Google Drive", category: "storage" },
    { kind: "extension", id: "@acme/notes", serviceId: "ext_notes", name: "Acme Notes" },
    { kind: "user-mcp", id: "mcp_wiki", name: "mcp_wiki" },
  ],
};

describe("connectorNames", () => {
  it("names a built-in connector as the catalog does", () => {
    expect(connectorNames(CATALOG).get("google_drive")).toBe("Google Drive");
  });

  it("keeps an extension's id beside the name its author chose", () => {
    const names = connectorNames(CATALOG);
    expect(names.get("ext_notes")).toBe("Acme Notes (ext_notes)");
    expect(names.get("@acme/notes")).toBe("Acme Notes (@acme/notes)");
  });

  it("shows an owner-added MCP server, whose name is its id, once", () => {
    expect(connectorNames(CATALOG).get("mcp_wiki")).toBe("mcp_wiki");
  });

  it("leaves out a row without a name or an id", () => {
    const connectors = [
      null,
      "google_drive",
      { id: "slack" },
      { id: "gmail", displayName: 7 },
      { id: 7, displayName: "Seven" },
      { id: "@acme/new", serviceId: null, name: "Not approved yet" },
      { id: "@acme/broken", serviceId: "ext_broken", name: null },
    ];
    expect([...connectorNames({ connectors })]).toEqual([
      ["@acme/new", "Not approved yet (@acme/new)"],
    ]);
  });
});

describe("agentNames", () => {
  it("names an agent by the name it runs under, which stands in for a missing display name", () => {
    const agents = [...CATALOG.agents, { name: "why" }, { displayName: "Nameless" }];
    expect([...agentNames({ agents })]).toEqual([
      ["standup", "Standup"],
      ["why", "why"],
    ]);
  });
});

describe.each([
  ["agentNames", agentNames],
  ["connectorNames", connectorNames],
])("%s", (_name, namesOf) => {
  it.each([null, undefined, [], "catalog", {}, { agents: "none", connectors: "none" }])(
    "is empty for an answer that is not a catalog: %j",
    (answer) => {
      expect(namesOf(answer).size).toBe(0);
    },
  );
});

describe("byDisplayName", () => {
  const names = new Map([
    ["teams", "Microsoft Teams"],
    ["github", "GitHub"],
    ["blame", "Git Blame"],
  ]);

  it("orders the rows by the name shown, not by the id", () => {
    const rows = [{ id: "blame" }, { id: "github" }, { id: "slack" }, { id: "teams" }];
    expect(byDisplayName(rows, (r) => r.id, names).map((r) => r.name)).toEqual([
      "Git Blame",
      "GitHub",
      "Microsoft Teams",
      "slack",
    ]);
  });

  it("gives each row back with its name, and leaves the caller's array alone", () => {
    const rows = [{ id: "teams" }, { id: "github" }];
    const [first] = byDisplayName(rows, (r) => r.id, names);
    expect(first?.row).toBe(rows[1]);
    expect(rows.map((r) => r.id)).toEqual(["teams", "github"]);
  });
});
