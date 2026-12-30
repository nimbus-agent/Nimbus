/** The AWS slot in the mesh: when a profile's credential is read, renewed, refused and forgotten (#2738). */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MCPClient } from "@mastra/mcp";

import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { AWS_PROFILE_REFUSALS } from "./aws-tool-credential.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import type { ServerSpec } from "./slot.ts";
import {
  type AwsReply,
  exited,
  exportJson,
  type FakeAws,
  fakeAws,
  ledgerDb,
  replied,
} from "./testing/aws-tools.test-helpers.ts";
import { setupMeshFirstPartyListingTests } from "./testing/mesh-first-party-listing.test-helpers.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-30T12:00:00Z");
const SERVICES = ["aws", "athena", "cloudwatch", "sagemaker"] as const;
/** One tool of each server; `aws` has write rows, so the model's door lists it. */
const TOOL = {
  aws: "aws_aws_lambda_invoke",
  athena: "athena_athena_list",
  cloudwatch: "cloudwatch_cloudwatch_list",
  sagemaker: "sagemaker_sagemaker_list",
} as const;

const fixture = setupMeshFirstPartyListingTests();
let db: Database;
let now = START;
beforeEach(() => {
  db = ledgerDb();
  now = START;
});
afterEach(async () => {
  await fixture.mesh?.disconnect();
  fixture.mesh = undefined;
  db.close();
});

interface Started {
  readonly name: string;
  readonly servers: Record<string, ServerSpec>;
  stopped: boolean;
}

const until = (minutes: number): AwsReply =>
  replied(exportJson({ Expiration: new Date(START + minutes * MINUTE).toISOString() }));

async function build(
  aws: FakeAws,
  opts: { readonly secrets?: Record<string, string>; readonly inactivityMs?: number } = {},
) {
  const vault: NimbusVault = createMockVault();
  for (const [k, v] of Object.entries(opts.secrets ?? { "aws.profile": "dev" })) {
    await vault.set(k, v);
  }
  const started: Started[] = [];
  const warnings: string[] = [];
  const mesh = new LazyConnectorMesh(fixture.makePaths(), vault, {
    auditDb: db,
    logger: { warn: (bindings, msg) => warnings.push(`${JSON.stringify(bindings)} ${msg ?? ""}`) },
    awsCredentialSeams: aws,
    ...(opts.inactivityMs === undefined ? {} : { inactivityMs: opts.inactivityMs }),
    createMcpClient: (id, servers) => {
      const one: Started = { name: id.split("-")[1] ?? "", servers, stopped: false };
      started.push(one);
      const tools = Object.fromEntries(
        Object.keys(servers).map((s) => [
          Object.hasOwn(TOOL, s) ? TOOL[s as keyof typeof TOOL] : `${s}_${s}_list`,
          { description: "d", inputSchema: {}, execute: async () => s },
        ]),
      );
      return {
        listTools: async () => tools,
        disconnect: async () => {
          one.stopped = true;
        },
      } as unknown as MCPClient;
    },
  });
  fixture.mesh = mesh;
  const generation = (slot: string): number =>
    (mesh as unknown as { slotGenerations: Map<string, number> }).slotGenerations.get(slot) ?? 0;
  return {
    mesh,
    vault,
    warnings,
    generation,
    clients: () => started.filter((s) => s.name === "aws"),
    bundles: () => started.filter((s) => s.name === "phase3"),
    keyOf: (s: Started | undefined) => s?.servers["aws"]?.env["AWS_ACCESS_KEY_ID"],
  };
}

/** An export that waits until it is let go. */
function heldExport(first: AwsReply, then: AwsReply = replied(exportJson())) {
  let release: () => void = () => undefined;
  let asked: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const reading = new Promise<void>((r) => {
    asked = r;
  });
  let n = 0;
  const exportReply = async (): Promise<AwsReply> => {
    n += 1;
    if (n > 1) return then;
    asked();
    await gate;
    return first;
  };
  return { exportReply, reading, release: () => release() };
}

describe("a slot of their own", () => {
  test("all four run in it with the profile's credential, and none in the bundle", async () => {
    const { mesh, clients, bundles } = await build(fakeAws({ region: "eu-west-1" }), {
      secrets: {
        "aws.profile": "dev",
        "grafana.url": "https://g.example.com",
        "grafana.api_token": "t",
      },
    });
    await mesh.listToolsForDispatcher();
    expect(clients()).toHaveLength(1);
    const servers = clients()[0]?.servers ?? {};
    expect(Object.keys(servers)).toEqual([...SERVICES]);
    for (const service of SERVICES) {
      const env = servers[service]?.env ?? {};
      expect(env["AWS_ACCESS_KEY_ID"], service).toBe("ASIAEXPORTED");
      expect(env["AWS_PROFILE"], service).toBeUndefined();
      const policy = JSON.parse(env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as {
        permissions: { filesystem: unknown };
      };
      expect(policy.permissions.filesystem, service).toEqual({ read: [], write: [] });
    }
    for (const service of SERVICES) {
      expect(Object.keys(bundles()[0]?.servers ?? {})).not.toContain(service);
    }
  });

  test("each of the four starts it for an approved action and lists its own tool", async () => {
    for (const service of SERVICES) {
      const { mesh, clients } = await build(fakeAws());
      const tools = await mesh.listFirstPartyToolsForDispatcher(service);
      expect(Object.keys(tools ?? {}), service).toEqual([TOOL[service]]);
      expect(clients(), service).toHaveLength(1);
      await mesh.disconnect();
    }
  });

  test("asking whether one is configured asks AWS nothing", async () => {
    const aws = fakeAws();
    const { mesh } = await build(aws);
    const listing = (
      mesh as unknown as {
        firstPartyListing: Record<string, { configured(): Promise<boolean> }>;
      }
    ).firstPartyListing;
    for (const service of SERVICES) {
      expect(await listing[service]?.configured(), service).toBe(true);
    }
    expect(aws.calls).toEqual([]);
  });

  test("two callers at once share one export", async () => {
    const aws = fakeAws();
    const { mesh, clients } = await build(aws);
    await Promise.all([mesh.ensureAwsRunning(), mesh.ensureAwsRunning()]);
    expect(aws.exports()).toBe(1);
    expect(clients()).toHaveLength(1);
  });
});

describe("renewal", () => {
  test("five minutes before the end, once for two callers, and the bundle keeps running", async () => {
    let n = 0;
    const aws = fakeAws({
      now: () => now,
      exportReply: () => {
        n += 1;
        return n === 1 ? until(60) : replied(exportJson({ AccessKeyId: "ASIARENEWED" }));
      },
    });
    const { mesh, clients, bundles, generation, keyOf } = await build(aws, {
      secrets: {
        "aws.profile": "dev",
        "grafana.url": "https://g.example.com",
        "grafana.api_token": "t",
      },
    });
    await mesh.listToolsForDispatcher();
    const bundleGeneration = generation(LAZY_MESH.phase3Bundle);
    now = START + 55 * MINUTE - 1;
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(1);
    now = START + 55 * MINUTE;
    await Promise.all([mesh.ensureAwsRunning(), mesh.ensureAwsRunning()]);
    expect(aws.exports()).toBe(2);
    expect(clients()).toHaveLength(2);
    expect(clients()[0]?.stopped).toBe(true);
    expect(keyOf(clients()[1])).toBe("ASIARENEWED");
    expect(bundles()).toHaveLength(1);
    expect(bundles()[0]?.stopped).toBe(false);
    expect(generation(LAZY_MESH.phase3Bundle)).toBe(bundleGeneration);
    // The new one has no end.
    now = START + 10_000 * MINUTE;
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(2);
  });

  test("a short credential is used for a minute at least", async () => {
    const aws = fakeAws({ now: () => now, exportReply: () => until((now - START) / MINUTE + 3) });
    const { mesh, clients } = await build(aws);
    await mesh.ensureAwsRunning();
    now = START + MINUTE - 1;
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(1);
    now = START + MINUTE;
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(2);
  });

  test("a client stopped for idleness takes its renewal time with it", async () => {
    let n = 0;
    const aws = fakeAws({
      now: () => now,
      exportReply: () => {
        n += 1;
        return n === 1 ? until(60) : replied(exportJson());
      },
    });
    const { mesh, clients } = await build(aws);
    await mesh.ensureAwsRunning();
    await (mesh as unknown as { stopLazyClient(k: string): Promise<void> }).stopLazyClient(
      LAZY_MESH.aws,
    );
    await mesh.ensureAwsRunning();
    now = START + 56 * MINUTE;
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(2);
    expect(clients()[1]?.stopped).toBe(false);
  });
});

describe("a profile that cannot be used", () => {
  const ended = (): FakeAws => fakeAws({ now: () => now, exportReply: exited(255) });

  test("the other tools stay, and the reason is logged once", async () => {
    const aws = ended();
    const { mesh, warnings, clients } = await build(aws, {
      secrets: {
        "aws.profile": "dev",
        "grafana.url": "https://g.example.com",
        "grafana.api_token": "t",
      },
    });
    for (let i = 0; i < 2; i += 1) {
      expect(Object.keys(await mesh.listToolsForDispatcher())).toContain("grafana_grafana_list");
    }
    expect(warnings).toEqual([`{"serviceId":"aws"} ${AWS_PROFILE_REFUSALS.noCredential}`]);
    expect(aws.exports()).toBe(1);
    expect(clients()).toEqual([]);
  });

  test("an approved action is told why, for each service; the reason is still logged afterwards", async () => {
    const { mesh, warnings } = await build(ended());
    for (const service of SERVICES) {
      await expect(mesh.listFirstPartyToolsForDispatcher(service)).rejects.toThrow(
        AWS_PROFILE_REFUSALS.noCredential,
      );
    }
    expect(warnings).toEqual([]);
    await mesh.listToolsForDispatcher();
    expect(warnings).toHaveLength(1);
  });

  test("the model's door answers that aws is not available", async () => {
    const { mesh } = await build(ended());
    expect(await mesh.listFirstPartyServerTools("aws")).toBeUndefined();
    expect(mesh.toolsGenerationFor("aws")).toBe(-1);
  });

  test("it is asked again after five minutes, or at once after a sign-in", async () => {
    const aws = ended();
    const { mesh } = await build(aws);
    const refused = async (): Promise<number> => {
      await expect(mesh.ensureAwsRunning()).rejects.toThrow("gave no credential");
      return aws.exports();
    };
    expect(await refused()).toBe(1);
    now += 5 * MINUTE - 1;
    expect(await refused()).toBe(1);
    now += 1;
    expect(await refused()).toBe(2);
    mesh.restartServices(["athena"]);
    expect(await refused()).toBe(3);
  });

  test("a ledger that cannot be written fails the listing, and is not remembered", async () => {
    const aws = fakeAws();
    const { mesh, clients } = await build(aws);
    db.run("ALTER TABLE egress_ledger RENAME TO away");
    await expect(mesh.listToolsForDispatcher()).rejects.toThrow("egress_ledger");
    expect(aws.calls).toEqual([]);
    db.run("ALTER TABLE away RENAME TO egress_ledger");
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(1);
  });
});

describe("a sign-in while the credential is read", () => {
  for (const [name, old] of [
    ["the old credential", replied(exportJson({ AccessKeyId: "ASIAOLD" }))],
    ["the old refusal", exited(255)],
  ] as const) {
    test(`${name} is not kept: both callers get the new client`, async () => {
      const held = heldExport(old);
      const { mesh, clients, keyOf } = await build(fakeAws({ exportReply: held.exportReply }));
      const both = Promise.all([mesh.ensureAwsRunning(), mesh.ensureAwsRunning()]);
      await held.reading;
      mesh.restartServices(["aws"]);
      held.release();
      await both;
      expect(clients()).toHaveLength(1);
      expect(keyOf(clients()[0])).toBe("ASIAEXPORTED");
    });
  }

  test("a caller that comes after the sign-in does not wait for the old read", async () => {
    const held = heldExport(exited(255));
    const { mesh, clients } = await build(fakeAws({ exportReply: held.exportReply }));
    const first = mesh.ensureAwsRunning();
    await held.reading;
    mesh.restartServices(["aws"]);
    await mesh.ensureAwsRunning();
    expect(clients()).toHaveLength(1);
    held.release();
    await first;
    expect(clients()).toHaveLength(1);
  });

  test("a credential removed meanwhile installs nothing", async () => {
    const held = heldExport(replied(exportJson()));
    const { mesh, vault, clients } = await build(fakeAws({ exportReply: held.exportReply }));
    const first = mesh.ensureAwsRunning();
    await held.reading;
    await vault.delete("aws.profile");
    mesh.restartServices(["aws"]);
    held.release();
    await first;
    expect(clients()).toEqual([]);
  });
});
