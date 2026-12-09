import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { ServerSpec } from "../connectors/lazy-mesh/slot.ts";
import type { RuntimeLayout } from "../platform/runtime-layout.ts";
import { isSandboxWrapperOnlyEnv } from "../platform/sandbox/sandbox-policy.ts";
import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
  wrapHandshakeSpec,
} from "./handshake-spec.ts";

const DEV: RuntimeLayout = {
  execPath: join(process.cwd(), "bun.exe"),
  moduleDir: join(process.cwd(), "packages", "gateway", "src", "platform"),
  gatewayEntry: join(process.cwd(), "packages", "gateway", "src", "index.ts"),
};
const COMPILED: RuntimeLayout = {
  execPath: join(process.cwd(), "nimbus-gateway.exe"),
  moduleDir: "/$bunfs/root",
  gatewayEntry: "/$bunfs/root/index.ts",
};
// The inner spec is the sandbox wrapper's own (`__nimbus-sandbox <policy> -- <entry command>`):
// the handshake role sits outside it and must hand it on byte for byte.
const INNER: ServerSpec = {
  command: join(process.cwd(), "nimbus-gateway.exe"),
  args: ["__nimbus-sandbox", '{"p":"a b"}', "--", "bun", "-e", "x"],
  env: { PATH: "/usr/bin", NIMBUS_SANDBOX_OBSERVATION_LABEL: "{}" },
};
const OPTS = { declared: ["1", "2"], label: '{"extensionId":"com.x","version":"1.0.0"}' };

describe("the handshake env keys", () => {
  test("are named exactly as the handshake role reads them", () => {
    expect(HANDSHAKE_DECLARED_ENV).toBe("NIMBUS_HANDSHAKE_DECLARED");
    expect(HANDSHAKE_REASON_FILE_ENV).toBe("NIMBUS_HANDSHAKE_REASON_FILE");
    expect(HANDSHAKE_LABEL_ENV).toBe("NIMBUS_HANDSHAKE_LABEL");
  });

  test("are wrapper-only, so the sandbox wrapper strips any that got past the role", () => {
    expect(isSandboxWrapperOnlyEnv(HANDSHAKE_DECLARED_ENV)).toBe(true);
    expect(isSandboxWrapperOnlyEnv(HANDSHAKE_REASON_FILE_ENV)).toBe(true);
    expect(isSandboxWrapperOnlyEnv(HANDSHAKE_LABEL_ENV)).toBe(true);
  });
});

describe("wrapHandshakeSpec", () => {
  test("a compiled binary runs its own __nimbus-handshake role, the inner command and args appended verbatim", () => {
    const out = wrapHandshakeSpec(INNER, OPTS, COMPILED);
    expect(out.command).toBe(COMPILED.execPath);
    expect(out.args).toEqual(["__nimbus-handshake", INNER.command, ...INNER.args]);
  });

  test("a dev tree runs the role through the gateway entry", () => {
    const out = wrapHandshakeSpec(INNER, OPTS, DEV);
    expect(out.command).toBe(DEV.execPath);
    expect(out.args).toEqual([
      DEV.gatewayEntry,
      "__nimbus-handshake",
      INNER.command,
      ...INNER.args,
    ]);
  });

  test("keeps the inner env and adds the declared set (as JSON) and the label", () => {
    const out = wrapHandshakeSpec(INNER, OPTS, COMPILED);
    expect(out.env).toEqual({
      ...INNER.env,
      [HANDSHAKE_DECLARED_ENV]: '["1","2"]',
      [HANDSHAKE_LABEL_ENV]: OPTS.label,
    });
    expect(JSON.parse(out.env[HANDSHAKE_DECLARED_ENV] ?? "")).toEqual(["1", "2"]);
  });

  test("with no reasonFile, the reason key is absent", () => {
    const out = wrapHandshakeSpec(INNER, OPTS, COMPILED);
    expect(Object.hasOwn(out.env, HANDSHAKE_REASON_FILE_ENV)).toBe(false);
  });

  test("an inner value of any handshake key is dropped, never passed on", () => {
    const inner: ServerSpec = {
      ...INNER,
      env: {
        ...INNER.env,
        [HANDSHAKE_DECLARED_ENV]: '["stale"]',
        [HANDSHAKE_REASON_FILE_ENV]: "/stale/reason.json",
        [HANDSHAKE_LABEL_ENV]: "stale-label",
      },
    };
    const out = wrapHandshakeSpec(inner, OPTS, COMPILED);
    expect(out.env[HANDSHAKE_DECLARED_ENV]).toBe('["1","2"]');
    expect(out.env[HANDSHAKE_LABEL_ENV]).toBe(OPTS.label);
    expect(Object.hasOwn(out.env, HANDSHAKE_REASON_FILE_ENV)).toBe(false);
    expect(Object.values(out.env)).not.toContain('["stale"]');
    expect(Object.values(out.env)).not.toContain("/stale/reason.json");
    expect(Object.values(out.env)).not.toContain("stale-label");
  });

  test("refuses a relative reasonFile", () => {
    expect(() =>
      wrapHandshakeSpec(INNER, { ...OPTS, reasonFile: "reason.json" }, COMPILED),
    ).toThrow(/absolute/);
    expect(() =>
      wrapHandshakeSpec(INNER, { ...OPTS, reasonFile: "./x/reason.json" }, COMPILED),
    ).toThrow(/absolute/);
  });

  test("with a reasonFile, the reason key carries it", () => {
    const reasonFile = join(process.cwd(), "sandbox", "handshake-reason.json");
    const out = wrapHandshakeSpec(INNER, { ...OPTS, reasonFile }, COMPILED);
    expect(out.env[HANDSHAKE_REASON_FILE_ENV]).toBe(reasonFile);
  });

  test("does not mutate the inner spec", () => {
    const inner: ServerSpec = {
      command: INNER.command,
      args: [...INNER.args],
      env: { ...INNER.env },
    };
    wrapHandshakeSpec(inner, { ...OPTS, reasonFile: join(process.cwd(), "r") }, COMPILED);
    expect(inner).toEqual(INNER);
  });

  test("defaults to the live runtime layout", () => {
    const out = wrapHandshakeSpec(INNER, OPTS);
    expect(out.command).toBe(process.execPath);
    expect(out.args).toContain("__nimbus-handshake");
  });
});
