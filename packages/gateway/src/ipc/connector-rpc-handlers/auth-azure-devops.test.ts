import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { freshProjectBuilds } from "../../connectors/azure-devops/build-cursor.ts";
import { encodeCursor, freshCursor } from "../../connectors/azure-devops/cursor.ts";
import { freshProjectPrs } from "../../connectors/azure-devops/pr-cursor.ts";
import { signInPage } from "../../connectors/azure-devops/testing/fake-azure-devops.ts";
import type { AdoFetch } from "../../connectors/azure-devops-sync.ts";
import { createStubVault } from "../../connectors/connector-sync-test-helpers.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { listWorkSnapshot, replaceWorkSnapshotRows } from "../../index/work-snapshot-store.ts";
import { loadSchedulerState, setSchedulerCursor } from "../../sync/scheduler-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { connectorSignInKind, handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { withConfiguredInstance } from "./status.ts";

const ANONYMOUS = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const STORED = {
  "azure_devops.token": "invented-token",
  "azure_devops.org": "acme",
  "azure_devops.user_id": "u-1",
};

type Answers = Partial<Record<"user" | "tickets" | "projects" | "code" | "builds", () => Response>>;

/** An organization with one project that knows this user and lets the token read everything, unless told otherwise. */
const organization =
  (userId = "u-1", { user, tickets, projects, code, builds }: Answers = {}): AdoFetch =>
  async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/connectionData")) {
      return (
        user?.() ??
        Response.json({ authenticatedUser: { id: userId, providerDisplayName: "Dana" } })
      );
    }
    if (pathname.endsWith("/_apis/projects")) {
      return projects?.() ?? Response.json({ value: [{ id: "p-1", name: "Payments" }] });
    }
    if (pathname.includes("/_apis/build/")) return builds?.() ?? Response.json({ value: [] });
    const asked = pathname.includes("/_apis/git/") ? code : tickets;
    return asked?.() ?? Response.json({ value: [] });
  };

function harness() {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const index = new LocalIndex(db);
  const secrets = new Map<string, string>();
  let failSetOf: string | null = null;
  const vault: NimbusVault = {
    ...createStubVault({}),
    get: async (k) => secrets.get(k) ?? null,
    set: async (k, v) => {
      if (failSetOf === k) throw new Error("vault is locked");
      secrets.set(k, v);
    },
    delete: async (k) => {
      secrets.delete(k);
    },
  };
  const seq: string[] = [];
  const auth = (
    rec: Record<string, unknown> = {},
    fetch: AdoFetch = organization(),
    appendProbeEgress = () => void seq.push("egress"),
  ) =>
    handleConnectorAuth({
      rec: { service: "azure_devops", org: "acme", token: "invented-token", ...rec },
      vault,
      localIndex: index,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: undefined,
      appendProbeEgress,
      azureDevopsFetch: async (url, init) => {
        seq.push(new URL(url).pathname);
        return await fetch(url, init);
      },
    } as ConnectorRpcHandlerContext);
  const seedMyWork = (): void => {
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('azure_devops:1', 'azure_devops', 'issue', '1', 't', 1, 1)`,
    );
    replaceWorkSnapshotRows(db, "azure_devops", "assigned", ["1"], 1);
  };
  return {
    index,
    db,
    vault,
    secrets,
    seq,
    auth,
    seedMyWork,
    failOn: (key: string | null) => {
      failSetOf = key;
    },
  };
}

describe("connector.auth azure_devops", () => {
  test("one row, five questions, and the three values are stored", async () => {
    const h = harness();
    const { value } = await h.auth();
    expect(value).not.toHaveProperty("note");
    expect(h.seq).toEqual([
      "egress",
      "/acme/_apis/connectionData",
      "/acme/_apis/wit/workitemrelationtypes",
      "/acme/_apis/projects",
      "/acme/p-1/_apis/git/pullrequests",
      "/acme/p-1/_apis/build/builds",
    ]);
    expect(Object.fromEntries(h.secrets)).toEqual(STORED);
    expect(loadSchedulerState(h.db, "azure_devops")).not.toBeNull();
    expect(connectorSignInKind("azure_devops")).toBe("token");
  });

  test.each([
    ["a redirect", signInPage],
    ["a 403", () => Response.json({}, { status: 403 })],
  ])("no right to read code (%s): signed in, with a word about it", async (_name, code) => {
    const h = harness();
    const { value } = await h.auth({}, organization("u-1", { code }));
    expect(value).toMatchObject({
      verified: "verified",
      note: expect.stringMatching(/asked in the project Payments.*Code \(Read\)/),
    });
    expect(Object.fromEntries(h.secrets)).toEqual(STORED);
  });

  test("no right to read builds: signed in, and only that is said", async () => {
    const { value } = await harness().auth({}, organization("u-1", { builds: signInPage }));
    expect(value).toMatchObject({
      note: "Nimbus could not read builds with this token (asked in the project Payments); it reads tickets either way. If the token lacks the right Build (Read), sign in again with one that has it.",
    });
  });

  test("neither right: one word about both", async () => {
    const answers = { code: signInPage, builds: signInPage };
    const { value } = await harness().auth({}, organization("u-1", answers));
    expect(value).toMatchObject({
      note: "Nimbus could not read pull requests and builds with this token (asked in the project Payments); it reads tickets either way. If the token lacks the rights Code (Read) and Build (Read), sign in again with one that has them.",
    });
  });

  test.each<[string, Answers]>([
    ["no project to ask through", { projects: () => Response.json({ value: [] }) }],
    ["an outage of the code service", { code: () => Response.json({}, { status: 500 }) }],
    ["an outage of the builds", { builds: () => Response.json({}, { status: 500 }) }],
  ])("%s: signed in, and nothing is claimed about the right", async (_name, answers) => {
    const { value } = await harness().auth({}, organization("u-1", answers));
    expect(value).not.toHaveProperty("note");
  });

  test.each([["https://dev.azure.com/acme/"], ["https://acme.visualstudio.com"]])(
    "takes the organization's address %s",
    async (org) => {
      const h = harness();
      await h.auth({ org });
      expect(h.secrets.get("azure_devops.org")).toBe("acme");
    },
  );

  test.each<[string, Record<string, unknown>, string]>([
    ["no organization", { org: " " }, "--org"],
    ["no token", { token: "" }, "--token"],
    ["a server of their own", { org: "https://tfs.example.com/x" }, "Azure DevOps Server"],
    ["a name with a slash", { org: "acme/evil" }, "not the name of an Azure DevOps organization"],
  ])("%s is refused before any row or request", async (_name, rec, text) => {
    const h = harness();
    await expect(h.auth(rec)).rejects.toThrow(text);
    expect(h.seq).toEqual([]);
    expect(h.secrets.size).toBe(0);
  });

  test.each<[string, AdoFetch, string]>([
    ["the sign-in page", organization("", { user: signInPage }), "did not accept this token"],
    ["the public user", organization(ANONYMOUS), "did not accept this token"],
    ["no user id", organization(""), "did not say who this token belongs to"],
    [
      "an unknown organization",
      organization("", { user: () => new Response("<html>", { status: 404 }) }),
      "no organization called acme",
    ],
    [
      "no right to read tickets",
      organization("u-1", { tickets: () => Response.json({}, { status: 403 }) }),
      "may not read tickets. It needs the rights Work Items (Read) and Project and Team (Read), and also Code (Read) for pull requests and Build (Read) for builds",
    ],
    [
      "a missing right that is answered like a dead token",
      organization("u-1", { tickets: () => Response.json({}, { status: 401 }) }),
      "may not read tickets",
    ],
    [
      "no right to list the projects",
      organization("u-1", { projects: () => Response.json({}, { status: 401 }) }),
      "may not list the projects",
    ],
    [
      "a failure behind the first question",
      organization("u-1", { projects: () => Response.json({}, { status: 500 }) }),
      "could not be asked",
    ],
    ["no network", async () => Promise.reject(new TypeError("fetch failed")), "could not be asked"],
    [
      "too many requests",
      organization("", { user: () => Response.json({}, { status: 429 }) }),
      "could not be asked",
    ],
  ])("%s: says so, and nothing is stored", async (_name, fetch, text) => {
    const h = harness();
    const failure = h.auth({}, fetch);
    await expect(failure).rejects.toThrow(text);
    await expect(failure).rejects.toThrow("Nothing was stored");
    expect(h.secrets.size).toBe(0);
    expect(loadSchedulerState(h.db, "azure_devops")).toBeNull();
  });

  test("a failed egress row stops the request", async () => {
    const h = harness();
    const noRow = () => {
      throw new Error("ledger down");
    };
    await expect(h.auth({}, organization(), noRow)).rejects.toThrow("ledger down");
    expect(h.seq).toEqual([]);
  });

  test.each<[string, Record<string, unknown>, string, boolean]>([
    ["another user", {}, "u-2", false],
    ["another organization", { org: "other" }, "u-1", false],
    ["the same user again", {}, "u-1", true],
  ])("signing in as %s: the place and my work kept: %s %s %p", async (_n, rec, user, kept) => {
    const h = harness();
    await h.auth();
    setSchedulerCursor(h.db, "azure_devops", "old-cursor");
    h.seedMyWork();
    await h.auth({ ...rec, token: "second-token" }, organization(user));
    expect(loadSchedulerState(h.db, "azure_devops")?.cursor).toBe(kept ? "old-cursor" : null);
    expect(listWorkSnapshot(h.db, "azure_devops", "assigned")).toHaveLength(kept ? 1 : 0);
    expect(h.secrets.get("azure_devops.token")).toBe("second-token");
  });

  test.each(["azure_devops.org", "azure_devops.user_id", "azure_devops.token"])(
    "cut off while storing %s: no token stands beside another organization's name",
    async (key) => {
      const h = harness();
      await h.auth();
      setSchedulerCursor(h.db, "azure_devops", "old-cursor");
      h.failOn(key);
      await expect(h.auth({ org: "other" }, organization("u-2"))).rejects.toThrow("locked");
      expect(h.secrets.has("azure_devops.token")).toBe(false);
      h.failOn(null);
      await h.auth({ org: "other" }, organization("u-2"));
      expect(loadSchedulerState(h.db, "azure_devops")?.cursor).toBeNull();
    },
  );
});

describe("connector.status azure_devops", () => {
  test("names the organization and what could not be read", async () => {
    const h = harness();
    await h.auth();
    setSchedulerCursor(
      h.db,
      "azure_devops",
      encodeCursor({
        ...freshCursor("u-1@acme", 0),
        missing: ["Gone"],
        projects: [
          {
            id: "1",
            name: "Payments",
            done: true,
            trouble: "not_allowed",
            prs: freshProjectPrs(),
            builds: freshProjectBuilds(),
          },
          {
            id: "2",
            name: "Web",
            done: true,
            prs: freshProjectPrs(),
            builds: freshProjectBuilds(),
          },
        ],
      }),
    );
    const ctx = { vault: h.vault, localIndex: h.index } as ConnectorRpcHandlerContext;
    const hit = await withConfiguredInstance(ctx, {
      kind: "hit",
      value: { serviceId: "azure_devops" },
    });
    expect(hit.value).toEqual({
      serviceId: "azure_devops",
      organization: "acme",
      projects: 2,
      projectsNotAllowed: ["Payments"],
      projectsNotFound: ["Gone"],
      projectsFailed: [],
      pullRequests: {
        refused: false,
        openCapped: false,
        notAllowed: [],
        failed: [],
        unread: ["Payments", "Web"],
      },
      builds: {
        refused: false,
        runningCapped: false,
        notAllowed: [],
        failed: [],
        unread: ["Payments", "Web"],
      },
    });
  });
});
