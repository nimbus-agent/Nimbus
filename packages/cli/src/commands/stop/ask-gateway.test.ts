import { afterEach, describe, expect, test } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../../test/helpers/cli-mocks.ts";
import { askGatewayToStop, describeChanges } from "./ask-gateway.ts";

const GATEWAY = { pid: 4242, socketPath: FAKE_SOCKET_PATH };
const calls: { method: string; params: unknown }[] = [];
let disconnects = 0;
let constructions: RecordedClientConstruction[] = [];

/** A gateway that answers `gateway.stop` with `reply` (a function may also throw or never settle). */
function gatewayAnswers(reply: () => unknown, connect: () => Promise<void> = async () => {}): void {
  constructions = [];
  setFixture({
    clientConstructions: constructions,
    ipcClient: {
      connect,
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return await reply();
      },
      disconnect: async () => {
        disconnects += 1;
      },
    },
  });
}

afterEach(() => {
  clearFixture();
  calls.length = 0;
  disconnects = 0;
});

describe("asking the gateway to stop", () => {
  test("names the recorded gateway, and force only when it is meant", async () => {
    gatewayAnswers(() => ({ stopping: true, changes: [] }));
    expect(await askGatewayToStop(GATEWAY, false, 1_000)).toEqual({ stopping: true, changes: [] });
    await askGatewayToStop(GATEWAY, true, 1_000);
    expect(calls).toEqual([
      { method: "gateway.stop", params: { pid: 4242 } },
      { method: "gateway.stop", params: { pid: 4242, force: true } },
    ]);
    expect(constructions.map((c) => c.socketPath)).toEqual([FAKE_SOCKET_PATH, FAKE_SOCKET_PATH]);
    expect(disconnects).toBe(2);
  });

  test("a refusal comes back with what runs", async () => {
    const at = new Date(2026, 11, 29, 14, 2).getTime();
    gatewayAnswers(() => ({
      stopping: false,
      changes: [{ what: "Terraform apply", startedAt: at }],
    }));
    const answer = await askGatewayToStop(GATEWAY, false, 1_000);
    expect(answer?.stopping).toBe(false);
    expect(describeChanges(answer?.changes ?? [])).toBe("Terraform apply, started 14:02");
  });

  test("a refusal that names nothing still says that a change runs", async () => {
    gatewayAnswers(() => ({ stopping: false }));
    const answer = await askGatewayToStop(GATEWAY, false, 1_000);
    expect(answer).toEqual({ stopping: false, changes: [] });
    expect(describeChanges(answer?.changes ?? [])).toBe("an infrastructure change");
  });

  test("what a gateway sends is shown only as short plain text", async () => {
    gatewayAnswers(() => ({
      stopping: false,
      changes: [
        { what: "\u001b[2JTerraform\napply", startedAt: "yesterday" },
        { what: "x".repeat(200), startedAt: 8.64e15 + 1 },
        { what: 7 },
        null,
      ],
    }));
    const answer = await askGatewayToStop(GATEWAY, false, 1_000);
    const text = describeChanges(answer?.changes ?? []);
    expect(text).toBe(
      "[2JTerraformapply; an infrastructure change; an infrastructure change; an infrastructure change",
    );
  });

  test.each([
    ["an older gateway", () => Promise.reject(Object.assign(new Error("nope"), { code: -32601 }))],
    ["a gateway that is another one", () => Promise.reject(new Error("not this gateway"))],
    ["an answer that is no answer", () => "ok"],
    ["an answer without a verdict", () => ({ changes: [] })],
  ])("%s has no usable answer", async (_name, reply) => {
    gatewayAnswers(reply);
    expect(await askGatewayToStop(GATEWAY, false, 1_000)).toBeUndefined();
    expect(disconnects).toBe(1);
  });

  test("a gateway that cannot be reached has no usable answer", async () => {
    gatewayAnswers(
      () => undefined,
      () => Promise.reject(new Error("ENOENT")),
    );
    expect(await askGatewayToStop(GATEWAY, false, 1_000)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("a silent gateway is given up after the limit, wherever it falls silent", async () => {
    const never = (): Promise<never> => new Promise(() => {});
    const started = performance.now();
    gatewayAnswers(never);
    expect(await askGatewayToStop(GATEWAY, false, 40)).toBeUndefined();
    gatewayAnswers(() => ({ stopping: true, changes: [] }), never);
    expect(await askGatewayToStop(GATEWAY, false, 40)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(disconnects).toBe(2);
  });
});

test("several changes are listed one after the other", () => {
  const at = new Date(2026, 11, 29, 9, 5).getTime();
  expect(
    describeChanges([
      { what: "Terraform apply", startedAt: at },
      { what: "Kubernetes pod delete", startedAt: undefined },
    ]),
  ).toBe("Terraform apply, started 09:05; Kubernetes pod delete");
  expect(describeChanges([])).toBe("an infrastructure change");
});
