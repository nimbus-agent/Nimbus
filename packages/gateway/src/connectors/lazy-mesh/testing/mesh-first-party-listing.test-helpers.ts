import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";
import type { PlatformPaths } from "../../../platform/paths.ts";
import { createMockVault } from "../../../vault/mock.ts";
import { perServiceOAuthVaultKey } from "../../connector-vault.ts";
import { LazyDrainTracker } from "../drain.ts";
import { LazyConnectorMesh } from "../mesh.ts";
import type { LazyMcpSlot } from "../slot.ts";

export const realFetch = globalThis.fetch;

export const SCHEMA = { type: "object", properties: { name: { type: "string" } } };

export function slotWith(m: LazyConnectorMesh, slot: string, tools: Record<string, unknown>): void {
  const client = { listTools: () => Promise.resolve(tools), disconnect: () => Promise.resolve() };
  (m as unknown as { lazySlots: Map<string, LazyMcpSlot> }).lazySlots.set(slot, {
    client: client as unknown as MCPClient,
    idleTimer: undefined,
    drain: new LazyDrainTracker(),
  });
}

/** Every `ensure*Running` the listing map can call, replaced by a counter. */
export const ENSURE_METHODS = [
  "ensurePhase3BundleRunning",
  "ensureGoogleDriveRunning",
  "ensureMicrosoftBundleRunning",
  "ensureGithubRunning",
  "ensureGitlabRunning",
  "ensureSlackRunning",
  "ensureLinearRunning",
  "ensureJiraRunning",
  "ensureNotionRunning",
  "ensureConfluenceRunning",
  "ensureDiscordRunning",
  "ensureAppleRunning",
  "ensureAwsRunning",
  "ensureAzureDevopsRunning",
  "ensureObsidianRunning",
  "ensureBitbucketRunning",
  "ensureJenkinsRunning",
  "ensureCircleciRunning",
  "ensurePagerdutyRunning",
] as const;

export const ARGO = { "argocd.url": "https://argo.example.com", "argocd.token": "t" };

export const GOOGLE_TOOLS = {
  google_drive_gdrive_file_create: { description: "create", inputSchema: SCHEMA },
  gmail_gmail_draft_create: { description: "draft", inputSchema: SCHEMA },
};

/** A refresh-shaped token JSON: an expired access token a refresh WOULD exchange. */
export const EXPIRED_OAUTH = JSON.stringify({
  access_token: "a",
  refresh_token: "r",
  expires_at: 1,
});

export function driveOnly(): Record<string, string> {
  const key = perServiceOAuthVaultKey("google_drive");
  if (key === undefined) throw new Error("google_drive has a per-service key");
  return { [key]: EXPIRED_OAUTH };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMeshFirstPartyListingTests() {
  const roots: string[] = [];

  let mesh: LazyConnectorMesh | undefined;

  function makePaths(): PlatformPaths {
    const root = mkdtempSync(join(tmpdir(), "nimbus-mesh-fp-"));
    roots.push(root);
    return {
      runtimeDir: join(root, "data"),
      baseConfigDir: join(root, "config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(root, "config"),
      dataDir: join(root, "data"),
      logDir: join(root, "log"),
      socketPath: join(root, "sock"),
      extensionsDir: join(root, "ext"),
      tempDir: join(root, "tmp"),
      sandboxDir: join(root, "sandbox"),
    };
  }

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (mesh !== undefined) await mesh.disconnect();
    mesh = undefined;
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  async function build(opts: {
    allowed?: (s: string) => boolean;
    secrets?: Record<string, string>;
    /** Slot key -> tools that slot lists. */
    slots?: Record<string, Record<string, unknown>>;
    obsidianVaultPaths?: readonly string[];
  }) {
    const vault = createMockVault();
    for (const [k, v] of Object.entries(opts.secrets ?? {})) await vault.set(k, v);
    const m = new LazyConnectorMesh(makePaths(), vault, {
      ...(opts.allowed === undefined ? {} : { isConnectorAllowed: opts.allowed }),
      ...(opts.obsidianVaultPaths === undefined
        ? {}
        : { obsidianVaultPaths: opts.obsidianVaultPaths }),
    });
    mesh = m;
    const calls: string[] = [];
    const rec = m as unknown as Record<string, () => Promise<void>>;
    for (const name of ENSURE_METHODS) {
      rec[name] = async () => {
        calls.push(name);
      };
    }
    for (const [slot, tools] of Object.entries(opts.slots ?? {})) slotWith(m, slot, tools);
    return { m, ensures: () => calls.length, calls };
  }

  return {
    get mesh() {
      return mesh;
    },
    set mesh(value: typeof mesh) {
      mesh = value;
    },
    makePaths,
    build,
  };
}
