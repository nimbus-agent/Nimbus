/** `owner/name` as GitHub allows it: never a path, never `.` or `..`. */
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export function isRepositoryName(value: string): boolean {
  return REPOSITORY.test(value) && !/\/\.{1,2}$/.test(value);
}

/**
 * `owner/name` from what a package calls its repository, github.com only: the shorthand
 * (`owner/name`, `github:owner/name`) and the `https`, `git`, `git+https`, `ssh` and
 * `git@github.com:` forms. Anything else is undefined, a longer path included.
 */
export function githubRepositoryOf(value: string): string | undefined {
  const text = value.trim().slice(0, 500);
  const path =
    /^(?:git\+)?(?:https?|git|ssh):\/\/(?:git@|www\.)?github\.com\/([^?#]+)/i.exec(text)?.[1] ??
    /^git@github\.com:([^?#]+)/i.exec(text)?.[1] ??
    /^(?:github:)?([^:?#]+)/i.exec(text)?.[1];
  const name = path?.replace(/\/$/, "").replace(/\.git$/i, "");
  return name !== undefined && isRepositoryName(name) ? name : undefined;
}
