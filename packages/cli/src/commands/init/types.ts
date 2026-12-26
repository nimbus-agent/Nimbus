/** The shapes `nimbus init` passes between its steps: what it was given, what happened, and what it may touch. */

import type { RoleStepDeps } from "../init-role.ts";

export type InitOptions = { cwd: string; configDir: string };

export type InitPlan =
  | { kind: "add-root"; repoRoot: string }
  | { kind: "already-configured"; repoRoot: string }
  | { kind: "no-repo" };

/**
 * Structural mirror of the gateway's `DemoSymbol`. Declared here rather than
 * imported because the CLI may not import gateway source — it reaches the
 * gateway over IPC only.
 */
export type DemoSymbolLike = { file: string; line: number; name: string };

/**
 * The tail of the gateway log, with the path it came from. `fatal` is the whole message of the error
 * that stopped the newest launch, when the log holds one.
 */
export type GatewayLogTail = {
  path: string;
  lines: readonly string[];
  fatal?: readonly string[];
};

/**
 * What actually happened. `runInit` derives both the report and the exit code
 * from this, so the two can never disagree.
 */
export type InitOutcome =
  /** Gateway reachable and the sync ran. `demo` is a hint, not a success criterion. */
  | { kind: "indexed"; demo: DemoSymbolLike | null }
  /** `--no-sync`: the config edit was the whole job. */
  | { kind: "config-only" }
  /** No git repository here, so nothing was indexed; `gatewayUp` is false under `--no-sync`. */
  | { kind: "no-repo"; gatewayUp: boolean }
  /** The gateway never came up. Nothing was indexed. `outsideRepo`: no config edit was made either. */
  | { kind: "gateway-unavailable"; outsideRepo?: true }
  /** A gateway is running but cannot see the new root until it restarts. */
  | { kind: "restart-required"; because?: RestartBlock }
  /** Gateway reachable, sync attempted and failed. */
  | { kind: "index-failed"; message: string };

/** Why `init` did not restart the running gateway, when it was not the user's own "no". */
export type RestartBlock =
  | { kind: "desktop-app" }
  | { kind: "cannot-start"; reason: string }
  | { kind: "stop-failed" }
  /** It restarted, and still has not loaded the folder. */
  | { kind: "still-not-loaded" }
  /** Its process is there, but it does not answer. */
  | { kind: "not-answering" };

/** The gateway's answer to `gateway.restartCheck`. */
export type RestartCheck = {
  /** It read this folder from nimbus.toml when it started. */
  rootLoaded: boolean;
  pendingApprovals: number;
  runningTasks: number;
  /** The desktop app is connected, and starts the gateway again by itself. */
  desktopApp: boolean;
};

export type InitDeps = {
  cwd: string;
  configDir: string;
  gatewayRunning: () => Promise<boolean>;
  /**
   * What a restart would mean now; null when the gateway could not say (an older one),
   * `"silent"` when its process is there but does not answer, and `"unreachable"` when the state
   * file is all that is left of it.
   */
  restartCheck: (repoRoot: string) => Promise<RestartCheck | "silent" | "unreachable" | null>;
  /** Why this command could not start the gateway again after stopping it, or null. */
  restartRefusal: () => string | null;
  /** The new gateway will ask for the vault passphrase. */
  restartNeedsPassphrase: () => boolean;
  /** "Restart the gateway now?"; cancel (Ctrl-C) is no. */
  confirmRestart: (preselectYes: boolean) => Promise<boolean>;
  /** Returns whether the running gateway is gone. */
  stopGateway: () => Promise<boolean>;
  /** Returns whether the gateway became reachable. */
  startGateway: () => Promise<boolean>;
  syncFilesystem: () => Promise<void>;
  demoSymbol: (repoRoot: string) => Promise<DemoSymbolLike | null>;
  /** Last few gateway log lines, or null when there is no log to show. */
  gatewayLogTail: () => GatewayLogTail | null;
  log: (line: string) => void;
  error: (line: string) => void;
  /**
   * `CliPlatformPaths.demo === true` (never the env var directly). The demo root is set up by
   * `nimbus demo`, not by `init`'s onboarding — which would call the refused `connector auth` and
   * write a `nimbus.toml` the seeder then overwrites — so `runInit` refuses outright when this is
   * `true`, before touching the gateway or the config file.
   */
  inDemoRoot: boolean;
  /** stdin and stdout are both a TTY — adoption prompts only then. */
  interactive: boolean;
  /** Offer to reuse local CLI logins (the `nimbus connector detect` walk, or a one-line count). */
  offerLocalAuth: (interactive: boolean) => Promise<void>;
  /** "Run the tour now?" — resolves true only on an explicit yes; cancel (Ctrl-C) is no. */
  confirmTour: () => Promise<boolean>;
  /** Runs `nimbus wow` in-process (shared streams/TTY). May throw anything, `CliExit` included. */
  runTour: () => Promise<void>;
  /** The "What do you do?" step's gateway calls and prompts (`init-role.ts`). */
  role: RoleStepDeps;
};
