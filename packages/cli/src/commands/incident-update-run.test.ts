import { describe, expect, test } from "bun:test";

import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import {
  parseUpdateArgs,
  runUpdateCommand,
  runUpdateWith,
  UPDATE_USAGE,
  type UpdateArgs,
  updateGatewayOptions,
} from "./incident-update.ts";

const REC = "inc_0123456789abcdef";

function parsed(argv: string[]): UpdateArgs {
  const a = parseUpdateArgs(argv);
  if (a === undefined) throw new Error(`fixture does not parse: ${argv.join(" ")}`);
  return a;
}

describe("updateGatewayOptions", () => {
  test("a send waits on the owner's answer: a human consent handler and the interactive budget", () => {
    expect(updateGatewayOptions(parsed([REC, "--send", "slack:C0123"]))).toEqual({
      consent: { kind: "human" },
      requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS,
    });
  });

  test("a synthesized draft waits on a model: the interactive budget and no consent handler", () => {
    expect(updateGatewayOptions(parsed([REC, "--synthesize"]))).toEqual({
      requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS,
    });
  });

  test("a plain draft and the queue take the connection defaults", () => {
    expect(updateGatewayOptions(parsed([REC]))).toBeUndefined();
    expect(updateGatewayOptions(parsed([REC, "--json"]))).toBeUndefined();
    expect(updateGatewayOptions(parsed(["--queued"]))).toBeUndefined();
  });
});

describe("runUpdateCommand", () => {
  test("an unparseable command prints the usage to stderr and exits 1, before any connection", async () => {
    const written: string[] = [];
    const real = process.stderr.write; // the exact original, restored in `finally`
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(runUpdateCommand(["--bogus"])).rejects.toMatchObject({ code: 1 });
    } finally {
      process.stderr.write = real;
    }
    expect(written.join("")).toBe(`${UPDATE_USAGE}\n`);
  });
});

describe("runUpdateWith failures", () => {
  test("a non-Error rejection is printed as its text with exit 1", async () => {
    const err: string[] = [];
    const c = {
      call: async (): Promise<never> => {
        throw "gateway went away";
      },
    };
    const code = await runUpdateWith(
      c as unknown as Parameters<typeof runUpdateWith>[0],
      parsed(["--queued"]),
      { out: () => {}, err: (s) => void err.push(s) },
      { readText: () => "", writeText: () => {} } as unknown as Parameters<typeof runUpdateWith>[3],
    );
    expect(code).toBe(1);
    expect(err).toEqual(["gateway went away\n"]);
  });
});
