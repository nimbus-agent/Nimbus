/**
 * Where the reference documents are for someone who has only the released binary. A message that
 * names `docs/cli-reference.md` sends that person to a folder they do not have; these are the same
 * files on the web (the address the documentation site links to).
 */
const REPO_DOCS = "https://github.com/nimbus-agent/Nimbus/blob/main/docs";

export const CLI_REFERENCE_URL = `${REPO_DOCS}/cli-reference.md`;
export const ENV_REFERENCE_URL = `${CLI_REFERENCE_URL}#environment-variables`;
export const SANDBOX_ASYMMETRY_URL = `${REPO_DOCS}/sandbox.md#platform-asymmetry`;
