// Static invariant rule D57: who may open the sealed vault and read the machine's key (I71).
// docs/SECURITY-INVARIANTS.md describes the rule in the I71 section.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Each clause names code by what it spells, in comment-stripped gateway source; test files are not
// scanned. (a) `openSealedVault` and its module only in `vault/factory.ts`; (b) `readMachineKey` and
// `SealedFileVault` only inside `vault/sealed-file/`; (c) `CREDENTIALS_DIRECTORY` only in
// `machine-key.ts`, which removes it; (d) the passphrase descriptor's variable only in
// `passphrase-source.ts`, which removes it, and in the sandbox's strip list; (e) the setup role's
// sentinel only in `runtime-layout.ts`; (f) every `Bun.spawn`/`Bun.spawnSync` call names `env`: without
// it Bun hands the child the environment the process was STARTED with, so a variable (c) or (d) removed
// would still reach it. Node's `spawn` does not.
// STATED BOUND: a composed name or an alias made inside an allowed file evades a text scan.
const SRC = "packages/gateway/src/";
const FOLDER = `${SRC}vault/sealed-file/`;

type Clause = { readonly rule: string; readonly re: RegExp; readonly allowed: readonly string[] };

const CLAUSES: readonly Clause[] = [
  {
    rule: "sealed-vault-one-opener",
    re: /\bopenSealedVault\b|sealed-file\/open-sealed-vault/g,
    allowed: [`${SRC}vault/factory.ts`, `${FOLDER}open-sealed-vault.ts`],
  },
  {
    rule: "sealed-vault-key-confined",
    re: /\breadMachineKey\b|\bSealedFileVault\b|sealed-file\/(?:machine-key|sealed-file-vault)/g,
    allowed: [FOLDER],
  },
  {
    rule: "systemd-credential-confined",
    re: /\bCREDENTIALS_DIRECTORY\b/g,
    allowed: [`${FOLDER}machine-key.ts`],
  },
  {
    rule: "vault-passphrase-fd-confined",
    re: /\bNIMBUS_VAULT_PASSPHRASE_FD\b|\bPASSPHRASE_FD_ENV\b/g,
    allowed: [`${FOLDER}passphrase-source.ts`, `${SRC}platform/sandbox/sandbox-policy.ts`],
  },
  {
    rule: "vault-setup-role-confined",
    re: /__nimbus-vault-setup/g,
    allowed: [`${SRC}platform/runtime-layout.ts`],
  },
];

const QUOTES = "\"'`";

/** Where the string that opens at `i` closes. A template's `${...}` counts as its text. */
function endOfString(code: string, i: number): number {
  const quote = code[i];
  let end = i + 1;
  while (end < code.length && code[end] !== quote) end += code[end] === "\\" ? 2 : 1;
  return end;
}

/**
 * The text a call's options object holds itself, from just after the call's opening parenthesis: no
 * strings, and nothing nested, so an `env` that is a word in the command or sits behind a condition
 * does not count.
 */
function ownOptions(code: string, start: number): string {
  let depth = 1;
  let own = "";
  let inObject = false;
  for (let i = start; i < code.length && depth > 0; i += 1) {
    const ch = code[i] ?? "";
    if (QUOTES.includes(ch)) {
      i = endOfString(code, i);
      continue;
    }
    if (")]}".includes(ch)) depth -= 1;
    if (depth === 1) inObject = false;
    if (inObject && depth === 2) own += ch;
    if ("([{".includes(ch)) {
      if (depth === 1) inObject = ch === "{";
      depth += 1;
    }
  }
  return own;
}

const isTestSupport = (relPath: string): boolean =>
  relPath.includes("/testing/") || relPath.endsWith("test-helpers.ts");

function spawnsWithoutEnv(relPath: string, code: string): number[] {
  if (isTestSupport(relPath)) return [];
  return [...code.matchAll(/\bBun\.spawn(?:Sync)?\(/g)]
    .filter((m) => !/(?:^|[,{])\s*env\s*(?:[:,]|$)/.test(ownOptions(code, m.index + m[0].length)))
    .map((m) => m.index);
}

export function checkSealedVaultConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files) {
    if (!f.relPath.startsWith(SRC) || f.relPath.endsWith(".test.ts")) continue;
    const code = stripComments(f.contents);
    const original = f.contents.split("\n");
    const report = (rule: string, index: number): void => {
      const line = code.slice(0, index).split("\n").length;
      out.push({ rule, file: f.relPath, line, snippet: (original[line - 1] ?? "").trim() });
    };
    for (const index of spawnsWithoutEnv(f.relPath, code)) report("spawn-env-named", index);
    for (const { rule, re, allowed } of CLAUSES) {
      if (allowed.some((a) => f.relPath === a || (a.endsWith("/") && f.relPath.startsWith(a)))) {
        continue;
      }
      for (const m of code.matchAll(re)) report(rule, m.index);
    }
  }
  return out;
}
