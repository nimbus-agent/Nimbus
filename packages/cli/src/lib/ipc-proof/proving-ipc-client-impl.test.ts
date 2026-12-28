import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { deriveDemoPaths } from "../demo-root.ts";
import { type FakeProofGateway, startFakeProofGateway } from "./fake-proof-gateway.test-support.ts";
import { newNonce, proofKeyFileName } from "./proof-crypto.ts";
import {
  defaultProofKeyPath,
  GatewayProofError,
  ProvingIpcClient,
} from "./proving-ipc-client-impl.ts";

const SECRET = "never-sent-never-sent";
const fakes: FakeProofGateway[] = [];
const clients: ProvingIpcClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.disconnect();
  for (const f of fakes.splice(0)) await f.stop();
});

async function setup(opts: Parameters<typeof startFakeProofGateway>[0]) {
  const fake = await startFakeProofGateway(opts);
  fakes.push(fake);
  // The connect-time `cli` declaration has its own tests (`proving-ipc-client-kind.test.ts`); here every
  // frame the fake sees belongs to the proof.
  const client = new ProvingIpcClient(fake.socketPath, { keyPath: fake.keyPath, clientKind: null });
  clients.push(client);
  await client.connect();
  return { fake, client };
}

async function proofError(p: Promise<unknown>): Promise<GatewayProofError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GatewayProofError) return e;
    throw e;
  }
  throw new Error("expected a GatewayProofError");
}

describe("ProvingIpcClient", () => {
  test("a secret method is sent only after the proof completes", async () => {
    const key = newNonce();
    const { fake, client } = await setup({ serverKey: key });
    await client.call("vault.set", { key: "k", value: SECRET });
    expect(fake.methods()).toEqual(["session.prove", "session.proveClient", "vault.set"]);
  });

  test("a non-secret method sends no handshake", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    await client.call("gateway.ping", {});
    expect(fake.methods()).toEqual(["gateway.ping"]);
  });

  test("wrong key at the gateway → impostor, the secret never reaches it, and the client disconnects", async () => {
    const { fake, client } = await setup({ serverKey: newNonce(), clientKey: newNonce() });
    const closed = fake.closed();
    const e = await proofError(client.call("vault.set", { key: "k", value: SECRET }));
    expect(e.kind).toBe("impostor");
    expect(e.message).toBe(
      `Something other than your Nimbus gateway is answering on ${fake.socketPath}. The secret was not sent.`,
    );
    await closed;
    expect(fake.received()).not.toContain(SECRET);
    expect(fake.methods()).toEqual(["session.prove"]);
  });

  test("a gateway that refuses the proof → refused, and the secret is not sent", async () => {
    const { fake, client } = await setup({
      serverKey: newNonce(),
      proveError: "ERR_PROOF_REFUSED",
    });
    const e = await proofError(client.call("connector.auth", { service: "github", token: SECRET }));
    expect(e.kind).toBe("refused");
    expect(e.message).toBe("The Nimbus gateway refused the proof. The secret was not sent.");
    expect(fake.received()).not.toContain(SECRET);
    expect(fake.methods()).toEqual(["session.prove"]);
  });

  test.each([null, { proven: false }, { proven: "true" }, {}])(
    "a proveClient answer that is not proven:true (%j) → refused, and the secret is not sent",
    async (proveClientResult) => {
      const { fake, client } = await setup({ serverKey: newNonce(), proveClientResult });
      const e = await proofError(client.call("vault.set", { key: "k", value: SECRET }));
      expect(e.kind).toBe("refused");
      expect(fake.methods()).toEqual(["session.prove", "session.proveClient"]);
      expect(fake.received()).not.toContain(SECRET);
    },
  );

  test("a gateway with no proof key → unavailable, pointing at its log", async () => {
    const { fake, client } = await setup({
      serverKey: newNonce(),
      proveError: "ERR_PROOF_UNAVAILABLE",
    });
    const e = await proofError(client.call("vault.set", { key: "k", value: SECRET }));
    expect(e.kind).toBe("unavailable");
    expect(e.message).toContain("ipc proof: unavailable");
    expect(e.message).toContain("The secret was not sent.");
    expect(fake.received()).not.toContain(SECRET);
  });

  test("a gateway that does not know the proof methods → outdated, restart it", async () => {
    const { fake, client } = await setup({
      serverKey: newNonce(),
      proveError: "Method not found",
      proveErrorCode: -32601,
    });
    const e = await proofError(client.call("vault.set", { key: "k", value: SECRET }));
    expect(e.kind).toBe("outdated");
    expect(e.message).toContain("nimbus stop && nimbus start");
    expect(fake.received()).not.toContain(SECRET);
  });

  test("a process that never answers the proof → no-answer within the proof timeout, nothing sent", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), proveSilent: true });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, {
      keyPath: fake.keyPath,
      proofTimeoutMs: 150,
      requestTimeoutMs: 60_000,
    });
    clients.push(client);
    await client.connect();
    const closed = fake.closed();
    const started = Date.now();
    const e = await proofError(client.call("connector.auth", { service: "github", token: SECRET }));
    expect(e.kind).toBe("no-answer");
    expect(e.message).toContain(fake.socketPath);
    expect(Date.now() - started).toBeLessThan(5_000);
    await closed;
    expect(fake.received()).not.toContain(SECRET);
  });

  test("a connection that closes during the proof → connection-lost, nothing sent", async () => {
    const { fake, client } = await setup({ serverKey: newNonce(), closeOnProve: true });
    const e = await proofError(client.call("vault.set", { key: "k", value: SECRET }));
    expect(e.kind).toBe("connection-lost");
    expect(fake.received()).not.toContain(SECRET);
  });

  test("missing key file → key-missing, nothing sent", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    rmSync(fake.keyPath);
    const e = await proofError(client.call("connector.auth", { service: "github", token: SECRET }));
    expect(e.kind).toBe("key-missing");
    expect(e.message).toContain(fake.keyPath);
    expect(e.message).toContain("nimbus stop && nimbus start");
    // Every other reason a gateway could not publish its key is in its log, under one line.
    expect(e.message).toContain("ipc proof: unavailable");
    expect(fake.methods()).toEqual([]);
  });

  test("key file changed between the two reads → restarted", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), clientKey: newNonce() });
    fakes.push(fake);
    // The client reads the (wrong) key, the server proof fails, and by the re-read the file holds
    // another key: the gateway restarted under it.
    let reads = 0;
    const client = new ProvingIpcClient(fake.socketPath, {
      keyPath: fake.keyPath,
      readKeyFile: (p) => {
        reads++;
        if (reads === 2) fake.writeClientKey(newNonce());
        return readFileSync(p, "utf8");
      },
    });
    clients.push(client);
    await client.connect();
    const e = await proofError(client.call("vault.get", { key: "k" }));
    expect(reads).toBe(2);
    expect(e.kind).toBe("restarted");
  });

  test("two concurrent secret calls share one handshake", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    await Promise.all([
      client.call("vault.get", { key: "a" }),
      client.call("vault.get", { key: "b" }),
    ]);
    expect(fake.methods().filter((m) => m === "session.prove")).toHaveLength(1);
  });

  test("reconnect clears the proof", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    await client.call("vault.get", { key: "a" });
    // No wait for the old socket to close: @nimbus-dev/client 0.20 ignores its late close.
    await client.disconnect();
    await client.connect();
    await client.call("vault.get", { key: "b" });
    expect(fake.methods().filter((m) => m === "session.prove")).toHaveLength(2);
  });

  test("connect() on a live proven client does not re-prove", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    await client.call("vault.get", { key: "a" });
    await client.connect();
    await client.call("vault.get", { key: "b" });
    expect(fake.methods().filter((m) => m === "session.prove")).toHaveLength(1);
  });

  test("a server close clears the proof", async () => {
    const { fake, client } = await setup({ serverKey: newNonce(), closeAfterProof: true });
    const closed = fake.closed();
    await client.call("vault.get", { key: "a" }).catch(() => undefined);
    await closed;
    await new Promise((r) => setTimeout(r, 50));
    await client.connect();
    await client.call("vault.get", { key: "b" }).catch(() => undefined);
    expect(fake.methods().filter((m) => m === "session.prove")).toHaveLength(2);
  });

  test("the key file is read fresh for each proof", async () => {
    const first = newNonce();
    const { fake, client } = await setup({ serverKey: first });
    await client.call("vault.get", { key: "a" });
    // No wait for the old socket to close: @nimbus-dev/client 0.20 ignores its late close.
    await client.disconnect();
    fake.writeClientKey(newNonce()); // a stale or rotated file now: the next proof must fail
    await client.connect();
    const e = await proofError(client.call("vault.get", { key: "b" }));
    expect(["impostor", "restarted"]).toContain(e.kind);
  });

  test("a failed older proof never clears a newer one (white box: no socket ordering reaches it)", async () => {
    type Internals = { runProof: () => Promise<void>; proof: Promise<void> | undefined };
    const client = new ProvingIpcClient("unused-socket", { keyPath: "unused" });
    const inner = client as unknown as Internals;
    const ensure = (): Promise<void> =>
      (client as unknown as { ensureProven: () => Promise<void> }).ensureProven();
    let rejectOlder: (e: Error) => void = () => {};
    inner.runProof = () =>
      new Promise<void>((_, reject) => {
        rejectOlder = reject;
      });
    const older = ensure();
    inner.proof = undefined; // a close cleared it…
    inner.runProof = () => Promise.resolve(); // …and a reconnect started a newer proof
    const newer = ensure();
    rejectOlder(new Error("older attempt failed"));
    await older.catch(() => undefined);
    // Re-read through a fresh cast: TypeScript narrowed `inner.proof` at the assignment above.
    expect((client as unknown as Internals).proof).toBe(newer);
  });

  test("a proof from an older connection never counts on a newer one, even with no close event (white box)", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    await client.call("vault.get", { key: "a" });
    // The connection moved on without its close reaching onClose (a framing teardown, then a
    // reconnect before node:net delivered the late close).
    const real = (client as unknown as { transportGeneration: number }).transportGeneration;
    Object.defineProperty(client, "transportGeneration", { get: () => real + 1 });
    await client.call("vault.get", { key: "b" });
    expect(fake.methods().filter((m) => m === "session.prove")).toHaveLength(2);
  });

  test("a failed proof closes the connection the way a death does: close handlers run", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), clientKey: newNonce() });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, { keyPath: fake.keyPath });
    clients.push(client);
    await client.connect();
    const closed = new Promise<Error>((resolve) => client.onClose((e) => resolve(e)));
    expect((await proofError(client.call("vault.get", { key: "a" }))).kind).toBe("impostor");
    expect((await closed).message).toMatch(/proof/);
  });

  test("a proof that gives up after the connection moved on leaves the new one up (white box)", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), proveSilent: true });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, {
      keyPath: fake.keyPath,
      proofTimeoutMs: 50,
    });
    clients.push(client);
    await client.connect();
    const pending = proofError(client.call("vault.get", { key: "a" }));
    const real = (client as unknown as { transportGeneration: number }).transportGeneration;
    Object.defineProperty(client, "transportGeneration", { get: () => real + 100 });
    expect((await pending).kind).toBe("no-answer");
    expect(await client.call("gateway.ping", {})).toBeDefined();
  });

  test("a secret call while disconnected is the transport's error, with no key read", async () => {
    let reads = 0;
    const client = new ProvingIpcClient("unused-socket", {
      keyPath: "unused",
      readKeyFile: () => {
        reads++;
        return "";
      },
    });
    await expect(client.call("vault.get", {})).rejects.toThrow(/^IPC client is not connected$/);
    expect(reads).toBe(0);
  });

  test("a call's own timeout reaches the transport", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), proveSilent: true });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, {
      clientKind: null,
      requestTimeoutMs: 1_500,
    });
    clients.push(client);
    await client.connect();
    // The one method this fake never answers, sent as any other call.
    await expect(client.call("session.prove", {}, { timeoutMs: 50 })).rejects.toThrow(/\b50\s?ms/);
  });

  test("a request timeout shorter than the proof's still reads as no answer", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), proveSilent: true });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, {
      keyPath: fake.keyPath,
      requestTimeoutMs: 50,
    });
    clients.push(client);
    await client.connect();
    expect((await proofError(client.call("vault.get", { key: "a" }))).kind).toBe("no-answer");
  });

  test("a gateway error that merely says it timed out is refused, not no-answer", async () => {
    const { client } = await setup({
      serverKey: newNonce(),
      proveError: "IPC request timed out after 1ms",
    });
    expect((await proofError(client.call("vault.get", { key: "a" }))).kind).toBe("refused");
  });

  test("the no-answer message names the wait that actually ran out", async () => {
    const fake = await startFakeProofGateway({ serverKey: newNonce(), proveSilent: true });
    fakes.push(fake);
    const client = new ProvingIpcClient(fake.socketPath, {
      keyPath: fake.keyPath,
      requestTimeoutMs: 50,
    });
    clients.push(client);
    await client.connect();
    const e = await proofError(client.call("vault.get", { key: "a" }));
    expect(e.kind).toBe("no-answer");
    expect(e.message).toContain("within 50 ms");
    expect(e.message).not.toContain("10 s");
  });

  test("a proof that resolves after the connection moved on sends nothing (white box)", async () => {
    const { fake, client } = await setup({ serverKey: newNonce() });
    type Internals = { runProof: () => Promise<void> };
    const inner = client as unknown as Internals;
    const real = (client as unknown as { transportGeneration: number }).transportGeneration;
    inner.runProof = async () => {
      // The connection changes while the proof completes.
      Object.defineProperty(client, "transportGeneration", { get: () => real + 1 });
    };
    expect((await proofError(client.call("vault.get", { key: "a" }))).kind).toBe("connection-lost");
    expect(fake.methods()).not.toContain("vault.get");
  });

  test("demo paths resolve the demo gateway's key", () => {
    const sock = join("x", "s.sock");
    const real = {
      runtimeDir: join("r", "d"),
      baseConfigDir: join("r", "c"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join("r", "c"),
      dataDir: join("r", "d"),
      logDir: join("r", "l"),
      socketPath: sock,
      extensionsDir: join("r", "e"),
      tempDir: join("r", "t"),
      sandboxDir: join("r", "s"),
    };
    const demo = deriveDemoPaths(real);
    expect(defaultProofKeyPath(sock, demo)).toBe(
      join(demo.dataDir, proofKeyFileName(sock, process.platform)),
    );
    expect(demo.dataDir).not.toBe(real.dataDir);
  });
});
