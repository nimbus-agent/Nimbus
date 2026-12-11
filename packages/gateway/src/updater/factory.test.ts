import { describe, expect, test } from "bun:test";
import { type DistributionChannel, resolveDistributionChannel } from "@nimbus-dev/sdk";
import type { Logger } from "pino";
import type { NimbusUpdaterToml } from "../config/nimbus-toml.ts";
import { DEFAULT_NIMBUS_UPDATER_TOML } from "../config/nimbus-toml.ts";
import { createUpdaterFromConfig, effectiveChannel } from "./factory.ts";
import type { UpdaterOptions } from "./updater.ts";

const noopLogger = {
  warn: () => {},
  info: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

const noopEmit = (): void => {};

const baseArgs = {
  currentVersion: "0.1.0",
  emit: noopEmit,
  logger: noopLogger,
  // Isolate construction tests from the test runner's own binary path: without
  // this, resolveDistributionChannel() reads the real process.execPath, so a bun
  // installed via Homebrew/Scoop would trip the channel gate and fail these tests.
  // The channel-gate test below opts back in by overriding to "homebrew".
  _channelOverride: null as DistributionChannel | null,
};

describe("createUpdaterFromConfig", () => {
  test("returns undefined when [updater].enabled = false", () => {
    const updaterCfg: NimbusUpdaterToml = {
      ...DEFAULT_NIMBUS_UPDATER_TOML,
      enabled: false,
    };
    const result = createUpdaterFromConfig({ ...baseArgs, updaterCfg });
    expect(result).toBeUndefined();
  });

  test("returns Updater when enabled and platform supported", () => {
    const updaterCfg: NimbusUpdaterToml = {
      ...DEFAULT_NIMBUS_UPDATER_TOML,
      enabled: true,
    };
    const result = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _platformOverride: "linux-x86_64",
    });
    expect(result).toBeDefined();
    expect(result?.getStatus().currentVersion).toBe("0.1.0");
    expect(result?.getStatus().configUrl).toBe(updaterCfg.url);
  });

  test("forwards recordUpdateEvent into the Updater it builds", () => {
    const updaterCfg: NimbusUpdaterToml = { ...DEFAULT_NIMBUS_UPDATER_TOML, enabled: true };
    const recordUpdateEvent: NonNullable<UpdaterOptions["recordUpdateEvent"]> = () => {};
    const result = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _platformOverride: "linux-x86_64",
      recordUpdateEvent,
    });
    // `opts` is private; reading it is the only way to see the wiring without driving a full
    // apply, which refuses up front while production supplies no installer (R1).
    const opts = (result as unknown as { opts: UpdaterOptions }).opts;
    expect(opts.recordUpdateEvent).toBe(recordUpdateEvent);
    expect(opts.invokeInstaller).toBeUndefined();
  });

  test("returns undefined and logs a warning when platform is unsupported", () => {
    const warnings: unknown[] = [];
    const captureLogger = {
      warn: (...args: unknown[]) => warnings.push(args),
      info: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as Logger;
    const updaterCfg: NimbusUpdaterToml = {
      ...DEFAULT_NIMBUS_UPDATER_TOML,
      enabled: true,
    };
    const result = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      logger: captureLogger,
      _platformOverride: undefined, // explicit "unsupported"
      _forceUnsupported: true,
    });
    expect(result).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test("returns undefined when running from a package-manager channel", () => {
    const updaterCfg: NimbusUpdaterToml = {
      ...DEFAULT_NIMBUS_UPDATER_TOML,
      enabled: true,
    };
    const result = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _channelOverride: "homebrew",
    });
    expect(result).toBeUndefined();
  });

  test("the desktop channel never builds an updater and says the desktop app updates itself", () => {
    const updaterCfg: NimbusUpdaterToml = { ...DEFAULT_NIMBUS_UPDATER_TOML, enabled: true };
    const reasons: string[] = [];
    const result = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _channelOverride: "desktop",
      onUnavailable: (r) => reasons.push(r),
    });
    expect(result).toBeUndefined();
    expect(reasons).toEqual([
      "Installed with the Nimbus desktop app — updates come through the app.",
    ]);
    expect(effectiveChannel("desktop", () => false)).toBe("desktop");
  });

  test("a stale msi channel with no MSI marker still builds the updater (matches the CLI's rule)", () => {
    const updaterCfg: NimbusUpdaterToml = { ...DEFAULT_NIMBUS_UPDATER_TOML, enabled: true };
    const stale = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _channelOverride: "msi",
      _msiInstalledOverride: () => false,
    });
    expect(stale).toBeDefined();
    const live = createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg,
      _channelOverride: "msi",
      _msiInstalledOverride: () => true,
    });
    expect(live).toBeUndefined();
  });

  test("every 'no updater' outcome reports a reason the RPC can show", () => {
    const reasons: string[] = [];
    const onUnavailable = (r: string): void => {
      reasons.push(r);
    };
    const on = { ...DEFAULT_NIMBUS_UPDATER_TOML, enabled: true };
    createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg: { ...on, enabled: false },
      onUnavailable,
    });
    createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg: on,
      _channelOverride: "msi",
      _msiInstalledOverride: () => true,
      onUnavailable,
    });
    createUpdaterFromConfig({
      ...baseArgs,
      updaterCfg: on,
      _forceUnsupported: true,
      onUnavailable,
    });
    expect(reasons).toHaveLength(3);
    expect(reasons[0]).toContain("[updater] enabled = false");
    expect(reasons[1]).toContain(".msi");
    expect(reasons[2]).toContain("no self-update build");
    // A built updater reports nothing.
    const built: string[] = [];
    createUpdaterFromConfig({ ...baseArgs, updaterCfg: on, onUnavailable: (r) => built.push(r) });
    expect(built).toEqual([]);
  });

  test("effectiveChannel corroborates only msi; other channels pass through unprobed", () => {
    let probed = 0;
    const probe = (): boolean => {
      probed += 1;
      return false;
    };
    expect(effectiveChannel("homebrew", probe)).toBe("homebrew");
    expect(effectiveChannel(null, probe)).toBeNull();
    expect(probed).toBe(0);
    expect(effectiveChannel("msi", probe)).toBeNull();
    expect(effectiveChannel("msi", () => true)).toBe("msi");
    expect(probed).toBe(1);
  });

  test("resolver returns null for a plain install path (default behavior unchanged)", () => {
    expect(resolveDistributionChannel({ env: {}, execPath: "/usr/bin/nimbus" })).toBeNull();
  });
});
