import { afterEach, beforeEach, expect } from "bun:test";
import {
  type CredentialSpawners,
  ensureCredentialConnectorsRunning,
} from "../../../../src/connectors/lazy-mesh/credential-orchestration.ts";
import type { MeshSpawnContext } from "../../../../src/connectors/lazy-mesh/slot.ts";
import { createMockVault } from "../../../../src/vault/mock.ts";

export function makeCtx(): {
  ctx: MeshSpawnContext;
  vault: ReturnType<typeof createMockVault>;
} {
  const vault = createMockVault();
  const ctx: MeshSpawnContext = {
    vault,
    sandboxCwd: "/tmp/nimbus-test-sandbox",
    clearLazyIdle: () => undefined,
    getLazyClient: () => undefined,
    setLazyClient: () => undefined,
    bumpToolsEpoch: () => undefined,
    scheduleLazyDisconnect: () => undefined,
  };
  return { ctx, vault };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCredentialOrchestrationTests() {
  const spawnCalls: Array<string> = [];

  function makeRecorderSpawners(): CredentialSpawners {
    const make =
      (name: string) =>
      async (_ctx: MeshSpawnContext): Promise<void> => {
        spawnCalls.push(name);
      };
    return {
      ensureAppleMcp: make("apple"),
      ensureBitbucketMcp: make("bitbucket"),
      ensureCircleciMcp: make("circleci"),
      ensureConfluenceMcp: make("confluence"),
      ensureDiscordMcp: make("discord"),
      ensureGithubMcp: make("github"),
      ensureGitlabMcp: make("gitlab"),
      // Returns the ids it registered (F11 fault isolation), unlike its 24 siblings, so it needs
      // its own recorder rather than the void-returning `make`.
      ensureGoogleDriveMcp: async (_ctx: MeshSpawnContext): Promise<readonly string[]> => {
        spawnCalls.push("google-drive");
        return [];
      },
      ensureJenkinsMcp: make("jenkins"),
      ensureJiraMcp: make("jira"),
      ensureKubernetesMcp: make("kubernetes"),
      ensureLinearMcp: make("linear"),
      ensureMicrosoftBundleMcp: make("microsoft"),
      ensureNotionMcp: make("notion"),
      ensureObsidianMcp: make("obsidian"),
      ensurePagerdutyMcp: make("pagerduty"),
      ensurePhase3BundleMcp: make("phase3"),
      ensureSlackMcp: make("slack"),
      ensureZoomMcp: make("zoom"),
      ensureHubspotMcp: make("hubspot"),
      ensureMiroMcp: make("miro"),
      ensureCanvaMcp: make("canva"),
      ensureFigmaMcp: make("figma"),
    };
  }

  const recorderSpawners: CredentialSpawners = makeRecorderSpawners();

  async function runOrchestration(ctx: MeshSpawnContext): Promise<void> {
    await ensureCredentialConnectorsRunning(ctx, recorderSpawners);
  }

  beforeEach(() => {
    spawnCalls.length = 0;
  });

  afterEach(() => {
    spawnCalls.length = 0;
  });

  function expectRanToCompletion(): void {
    const names = spawnCalls.map((c) => c);
    expect(names).toContain("obsidian");
    expect(names).toContain("phase3");
  }

  return { spawnCalls, runOrchestration, expectRanToCompletion };
}
