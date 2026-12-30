/**
 * The one form in which Nimbus writes the name of an Azure repository: `<organization>/<project>/<repository>` in
 * lower case, each part encoded as in an address. Azure DevOps does not tell upper from lower case, and people copy
 * the name from the address bar, from git and from the settings page.
 */

export const AZURE_ORG_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

/** One part of the name in that form. */
export const azureNamePart = (part: string): string =>
  encodeURIComponent(part.normalize("NFC").toLowerCase());

export function azureRepoName(org: string, project: string, repo: string): string {
  return [org, project, repo].map(azureNamePart).join("/");
}

/** One part of an address as it was meant, or null when it is empty or could lead somewhere else. */
export function decodedPathPart(raw: string): string | null {
  let part: string;
  try {
    part = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const plain = part.trim() !== "" && part !== "." && part !== ".." && !/[/\\]/.test(part);
  return plain ? part : null;
}

/** The three parts, encoded or not, brought to the one form; null for anything else. */
export function parseAzureRepoName(raw: string): string | null {
  const parts = raw.split("/").map(decodedPathPart);
  const [org, project, repo] = parts;
  if (parts.length !== 3 || !org || !project || !repo || !AZURE_ORG_NAME.test(org)) return null;
  return azureRepoName(org, project, repo);
}

const GIT_PATH = /^\/(?:DefaultCollection\/)?(?:([^/]+)\/)?_git\/([^/]+)(\/.*)?$/i;

/** What stands behind the organization in a repository's web address. Without a project both have the same name. */
export function azureGitPath(
  path: string,
): { readonly project: string; readonly repo: string; readonly rest: string } | null {
  const [, rawProject, rawRepo = "", rest = ""] = GIT_PATH.exec(path) ?? [];
  const repo = decodedPathPart(rawRepo);
  const project = rawProject === undefined ? repo : decodedPathPart(rawProject);
  return repo === null || project === null ? null : { project, repo, rest };
}
