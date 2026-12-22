import { describe, expect, test } from "bun:test";
import { fakeDeps } from "./testing/tool.test-helpers.ts";
import { runTool } from "./tool.ts";

describe("runTool list -- a malformed wire shape degrades to fewer entries, never a wrong one", () => {
  function listing(res: unknown) {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => res,
        }),
    });
    return h;
  }

  test("entries missing a required string field are DROPPED, not rendered with blanks", async () => {
    const h = listing({
      tools: [
        {
          toolId: "tg_ok",
          toolName: "ok",
          description: "d",
          approvedHosts: [],
          credentialHosts: [],
        },
        { toolName: "no-id", description: "d" },
        { toolId: "tg_b", description: "d" },
        { toolId: "tg_c", toolName: "c" },
        "not an object at all",
      ],
    });
    await runTool(["list"], h.d);
    const out = h.out.join("");
    expect(out).toContain("tg_ok");
    expect(out).not.toContain("tg_b");
    expect(out).not.toContain("tg_c");
    expect(out).not.toContain("no-id");
  });

  test("a non-string host array is emptied rather than partially rendered", async () => {
    const h = listing({
      tools: [
        {
          toolId: "tg_a",
          toolName: "t",
          description: "d",
          approvedHosts: ["api.example.com", 42],
          credentialHosts: "not-an-array",
          approvedAt: "not-a-number",
        },
      ],
    });
    await runTool(["list"], h.d);
    const out = h.out.join("");
    // Neither the good element nor a coerced form of the bad one survives -- an all-or-nothing
    // read, so the owner never sees a host list that is a subset of the real one.
    expect(out).not.toContain("api.example.com");
    expect(out).toContain("hosts: none");
  });

  test("a response with no tools array at all renders the empty listing", async () => {
    const h = listing({ notTools: 1 });
    await runTool(["list"], h.d);
    expect(h.out.join("")).toContain("No active generated tools.");
  });

  test("a non-record response renders the empty listing rather than throwing", async () => {
    const h = listing("nope");
    await runTool(["list"], h.d);
    expect(h.out.join("")).toContain("No active generated tools.");
  });
});

describe("runTool list -- each host list is read from its OWN wire field", () => {
  test("approved and credential hosts render under their own labels, never each other's", async () => {
    // Both fields go through one validator, so the mistake left to make is reading the wrong one:
    // the listing would then name a credential-free host as one a credential is sent to.
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({
            tools: [
              {
                toolId: "tg_a",
                toolName: "t",
                description: "d",
                approvedHosts: ["a.example.com", "b.example.com"],
                credentialHosts: ["b.example.com"],
                approvedAt: 0,
              },
            ],
          }),
        }),
    });
    await runTool(["list"], h.d);
    expect(h.out.join("")).toContain(
      "hosts: a.example.com, b.example.com  credential hosts: b.example.com  approved:",
    );
  });
});

describe("runTool list -- a saved tool's health fields are read from the wire", () => {
  const WIRE = {
    tools: [
      {
        toolId: "tg_dis",
        toolName: "t1",
        description: "d1",
        approvedHosts: [],
        credentialHosts: [],
        approvedAt: 0,
        saved: true,
        needsCredentials: true,
        disabledReason: "pubkey_rotated",
      },
      {
        // Truthy-but-not-true and non-string values must read as the SAFER, healthy state.
        toolId: "tg_odd",
        toolName: "t2",
        description: "d2",
        approvedHosts: [],
        credentialHosts: [],
        approvedAt: 0,
        saved: "yes",
        needsCredentials: 1,
        disabledReason: 42,
      },
    ],
  };

  function listDeps() {
    return fakeDeps({
      runWithClient: async (fn) => fn({ onNotification: () => {}, call: async () => WIRE }),
    });
  }

  test("a disabledReason on the wire is shown, and outranks needs-credentials", async () => {
    const h = listDeps();
    await runTool(["list"], h.d);
    const text = h.out.join("");
    expect(text).toContain("  tg_dis  t1 — d1  (saved)  [DISABLED: pubkey_rotated]\n");
    expect(text).not.toContain("needs credentials");
    expect(text).toContain("  tg_odd  t2 — d2  (ephemeral)\n");
    expect(text).not.toContain("DISABLED: 42");
    expect(h.codes).toEqual([]);
  });

  test("--json carries the validated fields, never the malformed raw ones", async () => {
    const h = listDeps();
    await runTool(["list", "--json"], h.d);
    const entries = JSON.parse(h.out.join("")) as Array<Record<string, unknown>>;
    expect(
      entries.map((e) => [e["toolId"], e["saved"], e["needsCredentials"], e["disabledReason"]]),
    ).toEqual([
      ["tg_dis", true, true, "pubkey_rotated"],
      ["tg_odd", false, false, null],
    ]);
  });
});
