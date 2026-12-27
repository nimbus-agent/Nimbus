// The capabilities of a bound SyncContext that only the GitHub Actions sync has: reading its own stored
// runs, and knowing which GitHub repositories the owner named. Kept out of `sync-capabilities.ts`, which
// spreads them in.

import type { Database } from "bun:sqlite";
import { assertLayersReadable, layeredConfigText } from "../config/layered-config.ts";
import {
  type StoredCiRun,
  selectCiRunRepos,
  selectCiRunsAfter,
  selectGithubPrBranches,
} from "../index/ci-run-store.ts";
import { listAllWatchedGithubRepos } from "../servicecatalog/github-watched-repos.ts";

export interface CiRunSyncCapabilities {
  /** The repositories with stored runs on `webOrigin`, each in the spelling of its external ids. */
  ciRunRepos(webOrigin: string): string[];
  /** The next stored runs in external id order, of one repository or of all. */
  ciRunsAfter(opts: {
    readonly repoFull?: string;
    readonly after: string;
    readonly limit: number;
  }): StoredCiRun[];
  /** The head branches of the stored pull requests of one GitHub repository. */
  githubPrBranches(repoFull: string, webOrigin: string): string[];
  /**
   * Whether the owner named a repository: a declared service, a Backstage Component, `[github]
   * watch_repos`, or its name anywhere in the config text (so a value a section reader drops as malformed
   * still counts). `null` when the config cannot be read or there is no config folder: then nobody knows.
   */
  githubNamedRepos(): ((repoFull: string) => boolean) | null;
}

const NAME_CHAR = /[\w.-]/;
/** What may follow a whole name: also the `.git` of a clone address, or the dot that ends a sentence. */
const NAME_END = /^(?:\.git)?\.?(?![\w.-])/;

/** `text` holds `name` as a whole name, not as a part of a longer one. Both are lower case. */
function mentions(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const before = text[at - 1] ?? "";
    const after = text.slice(at + name.length, at + name.length + 6);
    if (!NAME_CHAR.test(before) && NAME_END.test(after)) return true;
  }
  return false;
}

function namedRepos(
  db: Database,
  configDir: string | undefined,
): ((repoFull: string) => boolean) | null {
  if (configDir === undefined) return null;
  let text: string;
  try {
    assertLayersReadable(configDir);
    text = (layeredConfigText(configDir) ?? "").toLowerCase();
  } catch {
    return null;
  }
  const listed = new Set(listAllWatchedGithubRepos(db, configDir).map((r) => r.toLowerCase()));
  return (repoFull) => {
    const name = repoFull.toLowerCase();
    return listed.has(name) || mentions(text, name);
  };
}

export function buildCiRunSyncCapabilities(
  db: Database,
  serviceId: string,
  opts: { readonly configDir?: string } = {},
): CiRunSyncCapabilities {
  const only = (what: string): void => {
    if (serviceId !== "github_actions") {
      throw new Error(`${what} is not available to "${serviceId}".`);
    }
  };
  return {
    ciRunRepos: (webOrigin) => {
      only("ciRunRepos");
      return selectCiRunRepos(db, serviceId, webOrigin);
    },
    ciRunsAfter: (o) => {
      only("ciRunsAfter");
      return selectCiRunsAfter(db, serviceId, o);
    },
    githubPrBranches: (repoFull, webOrigin) => {
      only("githubPrBranches");
      return selectGithubPrBranches(db, repoFull, webOrigin);
    },
    githubNamedRepos: () => {
      only("githubNamedRepos");
      return namedRepos(db, opts.configDir);
    },
  };
}

export function refusingCiRunSyncCapabilities(
  refuse: (what: string) => never,
): CiRunSyncCapabilities {
  return {
    ciRunRepos: () => refuse("ciRunRepos"),
    ciRunsAfter: () => refuse("ciRunsAfter"),
    githubPrBranches: () => refuse("githubPrBranches"),
    githubNamedRepos: () => refuse("githubNamedRepos"),
  };
}
