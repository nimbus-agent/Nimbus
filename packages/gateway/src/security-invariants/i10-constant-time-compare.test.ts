import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readSplitModule } from "../../test/helpers/security-invariants.ts";

describe("I10 — Constant-time compare helpers live in util/timing-safe-compare.ts", () => {
  test("extensions/verify-extensions.ts imports sha256HexEqualConstantTime from util/timing-safe-compare", async () => {
    const src = await read("packages/gateway/src/extensions/verify-extensions.ts");
    expect(src).toMatch(
      /import\s*\{\s*sha256HexEqualConstantTime\s*\}\s*from\s*["']\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
    );
  });

  test("updater/updater.ts imports sha256HexEqualConstantTime from util/timing-safe-compare", async () => {
    const src = await read("packages/gateway/src/updater/updater.ts");
    expect(src).toMatch(
      /import\s*\{\s*sha256HexEqualConstantTime\s*\}\s*from\s*["']\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
    );
  });

  test("ipc/http-auth.ts imports constantTimeStringEqual from util/timing-safe-compare", async () => {
    const src = await read("packages/gateway/src/ipc/http-auth.ts");
    expect(src).toMatch(
      /import\s*\{[^}]*\bconstantTimeStringEqual\b[^}]*\}\s*from\s*["']\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
    );
  });

  const DOOR = "packages/gateway/src/connectors/connector-writes/agent-door-runtime";
  const OWNER_ENABLE = "packages/gateway/src/ipc/connector-rpc-handlers/agent-writes-user-mcp.ts";
  for (const [file, importsIt, readWhole] of [
    [
      OWNER_ENABLE,
      /import\s*\{[^}]*constantTimeStringEqual[^}]*\}\s*from\s*["']\.\.\/\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
      () => read(OWNER_ENABLE),
    ],
    // The door's facade and every module of its folder are read together: one compare in all of them.
    [
      `${DOOR}/user-mcp-definition.ts`,
      /import\s*\{[^}]*constantTimeStringEqual[^}]*\}\s*from\s*["']\.\.\/\.\.\/\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
      () => readSplitModule(`${DOOR}.ts`),
    ],
  ] as const) {
    test(`${file} compares a definition hash with constantTimeStringEqual, never === or !==`, async () => {
      const src = await read(file);
      expect(src).toMatch(importsIt);
      // The CALL on a definition hash, not the bare name.
      const callsIn = (text: string): number =>
        stripComments(text).match(/constantTimeStringEqual\([^)]*\.definitionSha256[^)]*\)/g)
          ?.length ?? 0;
      expect(callsIn(src)).toBe(1);
      const whole = await readWhole();
      expect(callsIn(whole)).toBe(1);
      expect(whole).not.toMatch(/[!=]==\s*\w+(?:\.\w+)*\.definitionSha256/);
      expect(whole).not.toMatch(/\.definitionSha256\s*[!=]==/);
    });
  }

  test("connectors/connector-writes/agent-door-definition.ts compares definition hashes with constantTimeStringEqual, never === or !==", async () => {
    const src = await read(
      "packages/gateway/src/connectors/connector-writes/agent-door-definition.ts",
    );
    expect(src).toMatch(
      /import\s*\{[^}]*constantTimeStringEqual[^}]*\}\s*from\s*["']\.\.\/\.\.\/util\/timing-safe-compare(?:\.ts)?["']/,
    );
    // The CALL, at both comparison sites (the re-read approval and the listed hash), not the bare name.
    const calls =
      stripComments(src).match(/constantTimeStringEqual\([^)]*\.definitionSha256[^)]*\)/g) ?? [];
    expect(calls).toHaveLength(2);
    expect(src).not.toMatch(/[!=]==\s*\w+(?:\.\w+)*\.definitionSha256/);
    expect(src).not.toMatch(/\.definitionSha256\s*[!=]==/);
  });

  test("ipc/lan-pairing.ts does NOT define a local timingSafeEqual or constantTimeStringEqual", async () => {
    const src = await read("packages/gateway/src/ipc/lan-pairing.ts");
    expect(src).not.toMatch(/function\s+timingSafeEqual\s*\(/);
    expect(src).not.toMatch(/function\s+constantTimeStringEqual\s*\(/);
  });

  test("ipc/http-auth.ts does NOT define a local constantTimeStringEqual", async () => {
    const src = await read("packages/gateway/src/ipc/http-auth.ts");
    expect(src).not.toMatch(/function\s+constantTimeStringEqual\s*\(/);
  });
});
