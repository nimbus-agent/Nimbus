/**
 * The action type of the access draft's one read (Phase 12 Wave 4, invariant I72 (f), static D58): the
 * Terraform files the owner listed, from the GitHub connector's file reader. Declared here because the
 * dispatcher (`connectors/registry.ts`) must know the type. The dispatcher lets it reach only
 * {@link ACCESS_READ_TOOL_ID}, and only for a listed repository, its base branch and its listed files, so
 * the never-asked path can be spent on nothing else.
 */
export const ACCESS_READ_ACTION_TYPE = "github.access.read";
export const ACCESS_READ_TOOL_ID = "github_files_get";

/** One `[[access_review.terraform]]` entry. */
export interface AccessReadFiles {
  readonly repo: string;
  readonly base: string;
  readonly files: readonly string[];
}

export function isAccessReadActionType(actionType: string): boolean {
  return actionType === ACCESS_READ_ACTION_TYPE;
}

export function accessReadInput({ repo, base, files }: AccessReadFiles): Record<string, unknown> {
  const slash = repo.indexOf("/");
  return { owner: repo.slice(0, slash), repo: repo.slice(slash + 1), ref: base, paths: [...files] };
}

/** Whether `input` is exactly the read of one listed entry. */
export function isListedAccessRead(input: unknown, listed: readonly AccessReadFiles[]): boolean {
  const asked = JSON.stringify(input);
  return listed.some((entry) => JSON.stringify(accessReadInput(entry)) === asked);
}
