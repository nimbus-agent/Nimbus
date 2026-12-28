import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import {
  doctorPrintBriefing,
  doctorPrintCaptures,
  doctorPrintExtensionObservation,
  doctorPrintExtensions,
  doctorPrintMigrations,
  doctorPrintNotifications,
  doctorPrintRegistries,
  doctorPrintTrust,
} from "./doctor-core.ts";

/** What every gateway-backed check does with a refusal: the same rule, its own wording. */

type Check = (client: Pick<IPCClient, "call">) => Promise<number>;

const CHECKS: ReadonlyArray<readonly [string, Check, string]> = [
  ["notifications", doctorPrintNotifications, "Notifications: status check failed"],
  ["captures", doctorPrintCaptures, "MCP capture sink: status check failed"],
  ["briefing", doctorPrintBriefing, "Morning briefing: status check failed"],
  ["extensions", doctorPrintExtensions, "Extensions: status check failed"],
  ["observation", doctorPrintExtensionObservation, "Extensions: network observation check failed"],
  ["registries", doctorPrintRegistries, "Extension registries: status check failed"],
  ["trust", doctorPrintTrust, "Trust feed: status check failed"],
  ["migrations", doctorPrintMigrations, "Connector migration: status check failed"],
];

function rejecting(reason: unknown): Pick<IPCClient, "call"> {
  return {
    call: async <T>(): Promise<T> => {
      throw reason;
    },
  };
}

const out = captureOutput();
afterAll(() => out.restore());

describe.each(CHECKS)("the %s check", (_name, check, failed) => {
  beforeEach(() => out.reset());

  it("is quiet when the gateway does not serve the method", async () => {
    expect(await check(rejecting(Object.assign(new Error("nope"), { code: -32601 })))).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("warns, with the reason, on any other failure, even one that is not an Error", async () => {
    expect(await check(rejecting("socket closed"))).toBe(1);
    expect(out.stdout.trim()).toBe(`[warn] ${failed} (socket closed).`);
  });
});

describe("a reply the check cannot read", () => {
  beforeEach(() => out.reset());

  it.each([
    ["notifications", doctorPrintNotifications, "[warn] Notifications: "],
    ["captures", doctorPrintCaptures, "[warn] MCP capture sink: "],
    ["briefing", doctorPrintBriefing, "[warn] Morning briefing: unexpected status reply"],
  ] as const)("is a warning from the %s check, not a thrown error", async (_n, check, line) => {
    expect(await check({ call: async <T>(): Promise<T> => null as T })).toBe(1);
    expect(out.stdout).toStartWith(line);
  });
});
