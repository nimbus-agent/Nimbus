/**
 * The link to what an approved action made, read from the connector's own answer (pure: no imports,
 * D32(f)). Only an `https:` link of at most {@link OUTCOME_MAX} characters is taken, from the fields
 * below; anything else is `undefined`, never a guess.
 */

type Rec = Readonly<Record<string, unknown>>;

const OUTCOME_MAX = 512;

/** How many single-object wrappers are opened: monday.com has one (`item`), Linear two (`issueCreate.issue`). */
const WRAPPERS_MAX = 2;

/** `html_url` comes before `url`: GitHub answers with both, and its `url` is the API's address. */
const LINK_FIELDS = [
  "html_url",
  "web_url",
  "webUrl",
  "webViewLink",
  "htmlLink",
  "url",
  "permalink",
] as const;

const JIRA_SELF = /^(https:\/\/[^?#]+?)\/rest\/api\/[^/]+\/issue\/[^/]+$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
/** Atlassian's API host has no pages for people, so no link can be built from an address there. */
const ATLASSIAN_API = "https://api.atlassian.com/";

function isRecord(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asLink(v: unknown): string | undefined {
  return typeof v === "string" && v.length <= OUTCOME_MAX && v.startsWith("https://")
    ? v
    : undefined;
}

/** Jira answers a create with the issue's key and its API address: the page is `<site>/browse/<key>`. */
function jiraLink(r: Rec): string | undefined {
  const { key, self } = r;
  if (typeof key !== "string" || typeof self !== "string" || !JIRA_KEY.test(key)) return undefined;
  if (self.length > OUTCOME_MAX || self.startsWith(ATLASSIAN_API)) return undefined;
  const site = JIRA_SELF.exec(self)?.[1];
  return site === undefined ? undefined : asLink(`${site}/browse/${key}`);
}

/** Confluence answers with the site's address and the page's path in two fields. */
function confluenceLink(r: Rec): string | undefined {
  const links = r["_links"];
  if (!isRecord(links)) return undefined;
  const { base, webui } = links;
  if (typeof base !== "string" || typeof webui !== "string" || !webui.startsWith("/")) {
    return undefined;
  }
  return asLink(`${base}${webui}`);
}

function ownLink(r: Rec): string | undefined {
  for (const field of LINK_FIELDS) {
    const link = asLink(r[field]);
    if (link !== undefined) return link;
  }
  return jiraLink(r) ?? confluenceLink(r);
}

/** The one object an answer without an id of its own wraps; two of them would be a guess. */
function wrapped(r: Rec): Rec | undefined {
  if (r["id"] !== undefined) return undefined;
  const objects = Object.values(r).filter(isRecord);
  return objects.length === 1 ? objects[0] : undefined;
}

export function outcomeRefOf(answer: unknown): string | undefined {
  let at = isRecord(answer) ? answer : undefined;
  for (let depth = 0; at !== undefined && depth <= WRAPPERS_MAX; depth += 1) {
    const link = ownLink(at);
    if (link !== undefined) return link;
    at = wrapped(at);
  }
  return undefined;
}
