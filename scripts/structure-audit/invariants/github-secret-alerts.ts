// D60 (Phase 12, invariant I74): the secret GitHub found in a repository is neither asked for nor read.
//   `github-secret-asked`: only the connector's request file names GitHub's secret scanning.
//   `github-secret-hidden`: that file asks GitHub to leave the value out.
//   `github-secret-read`: the connector reads no key `secret` and none ending in `_comment`, where people paste secrets.
// Stated bound: a text scan; a key put together at run time evades it. The I74 test proves the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const REQUEST = `${G}connectors/github-security/alert-request.ts`;
const CONNECTOR = /^packages\/gateway\/src\/connectors\/github-security(?:-sync\.ts$|\/)/;
const HIDES = /\.set\("hide_secret", "true"\)/;
/** `x["secret"]`, `x.secret`, `const { secret } = x` and `const { secret: y } = x`; and any key `…_comment`. */
const READS = /\[["'`]secret["'`]\]|\.secret\b|\{[^{}]*\bsecret\b[^{}]*\}\s*=[^=>]|\w+_comment\b/g;

const isTest = (path: string): boolean => path.endsWith(".test.ts") || path.includes("/testing/");

function inFile(file: FileEntry): Violation[] {
  const path = file.relPath;
  const code = stripComments(file.contents);
  const found = (rule: string, pattern: RegExp): Violation[] =>
    [...code.matchAll(pattern)].map((m) => ({
      rule,
      file: path,
      line: code.slice(0, m.index).split("\n").length,
      snippet: m[0],
    }));
  return [
    ...(path === REQUEST ? [] : found("github-secret-asked", /secret-scanning/g)),
    ...(CONNECTOR.test(path) ? found("github-secret-read", READS) : []),
  ];
}

export function checkGithubSecretAlerts(files: readonly FileEntry[]): Violation[] {
  const scanned = files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath));
  const found = scanned.flatMap(inFile);
  const request = scanned.find((f) => f.relPath === REQUEST);
  if (!HIDES.test(stripComments(request?.contents ?? ""))) {
    const snippet = "hide_secret is not set";
    found.push({ rule: "github-secret-hidden", file: REQUEST, line: 1, snippet });
  }
  return found;
}
