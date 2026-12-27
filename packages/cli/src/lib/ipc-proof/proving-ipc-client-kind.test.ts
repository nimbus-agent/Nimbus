/**
 * Ruling P1 (customer-data guard, I67): every CLI connection declares `cli` as its first frame, in
 * `ProvingIpcClient.connect()`, because the gateway masks customer identifiers for every connection that has
 * not declared an owner kind. Driven against a fake gateway on a real socket.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { declareCliClientKind } from "../declare-client-kind.ts";
import { type FakeProofGateway, startFakeProofGateway } from "./fake-proof-gateway.test-support.ts";
import { newNonce } from "./proof-crypto.ts";
import { ProvingIpcClient, type ProvingIpcClientOptions } from "./proving-ipc-client-impl.ts";

const fakes: FakeProofGateway[] = [];
const clients: ProvingIpcClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.disconnect();
  for (const f of fakes.splice(0)) await f.stop();
});

async function connected(
  fakeOpts: Partial<Parameters<typeof startFakeProofGateway>[0]> = {},
  clientOpts: ProvingIpcClientOptions = {},
): Promise<{ fake: FakeProofGateway; client: ProvingIpcClient }> {
  const fake = await startFakeProofGateway({ serverKey: newNonce(), ...fakeOpts });
  fakes.push(fake);
  const client = new ProvingIpcClient(fake.socketPath, { keyPath: fake.keyPath, ...clientOpts });
  clients.push(client);
  await client.connect();
  return { fake, client };
}

/** The params of every `session.declareKind` frame the fake received. */
function declarations(fake: FakeProofGateway): unknown[] {
  return fake
    .received()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { method: string; params?: unknown })
    .filter((m) => m.method === "session.declareKind")
    .map((m) => m.params);
}

describe("ProvingIpcClient declares its kind on connect", () => {
  test("the first frame on a connection is session.declareKind { kind: cli }", async () => {
    const { fake, client } = await connected();
    await client.call("index.searchRanked", { name: "x" });
    expect(fake.methods()).toEqual(["session.declareKind", "index.searchRanked"]);
    expect(declarations(fake)).toEqual([{ kind: "cli" }]);
  });

  test("a command that also declares cli itself sends no second frame and gets the gateway's answer", async () => {
    const { fake, client } = await connected();
    expect(await client.call("session.declareKind", { kind: "cli" })).toEqual({ ok: true });
    await declareCliClientKind(client);
    expect(fake.methods()).toEqual(["session.declareKind"]);
  });

  test("a declaration of another kind goes to the gateway, not answered from the cli one", async () => {
    const { fake, client } = await connected();
    await client.call("session.declareKind", { kind: "editor" });
    expect(declarations(fake)).toEqual([{ kind: "cli" }, { kind: "editor" }]);
  });

  test("a gateway without session.declareKind (Method not found) still connects; a repeat sees the same error", async () => {
    const { fake, client } = await connected({ unknownMethods: ["session.declareKind"] });
    await client.call("gateway.ping", {});
    expect(fake.methods()).toEqual(["session.declareKind", "gateway.ping"]);
    await expect(client.call("session.declareKind", { kind: "cli" })).rejects.toThrow(
      "Method not found",
    );
    await declareCliClientKind(client); // best-effort: swallowed
    expect(fake.methods()).toEqual(["session.declareKind", "gateway.ping"]);
  });

  test("a gateway that never answers the declaration does not hold the connect past the proof timeout", async () => {
    const { fake } = await connected(
      { silentMethods: ["session.declareKind"] },
      { proofTimeoutMs: 50 },
    );
    expect(fake.methods()).toEqual(["session.declareKind"]);
  });

  test("a declaration that got no answer is not reused: a later explicit cli declaration is sent", async () => {
    const { fake, client } = await connected(
      { silentMethods: ["session.declareKind"] },
      { proofTimeoutMs: 50 },
    );
    expect(declarations(fake)).toEqual([{ kind: "cli" }]);
    // The explicit call goes to the wire; this fake never answers it either, so it is best-effort here.
    void client.call("session.declareKind", { kind: "cli" }).catch(() => undefined);
    for (let i = 0; i < 200 && declarations(fake).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(declarations(fake)).toEqual([{ kind: "cli" }, { kind: "cli" }]);
  });

  test("clientKind: null (the MCP adapter, which declares mcp itself) sends nothing on connect", async () => {
    const { fake, client } = await connected({}, { clientKind: null });
    await client.call("session.declareKind", { kind: "mcp" });
    expect(declarations(fake)).toEqual([{ kind: "mcp" }]);
  });

  test("a different kind asked for explicitly is sent as is (the gateway keeps the first)", async () => {
    const { fake, client } = await connected();
    await client.call("session.declareKind", { kind: "mcp" });
    expect(declarations(fake)).toEqual([{ kind: "cli" }, { kind: "mcp" }]);
  });

  test("a second connect on a live connection does not declare again; a reconnect does", async () => {
    const { fake, client } = await connected();
    await client.connect();
    expect(declarations(fake)).toEqual([{ kind: "cli" }]);
    await client.disconnect();
    await client.connect();
    expect(declarations(fake)).toEqual([{ kind: "cli" }, { kind: "cli" }]);
  });
});
