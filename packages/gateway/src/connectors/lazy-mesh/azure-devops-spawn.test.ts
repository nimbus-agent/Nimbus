/** The Azure DevOps slot: what its child is given, and that it never runs on another project list than the owner's. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";

import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import type { ServerSpec } from "./slot.ts";
import { setupMeshFirstPartyListingTests } from "./testing/mesh-first-party-listing.test-helpers.ts";

const SECRETS = {
  "azure_devops.token": "invented",
  "azure_devops.org": "contoso",
  "azure_devops.user_id": "guid-1",
};
const CANARY = "NIMBUS_TEST_LEAK_CANARY";
const TOOL = "azure_devops_azure_devops_ticket_get";

const fixture = setupMeshFirstPartyListingTests();
afterEach(async () => {
  delete process.env[CANARY];
  await fixture.mesh?.disconnect();
  fixture.mesh = undefined;
});

interface Child {
  readonly env: Record<string, string>;
  stopped: boolean;
}

async function build(
  section: string,
  secrets: Readonly<Record<string, string>> = SECRETS,
  whileListing: (write: (text: string) => void) => void = () => {},
) {
  const paths = fixture.makePaths();
  mkdirSync(paths.configDir, { recursive: true });
  const write = (text: string) => writeFileSync(join(paths.configDir, "nimbus.toml"), text);
  write(section);
  const vault: NimbusVault = createMockVault();
  for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
  const children: Child[] = [];
  const warnings: string[] = [];
  const mesh = new LazyConnectorMesh(paths, vault, {
    logger: { warn: (_bindings, text) => warnings.push(text ?? "") },
    createMcpClient: (_id: string, servers: Record<string, ServerSpec>) => {
      const child: Child = { env: servers["azure_devops"]?.env ?? {}, stopped: false };
      children.push(child);
      return {
        listTools: async () => {
          whileListing(write);
          return { [TOOL]: { execute: async () => listOf(child) } };
        },
        disconnect: async () => {
          child.stopped = true;
        },
      } as unknown as MCPClient;
    },
  });
  fixture.mesh = mesh;
  return { mesh, vault, write, children, warnings };
}

const listOf = (child: Child | undefined) => child?.env["AZURE_DEVOPS_PROJECTS"];
const projects = (...names: string[]) =>
  `[azure_devops]\nprojects = ${JSON.stringify(names)}\n# ${"x".repeat(names.join("").length)}\n`;

describe("the child of Azure DevOps", () => {
  test("gets the sign-in and nothing else of the gateway's environment (I1)", async () => {
    process.env[CANARY] = "should-not-appear";
    const { mesh, children } = await build("");
    await mesh.ensureAzureDevopsRunning();
    expect(children).toHaveLength(1);
    expect(children[0]?.env).toMatchObject({
      AZURE_DEVOPS_ORG: "contoso",
      AZURE_DEVOPS_TOKEN: "invented",
    });
    expect(children[0]?.env).not.toHaveProperty(CANARY);
    expect(children[0]?.env).not.toHaveProperty("AZURE_DEVOPS_PROJECTS");
  });

  test("gets the owner's project list, as the connector reads it", async () => {
    const { mesh, children } = await build(projects("Payments", "Web & Shop"));
    await mesh.ensureAzureDevopsRunning();
    expect(JSON.parse(listOf(children[0]) ?? "")).toEqual(["Payments", "Web & Shop"]);
  });

  test.each(Object.keys(SECRETS))("is not started without %s", async (missing) => {
    const { [missing]: _left, ...rest } = SECRETS as Record<string, string>;
    const { mesh, children } = await build("", rest);
    await mesh.ensureAzureDevopsRunning();
    expect(children).toEqual([]);
  });

  test("never gets one organization's name with another one's token", async () => {
    const { mesh, vault, children } = await build("");
    const get = vault.get.bind(vault);
    let signedInAgain = false;
    vault.get = async (key: string) => {
      const value = await get(key);
      if (!signedInAgain) {
        signedInAgain = true;
        await vault.set("azure_devops.org", "other");
        await vault.set("azure_devops.token", "the-other-ones");
      }
      return value;
    };
    await mesh.ensureAzureDevopsRunning();
    expect(children).toEqual([]);
    await mesh.ensureAzureDevopsRunning();
    expect(children[0]?.env).toMatchObject({
      AZURE_DEVOPS_ORG: "other",
      AZURE_DEVOPS_TOKEN: "the-other-ones",
    });
  });

  test("keeps running while the list stays the same", async () => {
    const { mesh, children } = await build(projects("Payments"));
    await mesh.ensureAzureDevopsRunning();
    await mesh.ensureAzureDevopsRunning();
    expect(children).toHaveLength(1);
  });
});

describe("a changed [azure_devops] section", () => {
  test("a shorter list: the running child is replaced by one with the new list", async () => {
    const { mesh, write, children } = await build(projects("Payments", "Web"));
    await mesh.ensureAzureDevopsRunning();
    write(projects("Web"));
    await mesh.ensureAzureDevopsRunning();
    expect(children.map(listOf)).toEqual(['["Payments","Web"]', '["Web"]']);
    expect(children.map((c) => c.stopped)).toEqual([true, false]);
  });

  test("a broken section stops the running child, and none is started until it is repaired", async () => {
    const { mesh, write, children, warnings } = await build(projects("Payments"));
    await mesh.ensureAzureDevopsRunning();
    write("[azure_devops]\nprojects = []\n");
    await mesh.ensureAzureDevopsRunning();
    await mesh.ensureAzureDevopsRunning();
    expect(children.map((c) => c.stopped)).toEqual([true]);
    expect(warnings).toEqual([expect.stringContaining("projects must name at least one project")]);
    expect(await mesh.listFirstPartyToolsForDispatcher("azure_devops")).toEqual({});
    write(projects("Payments"));
    await mesh.ensureAzureDevopsRunning();
    expect(children).toHaveLength(2);
  });

  test("a list that changes while two callers wait for the Vault: only the new one is used", async () => {
    const { mesh, vault, write, children } = await build(projects("Payments", "Web"));
    const get = vault.get.bind(vault);
    let changed = false;
    vault.get = async (key: string) => {
      const value = await get(key);
      if (!changed) {
        changed = true;
        write(projects("Web"));
      }
      return value;
    };
    await Promise.all([mesh.ensureAzureDevopsRunning(), mesh.ensureAzureDevopsRunning()]);
    expect(children.map(listOf)).toEqual(['["Web"]']);
  });

  test("a list that changes while the tools are listed: the call goes to a child with the new one", async () => {
    let changed = false;
    const { mesh, children } = await build(projects("Payments", "Web"), SECRETS, (write) => {
      if (!changed) write(projects("Web"));
      changed = true;
    });
    const tools = await mesh.listFirstPartyToolsForDispatcher("azure_devops");
    expect(await tools?.[TOOL]?.execute?.({})).toBe('["Web"]');
    expect(children.map((c) => c.stopped)).toEqual([true, false]);
  });

  test("a section that breaks while the tools are listed leaves none to call", async () => {
    const { mesh } = await build(projects("Payments"), SECRETS, (write) =>
      write("[azure_devops]\nprojects = []\n"),
    );
    expect(await mesh.listFirstPartyToolsForDispatcher("azure_devops")).toEqual({});
  });

  test("a new sign-in replaces the child", async () => {
    const { mesh, vault, children } = await build("");
    await mesh.ensureAzureDevopsRunning();
    await vault.set("azure_devops.token", "newer");
    mesh.restartServices(["azure_devops"]);
    await mesh.ensureAzureDevopsRunning();
    expect(children.map((c) => c.env["AZURE_DEVOPS_TOKEN"])).toEqual(["invented", "newer"]);
  });

  test("it has a slot of its own", () => {
    expect(LAZY_MESH.azureDevops).toBe("mesh:azure_devops");
  });
});
