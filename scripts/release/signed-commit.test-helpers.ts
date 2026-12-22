import type { GraphQLResponse } from "./signed-commit.ts";

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * The signature block GitHub returns for a commit IT built and signed, copied
 * from a live `gh api graphql` read of a real createCommitOnBranch commit.
 */
export const GITHUB_SIGNED = { isValid: true, state: "VALID", wasSignedByGitHub: true } as const;

/** A successful mutation response whose commit is properly signed. */
export const signedCommitResponse = (oid: string): GraphQLResponse => ({
  data: { createCommitOnBranch: { commit: { oid, url: "u", signature: GITHUB_SIGNED } } },
});
export const OID_HELLO_NL = "ce013625030ba8dba906f756967f9e9ca394464a";
