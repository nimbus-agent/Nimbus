import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { REQ, runExtensionInstall, setupExtensionTests } from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("runExtensionInstall — the post-install walk", () => {
  const origOut = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const origIn = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const restore = (
    s: NodeJS.ReadStream | NodeJS.WriteStream,
    d: PropertyDescriptor | undefined,
  ): void => {
    if (d === undefined) delete (s as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(s, "isTTY", d);
  };
  const setTty = (v: boolean): void => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: v });
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: v });
  };
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    restore(process.stdout, origOut);
    restore(process.stdin, origIn);
  });

  /** A mock client that COUNTS notification handlers per event (the shared mock keeps only one). */
  type CountingClient = ReturnType<typeof createMockIpcClient> & {
    handlerCount: Map<string, number>;
  };
  function countingClient(responses: unknown[]): CountingClient {
    const mock = createMockIpcClient(responses);
    const handlerCount = new Map<string, number>();
    const inner = mock.client.onNotification.bind(mock.client);
    Object.assign(mock.client, {
      onNotification: (event: string, h: (params: unknown) => void): void => {
        handlerCount.set(event, (handlerCount.get(event) ?? 0) + 1);
        inner(event, h);
      },
    });
    return Object.assign(mock, { handlerCount });
  }

  test("no walk under --yes", async () => {
    setTty(true);
    const install = countingClient([
      {
        id: "new.ext",
        version: "1.0.0",
        installPath: "/p",
        connectorRequirements: [{ ...REQ, interactive: true }],
      },
    ]);
    const made: string[] = [];
    const asked: string[] = [];
    await runExtensionInstall(install.client, ["install", ".", "--yes"], ["."], {
      socketPath: "/sock",
      makeClient: (p) => {
        made.push(p);
        return countingClient([]).client;
      },
      confirm: async (q) => {
        asked.push(q);
        return true;
      },
      connectorAuth: async (id) => {
        asked.push(`auth ${id}`);
      },
    });
    expect(made).toEqual([]);
    expect(asked).toEqual([]);
    expect(install.calls.map((c) => c.method)).toEqual(["extension.install"]);
    expect(out.stdout).not.toContain("Approve each package to run");
  });

  for (const [name, stdinTty, args] of [
    ["no walk when stdin is not a terminal", false, ["install", ".", "--yes"]],
    ["no walk under -y", true, ["install", ".", "-y"]],
  ] as const) {
    test(name, async () => {
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdinTty });
      const install = countingClient([
        {
          id: "new.ext",
          version: "1.0.0",
          installPath: "/p",
          connectorRequirements: [{ ...REQ, interactive: true }],
        },
      ]);
      const made: string[] = [];
      const asked: string[] = [];
      await runExtensionInstall(install.client, [...args], ["."], {
        socketPath: "/sock",
        makeClient: (p) => {
          made.push(p);
          return countingClient([]).client;
        },
        confirm: async (q) => {
          asked.push(q);
          return true;
        },
        connectorAuth: async (id) => {
          asked.push(`auth ${id}`);
        },
      });
      expect(made).toEqual([]);
      expect(asked).toEqual([]);
      expect(install.calls.map((c) => c.method)).toEqual(["extension.install"]);
    });
  }

  const PROMOTE_COPY =
    "acme.dep is already installed (it came in as a dependency); it is now kept even if what needed it is removed.";

  for (const [name, args, rest] of [
    [
      "a registry install of a dependency prints the promote copy and walks nothing",
      ["install", "acme.dep"],
      ["acme.dep"],
    ],
    [
      "a local install of a dependency prints the promote copy and walks nothing",
      ["install", "."],
      ["."],
    ],
  ] as const) {
    test(name, async () => {
      setTty(true);
      const install = countingClient([
        { id: "acme.dep", version: "1.0.0", promoted: true, sourceRegistry: "main" },
      ]);
      const made: string[] = [];
      const asked: string[] = [];
      await runExtensionInstall(install.client, [...args], [...rest], {
        socketPath: "/sock",
        makeClient: (p) => {
          made.push(p);
          return countingClient([]).client;
        },
        confirm: async (q) => {
          asked.push(q);
          return true;
        },
        connectorAuth: async (id) => {
          asked.push(`auth ${id}`);
        },
      });
      expect(out.stdout.split("\n")[0]).toBe(PROMOTE_COPY);
      // The JSON names the registry the kept copy came from.
      expect(out.stdout).toContain('"sourceRegistry": "main"');
      expect(out.stdout).not.toContain("Nothing runs until you approve it");
      expect(out.stdout).not.toContain("installed acme.dep");
      expect(out.stdout).not.toContain("Needs:");
      expect(made).toEqual([]);
      expect(asked).toEqual([]);
      expect(install.calls).toHaveLength(1);
    });
  }

  test("the walk never approves on the install's client", async () => {
    setTty(true);
    const install = countingClient([
      {
        id: "com.example.tool",
        version: "2.0.0",
        sourceRegistry: "main",
        installPath: "/p",
        dependencies: [{ id: "com.example.dep", version: "1.2.0", registry: "main" }],
      },
    ]);
    const fresh: CountingClient[] = [];
    const timeouts: number[] = [];
    const asked: string[] = [];
    await runExtensionInstall(
      install.client,
      ["install", "com.example.tool"],
      ["com.example.tool"],
      {
        socketPath: "/sock",
        makeClient: (p, t) => {
          expect(p).toBe("/sock");
          timeouts.push(t);
          const c = countingClient([
            { id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: true },
          ]);
          fresh.push(c);
          return c.client;
        },
        confirm: async (q) => {
          asked.push(q);
          // The one opening question; each package's own decision is its gateway prompt.
          if (q === "Approve the 2 new packages to run now? [y/N] ") return true;
          throw new Error("no walk question for an approval");
        },
      },
    );
    expect(install.calls.map((c) => c.method)).toEqual(["registry.install"]);
    expect(asked).toEqual(["Approve the 2 new packages to run now? [y/N] "]);
    expect(fresh).toHaveLength(2);
    expect(fresh.map((c) => c.calls)).toEqual([
      [{ method: "extension.approveRun", params: { id: "com.example.dep", modelAccess: false } }],
      [{ method: "extension.approveRun", params: { id: "com.example.tool", modelAccess: false } }],
    ]);
    for (const c of fresh) expect(c.handlerCount.get("consent.request")).toBe(1);
    expect(timeouts).toEqual([INTERACTIVE_RPC_TIMEOUT_MS, INTERACTIVE_RPC_TIMEOUT_MS]);
    expect(out.stdout).toContain("Approve each package to run (you can decline any):");
  });

  describe("a starter pack has no code to approve", () => {
    const PACK_REQ = {
      connector: "github",
      state: "not_connected",
      owner: { kind: "bundled" },
      fix: ["nimbus connector auth github"],
      requiredBy: ["acme.pack"],
      interactive: false,
    };
    const walkDeps = (asked: string[], approved: string[]) => ({
      socketPath: "/sock",
      makeClient: () => {
        const c = createMockIpcClient([
          { id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: true },
        ]);
        approved.push("fresh");
        return c.client;
      },
      confirm: async (q: string) => {
        asked.push(q);
        return true;
      },
      connectorAuth: async (id: string) => {
        asked.push(`auth ${id}`);
      },
    });

    test("a registry pack approves only its code members, dependencies first", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        {
          id: "acme.pack",
          version: "1.0.0",
          sourceRegistry: "main",
          installPath: "/p",
          kind: "starter-pack",
          dependencies: [
            { id: "acme.sub", version: "1.0.0", registry: "main", kind: "starter-pack" },
            { id: "acme.dep", version: "1.0.0", registry: "main", kind: "extension" },
          ],
        },
      ]);
      const asked: string[] = [];
      const fresh: string[] = [];
      await runExtensionInstall(
        client,
        ["install", "acme.pack"],
        ["acme.pack"],
        walkDeps(asked, fresh),
      );
      expect(out.stdout).toContain("Installed starter pack acme.pack@1.0.0.");
      expect(out.stdout).toContain("Added 2 package(s) it needs.");
      expect(out.stdout).toContain(
        "Nothing runs until you approve it: nimbus extension approve acme.dep",
      );
      expect(out.stdout).not.toContain("approve acme.pack");
      expect(out.stdout).not.toContain("approve acme.sub");
      // One code package: the single-package question, one approval.
      expect(asked).toEqual(["Approve acme.dep to run now? [y/N] "]);
      expect(fresh).toHaveLength(1);
    });

    test("a pack whose members were all installed already prints no Nothing-runs line and asks nothing", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        {
          id: "acme.pack",
          version: "1.0.0",
          sourceRegistry: "main",
          installPath: "/p",
          kind: "starter-pack",
          dependencies: [],
        },
      ]);
      const asked: string[] = [];
      await runExtensionInstall(
        client,
        ["install", "acme.pack"],
        ["acme.pack"],
        walkDeps(asked, []),
      );
      expect(out.stdout).toContain("Installed starter pack acme.pack@1.0.0.");
      expect(out.stdout).not.toContain("Added ");
      expect(out.stdout).not.toContain("Nothing runs until you approve it");
      expect(asked).toEqual([]);
    });

    test("a pack's own connector requirement is still offered, and never as a pack approval", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        {
          id: "acme.pack",
          version: "1.0.0",
          sourceRegistry: "main",
          installPath: "/p",
          kind: "starter-pack",
          dependencies: [],
          connectorRequirements: [PACK_REQ],
        },
      ]);
      const asked: string[] = [];
      await runExtensionInstall(
        client,
        ["install", "acme.pack"],
        ["acme.pack"],
        walkDeps(asked, []),
      );
      expect(out.stdout).toContain("Needs:");
      expect(out.stdout).not.toContain("extension approve acme.pack");
      expect(asked.some((q) => q.includes("Approve"))).toBe(false);
    });

    test("a gateway that reports no kind is treated as an extension", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        { id: "acme.tool", version: "1.0.0", sourceRegistry: "main", installPath: "/p" },
      ]);
      await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
      expect(out.stdout).toContain(
        "Nothing runs until you approve it: nimbus extension approve acme.tool",
      );
      expect(out.stdout).not.toContain("starter pack");
    });

    test("a local pack install walks no approvals", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        { id: "acme.pack", version: "1.0.0", installPath: "/p", kind: "starter-pack" },
      ]);
      const asked: string[] = [];
      await runExtensionInstall(client, ["install", ".", "--yes"], ["."], walkDeps(asked, []));
      expect(asked).toEqual([]);
    });
  });

  test("a failing walk never fails the install", async () => {
    setTty(true);
    const install = countingClient([{ id: "new.ext", version: "1.0.0", installPath: "/p" }]);
    await runExtensionInstall(install.client, ["install", "."], ["."], {
      socketPath: "/sock",
      makeClient: () => {
        throw new Error("socket gone");
      },
      confirm: async () => true,
    });
    // Not a denial: the walk says it could not ask, and stops.
    expect(out.stdout).toContain("  new.ext: could not ask (socket gone)");
    expect(out.stdout).not.toContain("not approved");
  });

  test("a no to the opening question approves nothing and opens no client", async () => {
    setTty(true);
    const install = countingClient([{ id: "new.ext", version: "1.0.0", installPath: "/p" }]);
    const made: string[] = [];
    const asked: string[] = [];
    await runExtensionInstall(install.client, ["install", "."], ["."], {
      socketPath: "/sock",
      makeClient: (p) => {
        made.push(p);
        return countingClient([]).client;
      },
      confirm: async (q) => {
        asked.push(q);
        return false;
      },
    });
    expect(asked).toEqual(["Approve new.ext to run now? [y/N] "]);
    expect(made).toEqual([]);
    expect(out.stdout).toContain(
      "Not approved now; approve later with: nimbus extension approve new.ext",
    );
  });

  test("without walk deps an attended install only prints", async () => {
    setTty(true);
    const install = countingClient([{ id: "new.ext", version: "1.0.0", installPath: "/p" }]);
    await runExtensionInstall(install.client, ["install", "."], ["."]);
    expect(out.stdout).not.toContain("Approve each package to run");
  });
});
