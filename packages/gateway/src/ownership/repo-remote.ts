import { dirname } from "node:path";
import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { azureGitPath, parseAzureRepoName } from "../util/azure-repo-name.ts";
import { stripAffixChars } from "../util/strip-affixes.ts";

export type RemoteRef = { readonly service: string; readonly ownerName: string };
export type RemoteSpawn = typeof Bun.spawn;

const GIT_TIMEOUT_MS = 30_000;

const HOST_TO_SERVICE: ReadonlyMap<string, string> = new Map([
  ["github.com", "github"],
  ["gitlab.com", "gitlab"],
  ["bitbucket.org", "bitbucket"],
]);

/** Mirrors `runGit` in `connectors/blame-index-sync.ts`: I1 env scoping, a
 * bounded timeout, and a catch that degrades to an empty result rather than
 * throwing (AbortError, git not on PATH, spawn failure). */
async function runGit(
  root: string,
  args: readonly string[],
  spawn: RemoteSpawn,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  try {
    const proc = spawn(["git", "-C", root, ...args], {
      env: extensionProcessEnv(extraEnv),
      stdout: "pipe",
      stderr: "pipe",
      // See `connectors/blame-index-sync.ts`: the detached Gateway has no console, so an
      // unhidden child pops a visible window on Windows.
      windowsHide: true,
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
    const code = await proc.exited;
    const out = await new Response(proc.stdout).text();
    return { code, out };
  } catch {
    return { code: 1, out: "" };
  }
}

const AZURE_SSH_HOSTS: ReadonlySet<string> = new Set([
  "ssh.dev.azure.com",
  "vs-ssh.visualstudio.com",
]);
const AZURE_OLD_HOST = /^([a-z0-9-]+)\.visualstudio\.com$/;

/** The repository a remote of Azure Repos names; undefined for a host that is not Azure's. */
function azureRemote(host: string, path: string): RemoteRef | null | undefined {
  let name: string | null;
  if (AZURE_SSH_HOSTS.has(host)) {
    const [version, ...parts] = stripAffixChars(path, "/").split("/");
    name = version === "v3" ? parseAzureRepoName(parts.join("/")) : null;
  } else {
    const oldOrg = AZURE_OLD_HOST.exec(host)?.[1];
    if (oldOrg === undefined && host !== "dev.azure.com") return undefined;
    const [, org = "", ...rest] = (oldOrg === undefined ? path : `/${oldOrg}${path}`).split("/");
    const at = azureGitPath(`/${rest.join("/")}`);
    name =
      at === null || !["", "/"].includes(at.rest)
        ? null
        : parseAzureRepoName([org, at.project, at.repo].map(encodeURIComponent).join("/"));
  }
  return name === null ? null : { service: "azure_devops", ownerName: name };
}

/** `host` + `owner/name` from an ssh or https remote URL; null if the host is
 * not one we can form a `repo` entity id for, or the path is not `owner/name`.
 * `extraHosts` adds configured self-hosted hosts (host to service) to the SaaS table. */
export function parseRemoteUrl(
  url: string,
  extraHosts?: ReadonlyMap<string, string>,
): RemoteRef | null {
  const raw = url.trim();
  if (raw === "") return null;

  let host: string;
  let path: string;
  const sshMatch = /^[^@\s]+@([^:\s]+):(.+)$/.exec(raw);
  if (sshMatch?.[1] !== undefined && sshMatch[2] !== undefined) {
    host = sshMatch[1];
    path = sshMatch[2];
  } else {
    try {
      const u = new URL(raw);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }

  const lowered = host.toLowerCase();
  const azure = azureRemote(lowered, path);
  if (azure !== undefined) return azure;
  // `extraHosts` is the owner's configured self-hosted forge hosts (exact, lower-case hostnames
  // from `configuredForgeHosts`); the built-in table wins, and a host in neither never maps.
  const service = HOST_TO_SERVICE.get(lowered) ?? extraHosts?.get(lowered);
  if (service === undefined) return null;

  // A linear scan, not `.replace(/\/+$/, "")`: that trailing-anchored form is
  // retried from every start offset, so a long run of slashes that does not
  // reach the end backtracks quadratically (Sonar `typescript:S8786`). Remote
  // URLs come from `git remote -v` in a repo the user may not control.
  let p = stripAffixChars(path, "/");
  if (p.toLowerCase().endsWith(".git")) p = p.slice(0, -4);
  const parts = p.split("/").filter((s) => s !== "");
  if (parts.length !== 2) return null;
  return { service, ownerName: `${parts[0] ?? ""}/${parts[1] ?? ""}` };
}

/**
 * `origin` when present; otherwise the SOLE remote if there is exactly one.
 *
 * Two-or-more without `origin` returns null on purpose. In a fork workflow
 * `origin` is the user's fork and `upstream` is canonical, so "pick the first"
 * binds a service to the wrong repository — and does it silently, which is a
 * worse failure than no binding. Ambiguity fails closed rather than guessing.
 */
export function selectRemoteName(names: readonly string[]): string | null {
  if (names.includes("origin")) return "origin";
  return names.length === 1 ? (names[0] ?? null) : null;
}

async function chosenRemoteUrl(
  root: string,
  spawn: RemoteSpawn,
  extraEnv: Record<string, string>,
): Promise<string | null> {
  const listed = await runGit(root, ["remote"], spawn, extraEnv);
  if (listed.code !== 0) return null;
  const names = listed.out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const chosen = selectRemoteName(names);
  if (chosen === null) return null;
  const url = await runGit(root, ["remote", "get-url", chosen], spawn, extraEnv);
  if (url.code !== 0) return null;
  const trimmed = url.out.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The URL of the remote {@link selectRemoteName} chooses for the repository AT `root`, trimmed, or
 * null (no remote, an ambiguous set, a git failure, an empty URL, or `root` not itself a repository).
 * git runs with `GIT_CEILING_DIRECTORIES` set to `root`'s parent, so a broken or empty `root/.git`
 * never makes git answer for an enclosing checkout (a `.git` file, as a worktree has, still resolves).
 * The URL can carry a credential (`https://user:token@host/…`): a caller derives what it needs from
 * it and drops it, never logging or storing it.
 */
export function remoteUrlOf(root: string, spawn: RemoteSpawn = Bun.spawn): Promise<string | null> {
  return chosenRemoteUrl(root, spawn, { GIT_CEILING_DIRECTORIES: dirname(root) });
}

export async function resolveRepoRemote(
  root: string,
  spawn: RemoteSpawn = Bun.spawn,
  extraHosts?: ReadonlyMap<string, string>,
): Promise<RemoteRef | null> {
  const url = await chosenRemoteUrl(root, spawn, {});
  return url === null ? null : parseRemoteUrl(url, extraHosts);
}
