// Jira's Atlassian cloud id: when it is stored, kept, deleted or refused, and when the child restarts.
import { describe, expect, test } from "bun:test";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { registered, setupConnectorAuthTests } from "./testing/auth.test-helpers.ts";

const { recordingCtx } = setupConnectorAuthTests();

describe("PAT handlers — the exact Vault plan, then the shared registration tail", () => {
  describe("jira cloudId (C3: the Operations alert tools need the Atlassian cloud id)", () => {
    const CLOUD_ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
    const JIRA = {
      atlassianEmail: "e@x.example",
      token: "t",
      apiBaseUrl: "https://acme.atlassian.net",
    };
    const BASE_WRITES = [
      "write:jira.email=e@x.example",
      "write:jira.api_token=t",
      "write:jira.base_url=https://acme.atlassian.net",
    ];

    function withMesh(ctx: ConnectorRpcHandlerContext, restarts: string[]) {
      return {
        ...ctx,
        connectorMesh: {
          restartJira: () => {
            restarts.push("jira");
          },
        } as unknown as ConnectorRpcHandlerContext["connectorMesh"],
      };
    }

    test("a valid cloudId is stored (trimmed) as jira.cloud_id after the other three, then the child restarts", async () => {
      const seq: string[] = [];
      const restarts: string[] = [];
      await handleConnectorAuth(
        withMesh(recordingCtx("jira", { ...JIRA, cloudId: `  ${CLOUD_ID} ` }, seq), restarts),
      );
      expect(seq).toEqual([
        "egress:jira",
        "probe:jira",
        ...BASE_WRITES,
        registered("jira"),
        `write:jira.cloud_id=${CLOUD_ID}`,
      ]);
      expect(restarts).toEqual(["jira"]);
    });

    test("a malformed cloudId is refused with -32602 BEFORE anything is probed, stored or restarted", async () => {
      for (const bad of ["nope", `${CLOUD_ID}/`, "../x", CLOUD_ID.slice(1), 42, true]) {
        const seq: string[] = [];
        const restarts: string[] = [];
        const ctx = withMesh(recordingCtx("jira", { ...JIRA, cloudId: bad }, seq), restarts);
        const err = await handleConnectorAuth(ctx).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err, String(bad)).toBeInstanceOf(ConnectorRpcError);
        expect(err, String(bad)).toMatchObject({
          rpcCode: -32602,
          message: "jira cloudId must be an Atlassian cloud id (a UUID)",
        });
        expect(seq, String(bad)).toEqual([]);
        expect(restarts, String(bad)).toEqual([]);
      }
    });

    test("no cloudId on the SAME site keeps the stored id, stores the three credentials, and still restarts the child", async () => {
      const seq: string[] = [];
      const restarts: string[] = [];
      const ctx = withMesh(recordingCtx("jira", JIRA, seq), restarts);
      await ctx.vault.set("jira.cloud_id", CLOUD_ID);
      await ctx.vault.set("jira.base_url", "https://acme.atlassian.net");
      seq.length = 0;
      await handleConnectorAuth(ctx);
      expect(seq).toEqual(["egress:jira", "probe:jira", ...BASE_WRITES, registered("jira")]);
      expect(await ctx.vault.get("jira.cloud_id")).toBe(CLOUD_ID);
      expect(restarts).toEqual(["jira"]);
      // A blank cloudId counts as absent; a trailing slash on the same site is the same site.
      const blank = withMesh(
        recordingCtx(
          "jira",
          { ...JIRA, cloudId: "   ", apiBaseUrl: "https://acme.atlassian.net/" },
          [],
        ),
        restarts,
      );
      await blank.vault.set("jira.cloud_id", CLOUD_ID);
      await blank.vault.set("jira.base_url", "https://acme.atlassian.net");
      await handleConnectorAuth(blank);
      expect(await blank.vault.get("jira.cloud_id")).toBe(CLOUD_ID);
      expect(restarts).toEqual(["jira", "jira"]);
    });

    test("no cloudId on a DIFFERENT site (or with no stored site) deletes the stored id before the new site is written", async () => {
      for (const stored of ["https://other.atlassian.net", null]) {
        const seq: string[] = [];
        const restarts: string[] = [];
        const ctx = withMesh(recordingCtx("jira", JIRA, seq), restarts);
        await ctx.vault.set("jira.cloud_id", CLOUD_ID);
        if (stored !== null) await ctx.vault.set("jira.base_url", stored);
        seq.length = 0;
        await handleConnectorAuth(ctx);
        expect(seq, String(stored)).toEqual([
          "egress:jira",
          "probe:jira",
          "delete:jira.cloud_id",
          ...BASE_WRITES,
          registered("jira"),
        ]);
        expect(await ctx.vault.get("jira.cloud_id"), String(stored)).toBeNull();
        expect(restarts).toEqual(["jira"]);
      }
    });

    test("a cloudId supplied with a different site is stored, not deleted", async () => {
      const seq: string[] = [];
      const ctx = withMesh(recordingCtx("jira", { ...JIRA, cloudId: CLOUD_ID }, seq), []);
      await ctx.vault.set("jira.base_url", "https://other.atlassian.net");
      await handleConnectorAuth(ctx);
      expect(seq.some((op) => op.startsWith("delete:"))).toBe(false);
      expect(await ctx.vault.get("jira.cloud_id")).toBe(CLOUD_ID);
    });

    test("the child restarts even when writing the cloud id throws after the other secrets were written", async () => {
      const restarts: string[] = [];
      const ctx = withMesh(recordingCtx("jira", { ...JIRA, cloudId: CLOUD_ID }, []), restarts);
      const realSet = ctx.vault.set.bind(ctx.vault);
      const boom = {
        ...ctx,
        vault: {
          ...ctx.vault,
          get: ctx.vault.get,
          set: async (k: string, v: string) => {
            if (k === "jira.cloud_id") throw new Error("vault write failed");
            await realSet(k, v);
          },
          delete: ctx.vault.delete,
          listKeys: ctx.vault.listKeys,
        },
      };
      const outcome = await handleConnectorAuth(boom as ConnectorRpcHandlerContext).then(
        () => "ok",
        (e: unknown) => (e as Error).message,
      );
      expect(outcome).toBe("vault write failed");
      expect(await ctx.vault.get("jira.api_token")).toBe("t");
      expect(restarts).toEqual(["jira"]);
    });

    test("a refused probe never restarts, stores nothing and deletes nothing", async () => {
      for (const verdict of [{ kind: "rejected", httpStatus: 403 }] as const) {
        const seq: string[] = [];
        const restarts: string[] = [];
        const ctx = withMesh(recordingCtx("jira", JIRA, seq, verdict), restarts);
        await ctx.vault.set("jira.cloud_id", CLOUD_ID);
        seq.length = 0;
        await handleConnectorAuth(ctx).catch(() => undefined);
        expect(seq).toEqual(["egress:jira", "probe:jira"]);
        expect(await ctx.vault.get("jira.cloud_id")).toBe(CLOUD_ID);
        expect(restarts).toEqual([]);
      }
    });

    test("a refused auth (rejected credential, missing field) restarts nothing", async () => {
      const restarts: string[] = [];
      const rejected = withMesh(
        recordingCtx("jira", JIRA, [], { kind: "rejected", httpStatus: 401 }),
        restarts,
      );
      expect(
        await handleConnectorAuth(rejected).then(
          () => "ok",
          () => "refused",
        ),
      ).toBe("refused");
      const missing = withMesh(recordingCtx("jira", { token: "t" }, []), restarts);
      expect(
        await handleConnectorAuth(missing).then(
          () => "ok",
          () => "refused",
        ),
      ).toBe("refused");
      expect(restarts).toEqual([]);
    });
  });
});
