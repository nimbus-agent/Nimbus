/**
 * `[azure_devops]`: which projects of the connected organization Nimbus reads.
 *
 * ```toml
 * [azure_devops]
 * projects = ["Payments", "Web Shop"]   # at most 200; without the line: every project the token can see
 * ```
 *
 * The section is refused whole when any of it is wrong, and a refusal is not "every project": a project that is
 * no longer listed is removed from the index, so a typing error must not remove one. A role pack cannot set it.
 */
import type { EffectiveSection } from "./layered-merge.ts";
import {
  loadStrictConfig,
  type StrictConfig,
  StrictSectionError,
  strictSections,
  strictStrings,
  strictTable,
} from "./strict-section.ts";

const SECTION = "azure_devops";
const MAX_PROJECTS = 200;
/** What Azure DevOps allows in a project's name; the connector refuses every call on a list with another. */
const MAX_NAME_LENGTH = 64;
const FORBIDDEN = /[\\/:*?"'<>;#${},+=[\]|\p{Cc}\u2028\u2029]/u;

function isProjectName(name: string): boolean {
  if (name.trim() === "" || name === "." || name === ".." || !name.isWellFormed()) return false;
  return name.length <= MAX_NAME_LENGTH && !FORBIDDEN.test(name);
}

export interface AzureDevopsConfig {
  /** The listed names as written; `null`: every project the token can see. */
  readonly projects: readonly string[] | null;
}

/** The config from the layered sections; throws `StrictSectionError`. */
export function readAzureDevopsConfig(sections: readonly EffectiveSection[]): AzureDevopsConfig {
  const all = strictSections(sections, SECTION);
  const [main] = all;
  if (main === undefined) return { projects: null };
  if (all.length > 1 || main.header !== SECTION || main.isArray) {
    throw new StrictSectionError(`only one [${SECTION}] table is known`);
  }
  const listed = strictTable(main, `[${SECTION}]`, ["projects"])["projects"];
  if (listed === undefined) return { projects: null };
  const projects = strictStrings(
    listed,
    `[${SECTION}].projects`,
    {
      max: MAX_PROJECTS,
      ok: isProjectName,
      expected: "a project name",
    },
    (name) => name.toLowerCase(),
  );
  if (projects.length === 0) {
    throw new StrictSectionError(`[${SECTION}].projects must name at least one project`);
  }
  return { projects };
}

/** Read per use, so a changed list takes effect on the next run. */
export function loadAzureDevopsConfig(configDir: string): StrictConfig<AzureDevopsConfig> {
  return loadStrictConfig(configDir, SECTION, readAzureDevopsConfig);
}
