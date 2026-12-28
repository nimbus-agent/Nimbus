// ------------------------------------------------------------------ runInit

import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InitDeps } from "../init.ts";
export type Recorded = {
  /** Gateway methods the role step called, in order. */
  roleCalls: string[];
  /** Packs the role step installed. */
  installed: string[];
  out: string[];
  err: string[];
  started: number;
  synced: number;
  offered: boolean[];
  confirmedTour: number;
  ranTour: number;
  /** Call order across the offerLocalAuth/confirmTour/runTour trio, for ordering assertions. */
  order: string[];
};

export const ROLE_PACK_LIST = {
  profile: "default",
  installed: [],
  available: [
    {
      id: "pm",
      name: "Product",
      version: "1.0.0",
      description: "Decisions, glossary and catch-up for product work.",
      roles: ["product"],
      suggestedConnectors: ["slack", "jira"],
    },
  ],
  skipped: [],
};
export const ROLE_CATALOG = {
  agents: [],
  connectors: [
    { kind: "builtin", id: "slack", displayName: "Slack", signIn: "browser" },
    { kind: "builtin", id: "jira", displayName: "Jira", signIn: "atlassian" },
  ],
  suggestedConnectors: ["slack", "jira"],
  visibility: { basis: "all", packs: [], notes: [] },
};

/**
 * Runs `fn` with `CI` unset, restoring whatever value (or absence) it had before — even if `fn`
 * throws. Real CI runners (GitHub Actions included, and the Docker harness `verify:docker` runs
 * under) set `CI=true` ambiently, and every guard in `runInit` that reads it (`offerLocalAuth`,
 * the tour offer) would otherwise skip the exact code path a test means to exercise — so any test
 * that expects a TTY-only prompt to actually run needs this, not just the tests that assert the
 * guard itself. Without it, a test can pass on a developer shell that happens not to have `CI`
 * set and fail (or silently exercise the wrong branch) on every CI runner and the Docker harness.
 */
export async function withCiUnset(fn: () => Promise<void>): Promise<void> {
  const prev = process.env["CI"];
  delete process.env["CI"];
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env["CI"];
    else process.env["CI"] = prev;
  }
}

/** The inverse of `withCiUnset`, for tests that assert the `CI=true` guard itself. */
export async function withCiTrue(fn: () => Promise<void>): Promise<void> {
  const prev = process.env["CI"];
  process.env["CI"] = "true";
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env["CI"];
    else process.env["CI"] = prev;
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupInitTests() {
  let dir: string;

  let repo: string;

  let configDir: string;

  beforeEach(() => {
    // mkdtempSync for the root: atomic creation, random suffix, owner-only perms.
    // The children below are created inside it, so they inherit that protection.
    dir = mkdtempSync(join(tmpdir(), "nimbus-init-"));
    repo = join(dir, "repo");
    configDir = join(dir, "config");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(configDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeDeps(
    over: Partial<InitDeps> & {
      confirmTourAnswer?: boolean;
      runTourThrows?: () => never;
      /** What the "What do you do?" question answers, when it is asked. */
      roleAnswer?: string;
    } = {},
  ): { deps: InitDeps; rec: Recorded } {
    const { confirmTourAnswer, runTourThrows, roleAnswer: picked, ...depsOver } = over;
    const roleAnswer = picked ?? "engineering";
    const rec: Recorded = {
      roleCalls: [],
      installed: [],
      out: [],
      err: [],
      started: 0,
      synced: 0,
      offered: [],
      confirmedTour: 0,
      ranTour: 0,
      order: [],
    };
    const deps: InitDeps = {
      cwd: repo,
      configDir,
      gatewayRunning: async () => false,
      restartCheck: async () => null,
      restartRefusal: () => null,
      restartNeedsPassphrase: () => false,
      confirmRestart: async () => false,
      stopGateway: async () => true,
      startGateway: async () => {
        rec.started += 1;
        return true;
      },
      syncFilesystem: async () => {
        rec.synced += 1;
      },
      demoSymbol: async () => ({ file: "src/auth.ts", line: 42, name: "verifyToken" }),
      gatewayLogTail: () => ({
        path: join(dir, "data", "logs", "gateway-2026-07-29.log"),
        lines: ["initializing platform services", "starting embedding runtime"],
      }),
      log: (l) => rec.out.push(l),
      error: (l) => rec.err.push(l),
      inDemoRoot: false,
      interactive: false,
      offerLocalAuth: async (interactive) => {
        rec.offered.push(interactive);
        rec.order.push("offerLocalAuth");
      },
      confirmTour: async () => {
        rec.confirmedTour += 1;
        rec.order.push("confirmTour");
        return confirmTourAnswer ?? false;
      },
      runTour: async () => {
        rec.ranTour += 1;
        rec.order.push("runTour");
        if (runTourThrows) runTourThrows();
      },
      role: {
        interactive: false,
        log: (l) => rec.out.push(l),
        error: (l) => rec.err.push(l),
        call: async (method) => {
          rec.roleCalls.push(method);
          rec.order.push(method);
          if (method === "pack.list") return ROLE_PACK_LIST;
          if (method === "catalog.list") return ROLE_CATALOG;
          if (method === "connector.listStatus") return [];
          throw new Error(`unexpected ${method}`);
        },
        selectRole: async () => roleAnswer,
        installPack: async (id) => {
          rec.installed.push(id);
          rec.order.push("installPack");
          return 0;
        },
        confirmConnect: async () => false,
        connectorAuth: async () => {},
      },
      ...depsOver,
    };
    return { deps, rec };
  }

  return {
    get dir() {
      return dir;
    },
    get repo() {
      return repo;
    },
    get configDir() {
      return configDir;
    },
    fakeDeps,
  };
}
