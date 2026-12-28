import { describe, expect, test } from "bun:test";
import { symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { redactAuditPayload } from "../audit/format-audit-payload.ts";
import { redactPayloadForConsentDisplay } from "../engine/executor.ts";
import { approveExtensionRun, buildRunConsentPayload } from "./approve-run.ts";
import type { ReachRunner } from "./extension-reach.ts";
import { signatureDisabledRegistry } from "./hard-disable.ts";
import { listRunGrants } from "./run-grant-store.ts";
import { type Asked, gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";

const { setup } = setupApproveRunTests();

describe("approveExtensionRun", () => {
  test("the publisher fingerprint survives consent-display AND audit redaction", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const payload = buildRunConsentPayload(
      {
        row: {
          id: "p",
          version: "1.0.0",
          install_path: "/x",
          manifest_hash: "m",
          entry_hash: "e",
          enabled: 1,
          installed_at: 1,
          last_verified_at: 1,
          tree_digest: "d",
        },
        manifest: {
          id: "p",
          version: "1.0.0",
          updateChannel: "stable",
          permissions: { network: [], filesystem: { read: [], write: [] } },
          publisher: { id: "pub", key },
        },
        serviceId: "ext_p",
        treeDigest: "d",
        grants: { network: [], read: [], write: [] },
        modelAccess: false,
        credentials: {},
      },
      { platform: "linux", protectedRoots: [], runtimeReadPaths: [], realpath: (p) => p },
      { homeDir: "/home/u" },
    );
    const fp = publisherKeyFingerprint(key);
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    // Both redactors drop any field whose NAME contains "key"; `keyFingerprint` would vanish here.
    expect(JSON.stringify(redactPayloadForConsentDisplay(payload))).toContain(fp);
    expect(redactAuditPayload(payload, 4096)).toContain(fp);
  });

  const reachRunner = (opts: {
    platform: "linux" | "darwin" | "win32";
    fullyActive: boolean;
    scope?: "per_port" | "all_or_nothing";
    reason: string | null;
  }): ReachRunner => {
    const { scope } = opts;
    return {
      platform: opts.platform,
      isFullyActive: () => opts.fullyActive,
      degradedReason: () => opts.reason,
      ...(scope === undefined ? {} : { networkScope: () => scope }),
      canConfine: () => null,
    };
  };

  const payloadWith = (
    sandbox: ReachRunner | undefined,
    hosts: string[],
    opts: { read?: string[]; protectedRoots?: string[]; homeDir?: string } = {},
  ) =>
    buildRunConsentPayload(
      {
        row: {
          id: "n",
          version: "1.0.0",
          install_path: "/x",
          manifest_hash: "m",
          entry_hash: "e",
          enabled: 1,
          installed_at: 1,
          last_verified_at: 1,
          tree_digest: "d",
        },
        manifest: {
          id: "n",
          version: "1.0.0",
          updateChannel: "stable",
          permissions: { network: hosts, filesystem: { read: [], write: [] } },
        },
        serviceId: "ext_n",
        treeDigest: "d",
        grants: { network: hosts, read: opts.read ?? [], write: [] },
        modelAccess: false,
        credentials: {},
      },
      {
        platform: "linux",
        protectedRoots: opts.protectedRoots ?? [],
        runtimeReadPaths: [],
        realpath: (p) => p,
      },
      { ...(sandbox === undefined ? {} : { sandbox }), homeDir: opts.homeDir ?? "/home/u" },
    );

  test("the network line states the live reach per OS", () => {
    const win = payloadWith(
      reachRunner({ platform: "win32", fullyActive: true, scope: "all_or_nothing", reason: null }),
      ["readwise.io"],
    );
    expect(win["network"]).toEqual(["readwise.io"]);
    expect(win["networkAccess"]).toBe(
      "any internet host, and a private-network host may fail (Windows cannot limit this to readwise.io)",
    );
    expect(
      payloadWith(reachRunner({ platform: "linux", fullyActive: true, reason: null }), [
        "readwise.io",
      ])["networkAccess"],
    ).toBe("network access to readwise.io");
    expect(
      payloadWith(
        reachRunner({ platform: "darwin", fullyActive: true, scope: "per_port", reason: "m" }),
        ["readwise.io"],
      )["networkAccess"],
    ).toContain("macOS cannot limit this to readwise.io");
    // The consent display shows it: no redactor drops the field.
    expect(redactPayloadForConsentDisplay(win)).toMatchObject({
      networkAccess: win["networkAccess"],
    });
  });

  test("Linux with no helper does not claim the named hosts in the run approval", () => {
    const p = payloadWith(
      reachRunner({ platform: "linux", fullyActive: false, reason: "helper missing" }),
      ["a.com"],
    );
    expect(p["networkAccess"]).toBe(
      "the whole network (this machine cannot limit it to a.com: helper missing)",
    );
  });

  test("with no runner the run approval says the reach is not known, never a limit", () => {
    expect(payloadWith(undefined, ["a.com"])["networkAccess"]).toBe(
      "not known here (the sandbox is not available to ask)",
    );
  });

  test("the run approval flags a grantable home folder", () => {
    const p = payloadWith(reachRunner({ platform: "linux", fullyActive: true, reason: null }), [], {
      read: ["/home/u"],
      protectedRoots: ["/data"],
    });
    expect(p["fileAccess"]).toContain("(your entire home folder)");
    expect((redactPayloadForConsentDisplay(p) as Record<string, unknown>)["fileAccess"]).toBe(
      p["fileAccess"],
    );
  });

  test("an extension the startup signature pass marked is refused while enabled", async () => {
    const { db, env } = await setup();
    signatureDisabledRegistry.mark("com.example.run", "signature_failed");
    try {
      const seen: Asked[] = [];
      await expect(
        approveExtensionRun("com.example.run", {
          db,
          env,
          gate: gateThat(true, seen),
          runtimeEnabled: true,
          now: () => 1,
        }),
      ).rejects.toThrow(/ERR_EXTENSION_RUN_UNVERIFIED.*signature_failed/);
      expect(seen).toEqual([]);
    } finally {
      signatureDisabledRegistry.reset();
    }
  });

  test.skipIf(process.platform === "win32")(
    "a declared path retargeted into the data dir while the prompt is open refuses",
    async () => {
      const { db, env, root } = await setup({
        manifest: (r) => {
          symlinkSync(join(r, "outside"), join(r, "link"));
          return {
            permissions: { network: [], filesystem: { read: [join(r, "link")], write: [] } },
          };
        },
      });
      await expect(
        approveExtensionRun("com.example.run", {
          db,
          env,
          runtimeEnabled: true,
          now: () => 1,
          gate: async () => {
            // The install tree is untouched, so the tree digest alone would not notice this.
            unlinkSync(join(root, "link"));
            symlinkSync(join(root, "data"), join(root, "link"));
            return true;
          },
        }),
      ).rejects.toThrow(/ERR_EXTENSION_RUN_CHANGED/);
      expect(listRunGrants(db)).toEqual([]);
    },
  );
});
