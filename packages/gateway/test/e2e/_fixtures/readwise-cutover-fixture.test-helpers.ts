// The synthetic `com.nimbus.readwise` extension, its signed built-in registry and the loopback
// server that serves it, for the Readwise cutover e2e. It also reads the OS Vault when it is
// imported, to decide `SKIP_REAL_VAULT`: a real Readwise token there skips the cases that write one.

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { buildTestRegistry } from "../../../src/extensions/registry/__fixtures__/build-test-registry.ts";
import { testProfileFolders } from "../../../src/testing/platform-folders.ts";
import { createNimbusVault } from "../../../src/vault/factory.ts";
import { CLI_ENTRY, IS_CI, installedPackageDir, REPO, run } from "./confined-spawn.test-helpers.ts";
import {
  EXT_KEY,
  EXTENSION_ID,
  LEGACY,
  LEGACY_KEY,
} from "./readwise-vault-restore.test-helpers.ts";

/** Global constraint / ruling B4: the stored bytes of Readwise's resting cursor `{"pass":1}`. */
export const RESTING_CURSOR = "nimbus-readwise1:eyJwYXNzIjoxfQ";
export const OFFICIAL = "nimbus-official";
/** Unique per run: on macOS/Linux the cached publisher key lives in the machine-global keychain. */
export const PUBLISHER_ID = `e2e-rw-${randomUUID().slice(0, 8)}`;
export const SEEDED_ITEMS = [
  { type: "highlight", externalId: "101", title: "old 101" },
  { type: "highlight", externalId: "102", title: "old 102" },
  { type: "book", externalId: "book/7", title: "old book" },
];
export const ITEM_KEYS = SEEDED_ITEMS.map((i) => `${i.type} ${i.externalId}`).sort();

export function fakeToken(): string {
  return `${FAKE_TOKEN_PREFIX}${randomUUID()}`;
}
export function markerOf(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

const FAKE_TOKEN_PREFIX = "e2e-readwise-token-";

// ---------------------------------------------------------------------------------------------
// The synthetic `com.nimbus.readwise` extension and its fixture built-in registry (built once)
// ---------------------------------------------------------------------------------------------

/**
 * The scaffold's server plus `__nimbus_sync`. It returns the three items a bundled Readwise
 * indexed, under the SAME types and external ids, with titles that carry the cursor it was handed
 * and a digest of its credential env var (never the value). A cursor it was handed is echoed back
 * byte for byte; a first run answers with the resting cursor.
 */
const ENTRY_TS = `import { createHash } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createServer } from "./server.ts";

const marker = createHash("sha256")
  .update(process.env.READWISE_TOKEN ?? "<unset>")
  .digest("hex")
  .slice(0, 16);

const server = createServer();
server.registerTool(
  "__nimbus_sync",
  {
    description: "sync v1",
    inputSchema: {
      cursor: z.string().nullable(),
      depth: z.string(),
      historyFloorMs: z.number().optional(),
    },
  },
  async ({ cursor }) => {
    const seen = cursor ?? "<none>";
    const now = Date.now();
    const item = (type: string, externalId: string) => ({
      type,
      externalId,
      title: "migrated " + externalId + " " + marker + " from " + seen,
      modifiedAt: now,
      metadata: {},
    });
    const page = {
      status: "ok",
      items: [item("highlight", "101"), item("highlight", "102"), item("book", "book/7")],
      cursor: cursor ?? "${RESTING_CURSOR}",
      hasMore: false,
    };
    return { content: [{ type: "text", text: JSON.stringify(page) }] };
  },
);
await server.connect(new StdioServerTransport());
`;

const MANIFEST_EXTRA = {
  name: "Readwise",
  permissions: { network: [], filesystem: { read: [], write: [] } },
  credentials: { token: { env: "READWISE_TOKEN" } },
  sync: { contract: "1", intervalSeconds: 3600, itemTypes: ["highlight", "book"] },
};

interface Fixture {
  registryDir: string;
  rootKey: string;
  publisherKey: string;
}

export const fixtureTmp = mkdtempSync(join(tmpdir(), "nimbus-rwcut-fixture-"));
let fixturePromise: Promise<Fixture> | undefined;

/** Scaffold, replace the entry, bundle, publish into a signed registry folder. Built once per file. */
export function sharedFixture(): Promise<Fixture> {
  fixturePromise ??= (async () => {
    const scaffoldRoot = join(fixtureTmp, "scaffold");
    const project = join(scaffoldRoot, "readwise_ext");
    const bundle = join(fixtureTmp, "bundle", "index.js");
    mkdirSync(scaffoldRoot, { recursive: true });
    const scaffold = await run(["bun", CLI_ENTRY, "scaffold", "mcp", "readwise_ext"], scaffoldRoot);
    if (scaffold.code !== 0) {
      throw new Error(`scaffold exited ${scaffold.code}:\n${scaffold.stdout}\n${scaffold.stderr}`);
    }
    mkdirSync(join(project, "node_modules", "@modelcontextprotocol"), { recursive: true });
    symlinkSync(
      realpathSync(installedPackageDir("@modelcontextprotocol/sdk", join(REPO, "packages", "cli"))),
      join(project, "node_modules", "@modelcontextprotocol", "sdk"),
      "junction",
    );
    symlinkSync(
      realpathSync(installedPackageDir("zod", join(REPO, "packages", "cli"))),
      join(project, "node_modules", "zod"),
      "junction",
    );
    writeFileSync(join(project, "src", "index.ts"), ENTRY_TS, "utf8");
    const build = await run(
      ["bun", "build", "src/index.ts", "--target=bun", "--outfile", bundle],
      project,
    );
    if (build.code !== 0) {
      throw new Error(`bun build exited ${build.code}:\n${build.stdout}\n${build.stderr}`);
    }
    const registryDir = join(fixtureTmp, "official");
    const built = await buildTestRegistry(registryDir, {
      id: EXTENSION_ID,
      versions: [{ version: "1.0.0" }],
      publisherId: PUBLISHER_ID,
      manifestExtra: MANIFEST_EXTRA,
      entrySource: readFileSync(bundle, "utf8"),
    });
    return { registryDir, rootKey: built.rootKey, publisherKey: built.publisherKey };
  })();
  return fixturePromise;
}

/** The fixture continuity entry: the real ids and legacy key, the TEST key and root fingerprint. */
export function migrationFixture(f: Fixture, builtinUrl: string): Record<string, unknown> {
  return {
    builtin: { url: builtinUrl, rootKey: f.rootKey },
    continuityTable: [
      {
        legacyServiceId: LEGACY,
        extensionId: EXTENSION_ID,
        publisherKey: f.publisherKey,
        sourceRootFingerprint: publisherKeyFingerprint(f.rootKey),
        credentials: { token: LEGACY_KEY },
        // The sandbox seam: the fixture declares no network (the real entry names readwise.io).
        expectedPermissions: { network: [], read: [], write: [] },
        itemTypes: ["highlight", "book"],
        displayName: "Readwise",
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Loopback registry server — counts every request it is asked
// ---------------------------------------------------------------------------------------------

export interface RegistryServer {
  readonly url: string;
  readonly requests: string[];
  stop(): void;
}

export function serveRegistry(dir: string): RegistryServer {
  const root = resolve(dir);
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, "");
      requests.push(rel);
      const path = resolve(root, ...rel.split("/"));
      if (!path.startsWith(root + sep)) return new Response("not found", { status: 404 });
      const file = Bun.file(path);
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      return new Response(file);
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}/`,
    requests,
    stop: () => {
      void server.stop(true);
    },
  };
}

/** A loopback URL nothing listens on: a server is bound to learn a free port, then stopped. */
export async function deadRegistryUrl(): Promise<string> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = server.port;
  await server.stop(true);
  return `http://127.0.0.1:${String(port)}/`;
}

const ALLOW_REAL_VAULT = "NIMBUS_E2E_ALLOW_REAL_VAULT";

/**
 * On macOS and Linux the Vault is the machine-global keychain / keyring, so the describes below
 * clear and later restore the REAL `readwise.token` (and the `ext.` key). On a developer's machine
 * that holds a non-fixture value there, every describe is skipped — a killed run would lose it, and
 * a running Nimbus would sync with the fake one meanwhile — unless the owner opts in. Never on CI:
 * a CI keychain holds no real token, and a skip there would hide the test. Windows is unaffected:
 * its DPAPI Vault lives under each run's temp `configDir`.
 */
const realVaultHeld = await (async () => {
  if (process.platform === "win32" || IS_CI) return false;
  const probeDir = mkdtempSync(join(tmpdir(), "nimbus-rwcut-probe-"));
  try {
    const vault = await createNimbusVault({
      ...testProfileFolders(join(probeDir, "config"), join(probeDir, "data")),
      logDir: join(probeDir, "logs"),
      socketPath: join(probeDir, "gw.sock"),
      extensionsDir: join(probeDir, "extensions"),
      tempDir: join(probeDir, "tmp"),
      sandboxDir: join(probeDir, "sandbox"),
    });
    for (const key of [LEGACY_KEY, EXT_KEY]) {
      const value = await vault.get(key);
      if (value !== null && !value.startsWith(FAKE_TOKEN_PREFIX)) return true;
    }
    return false;
  } catch {
    // An unreadable Vault cannot be protected or harmed here; the gateway would fail by name.
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();
export const SKIP_REAL_VAULT = realVaultHeld && process.env[ALLOW_REAL_VAULT] !== "1";
if (SKIP_REAL_VAULT) {
  console.warn(
    `readwise-cutover e2e: SKIPPED -- this machine's Vault holds a real ${LEGACY_KEY} (or ` +
      `${EXT_KEY}), which these tests would clear and replace while they run. Set ` +
      `${ALLOW_REAL_VAULT}=1 to run them anyway; the value is restored afterwards.`,
  );
}
