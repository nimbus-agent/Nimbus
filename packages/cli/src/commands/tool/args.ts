/** The argv grammar of `nimbus tool`: its usage text and the parsers that turn argv into one typed request. */

/** One `--credential <host>=<token>` binding, parsed but never rendered back to the terminal. */
export interface CredentialBindingArg {
  readonly host: string;
  readonly token: string;
}

export type CredentialSchemeArg =
  | { readonly type: "bearer"; readonly token: string }
  | { readonly type: "header"; readonly headerName: string; readonly value: string }
  | { readonly type: "basic"; readonly username: string; readonly password: string };

export type ParsedToolArgs =
  | {
      readonly sub: "create";
      readonly description: string;
      readonly hosts: string[];
      readonly credentials: CredentialBindingArg[];
    }
  | { readonly sub: "list"; readonly json: boolean }
  | { readonly sub: "revoke"; readonly toolId: string }
  | { readonly sub: "save"; readonly toolId: string }
  | {
      readonly sub: "run";
      readonly toolId: string;
      readonly input: Record<string, unknown>;
      readonly json: boolean;
    }
  | {
      readonly sub: "credential-set";
      readonly toolId: string;
      readonly host: string;
      readonly scheme: CredentialSchemeArg;
    };

const USAGE = [
  "Usage: nimbus tool create --description <text> --host <h> [--host <h>...]",
  "                           [--credential <host>=<token>]...",
  "       nimbus tool list [--json]",
  "       nimbus tool revoke <tool-id>",
  "       nimbus tool save <tool-id>",
  "       nimbus tool run <tool-id> [--input <json>] [--json]",
  "       nimbus tool credential set <tool-id> <host>",
  "                           (--bearer <token> | --header <name> <value> | --basic <user> <pass>)",
].join("\n");

/**
 * A cursor over an argv tail, shared by the two flag parsers below. Both walk one flag at a time
 * and pull that flag's value(s) while keeping the index in step; they carried two byte-identical
 * copies of that closure before, which is two places for the same off-by-one to come back.
 *
 * The cursor never decides what a flag MEANS — `valueFor` takes the flag only so the "requires a
 * value" message can name it.
 */
function flagCursor(rest: readonly string[]): {
  more: () => boolean;
  peek: () => string | undefined;
  valueFor: (flag: string | undefined) => string;
  step: () => void;
} {
  let i = 0;
  return {
    more: () => i < rest.length,
    peek: () => rest[i],
    valueFor: (flag) => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${flag} requires a value\n${USAGE}`);
      return v;
    },
    step: () => {
      i += 1;
    },
  };
}

function parseCreateArgs(rest: readonly string[]): Extract<ParsedToolArgs, { sub: "create" }> {
  let description: string | undefined;
  const hosts: string[] = [];
  const credentials: CredentialBindingArg[] = [];

  const cur = flagCursor(rest);
  while (cur.more()) {
    const flag = cur.peek();
    const next = (): string => cur.valueFor(flag);
    switch (flag) {
      case "--description":
        description = next();
        break;
      case "--host":
        hosts.push(next());
        break;
      case "--credential": {
        const raw = next();
        // Split on the FIRST "=" only -- a bearer token can itself contain "=" (base64 padding),
        // so `raw.split("=")` would silently truncate it.
        const eq = raw.indexOf("=");
        if (eq <= 0) {
          throw new Error(`--credential must be <host>=<token>, got "${raw}"\n${USAGE}`);
        }
        credentials.push({ host: raw.slice(0, eq), token: raw.slice(eq + 1) });
        break;
      }
      default:
        throw new Error(`Unknown flag: ${flag}\n${USAGE}`);
    }
    cur.step();
  }

  if (description === undefined) {
    throw new Error(`nimbus tool create: --description is required\n${USAGE}`);
  }
  if (hosts.length === 0) {
    throw new Error(`nimbus tool create: at least one --host is required\n${USAGE}`);
  }
  // A credential naming a host the owner did not also grant via --host would let the approval
  // prompt's `credentialHosts` disclose a binding for a host the tool was never approved to reach --
  // refused here, before anything is sent to the gateway, rather than resolved by silently adding
  // the host to the grant.
  //
  // Compared case-INSENSITIVELY (and trimmed), because the gateway's `normalizeHost` lowercases:
  // `--host api.example.com --credential API.example.com=…` names ONE host there and was refused
  // here, a pure over-refusal. This deliberately does NOT reimplement the rest of `normalizeHost`
  // (scheme stripping, port stripping) — the gateway is the boundary and the CLI must not carry a
  // second, drifting copy of it, and `packages/cli` may not import gateway source at all. So
  // `--credential https://api.example.com/v1=…` against `--host api.example.com` is still refused
  // even though the gateway would accept it: an over-refusal in the safe direction, with a message
  // that names both spellings.
  const hostsLower = new Set(hosts.map((h) => h.trim().toLowerCase()));
  for (const cred of credentials) {
    if (!hostsLower.has(cred.host.trim().toLowerCase())) {
      throw new Error(
        `nimbus tool create: --credential names host "${cred.host}", which is not in --host\n${USAGE}`,
      );
    }
  }
  return { sub: "create", description, hosts, credentials };
}

function parseListArgs(rest: readonly string[]): Extract<ParsedToolArgs, { sub: "list" }> {
  let json = false;
  for (const flag of rest) {
    if (flag === "--json") {
      json = true;
      continue;
    }
    throw new Error(`Unknown flag: ${flag}\n${USAGE}`);
  }
  return { sub: "list", json };
}

function parseRevokeArgs(rest: readonly string[]): Extract<ParsedToolArgs, { sub: "revoke" }> {
  const toolId = rest[0];
  if (toolId === undefined || toolId.startsWith("--")) {
    throw new Error(`nimbus tool revoke: a tool id is required\n${USAGE}`);
  }
  return { sub: "revoke", toolId };
}

function parseSaveArgs(rest: readonly string[]): Extract<ParsedToolArgs, { sub: "save" }> {
  const toolId = rest[0];
  if (toolId === undefined || toolId.startsWith("--")) {
    throw new Error(`nimbus tool save: a tool id is required\n${USAGE}`);
  }
  return { sub: "save", toolId };
}

/**
 * `nimbus tool run <tool-id> [--input <json>] [--json]`.
 *
 * `--input` is parsed HERE, not left for the gateway to reject -- a malformed JSON string, or one
 * that parses to something other than a plain object (an array, a scalar), is a usage error and
 * must never leave this process: `toolgen.invoke` would refuse a non-object `input` with a
 * JSON-RPC `-32602`, but by then a request already went out over IPC for something this parser
 * could see was wrong before dialing. `JSON.parse`'s own error text is not surfaced -- it varies
 * across the runtimes this CLI ships on, where a stable, grep-able message here does not.
 *
 * `--input` absent defaults to `{}`, mirroring the gateway's own default for an omitted `input`
 * field so the parsed shape is uniform whether or not the flag was typed.
 */
function parseRunArgs(rest: readonly string[]): Extract<ParsedToolArgs, { sub: "run" }> {
  const toolId = rest[0];
  if (toolId === undefined || toolId.startsWith("--")) {
    throw new Error(`nimbus tool run: a tool id is required\n${USAGE}`);
  }

  let input: Record<string, unknown> = {};
  let json = false;

  const cur = flagCursor(rest.slice(1));
  while (cur.more()) {
    const flag = cur.peek();
    switch (flag) {
      case "--input": {
        const raw = cur.valueFor(flag);
        let parsedValue: unknown;
        try {
          parsedValue = JSON.parse(raw);
        } catch {
          throw new Error(`nimbus tool run: --input must be valid JSON\n${USAGE}`);
        }
        if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
          throw new Error(`nimbus tool run: --input must be a JSON object\n${USAGE}`);
        }
        input = parsedValue as Record<string, unknown>;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown flag: ${flag}\n${USAGE}`);
    }
    cur.step();
  }

  return { sub: "run", toolId, input, json };
}

/**
 * `nimbus tool credential set <tool-id> <host> (--bearer|--header|--basic ...)`.
 *
 * Parsing succeeds independently of whether the tool named is live -- that check belongs to
 * `runCredentialSetCmd`, which refuses unconditionally (see its doc comment). Kept separate so the
 * pure parser stays testable without a gateway.
 */
function parseCredentialSetArgs(
  rest: readonly string[],
): Extract<ParsedToolArgs, { sub: "credential-set" }> {
  const positional: string[] = [];
  let bearer: string | undefined;
  let header: { name: string; value: string } | undefined;
  let basic: { user: string; pass: string } | undefined;
  let schemeCount = 0;

  const cur = flagCursor(rest);
  while (cur.more()) {
    const flag = cur.peek();
    const next = (): string => cur.valueFor(flag);
    switch (flag) {
      case "--bearer":
        bearer = next();
        schemeCount += 1;
        break;
      case "--header":
        header = { name: next(), value: next() };
        schemeCount += 1;
        break;
      case "--basic":
        basic = { user: next(), pass: next() };
        schemeCount += 1;
        break;
      default:
        if (flag?.startsWith("--")) {
          throw new Error(`Unknown flag: ${flag}\n${USAGE}`);
        }
        if (flag !== undefined) positional.push(flag);
        break;
    }
    cur.step();
  }

  const toolId = positional[0];
  const host = positional[1];
  if (toolId === undefined) {
    throw new Error(`nimbus tool credential set: a tool id is required\n${USAGE}`);
  }
  if (host === undefined) {
    throw new Error(`nimbus tool credential set: a host is required\n${USAGE}`);
  }
  // ONE message covers both the "none supplied" and "more than one supplied" cases: it names every
  // scheme flag (so a caller who typed none sees what to add) and says "exactly one" (so a caller
  // who typed two sees why it was refused rather than one being picked silently).
  if (schemeCount !== 1) {
    throw new Error(
      "nimbus tool credential set requires exactly one of --bearer <token>, " +
        `--header <name> <value>, or --basic <user> <pass>\n${USAGE}`,
    );
  }
  return { sub: "credential-set", toolId, host, scheme: toScheme({ bearer, header, basic }) };
}

/**
 * Exactly one of the three is set by the time this runs — `schemeCount !== 1` has already been
 * refused above. The final `throw` is therefore unreachable and exists so the function has a
 * return type rather than a possibly-undefined one.
 */
function toScheme(captured: {
  bearer: string | undefined;
  header: { name: string; value: string } | undefined;
  basic: { user: string; pass: string } | undefined;
}): CredentialSchemeArg {
  const { bearer, header, basic } = captured;
  if (bearer !== undefined) return { type: "bearer", token: bearer };
  if (header !== undefined) return { type: "header", headerName: header.name, value: header.value };
  if (basic !== undefined) return { type: "basic", username: basic.user, password: basic.pass };
  throw new Error(`internal: no credential scheme captured\n${USAGE}`);
}

/**
 * Parse `nimbus tool`'s argv. Unknown flags and unknown subcommands THROW rather than being
 * ignored or defaulted -- silently dropping `--credential` would approve a tool for fewer secrets
 * than the owner believed they granted, and silently defaulting an unknown subcommand would run the
 * wrong one.
 */
export function parseToolArgs(argv: readonly string[]): ParsedToolArgs {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "create":
      return parseCreateArgs(rest);
    case "list":
      return parseListArgs(rest);
    case "revoke":
      return parseRevokeArgs(rest);
    case "save":
      return parseSaveArgs(rest);
    case "run":
      return parseRunArgs(rest);
    case "credential": {
      const [action, ...credRest] = rest;
      if (action !== "set") {
        throw new Error(`Unknown "nimbus tool credential" subcommand: "${action ?? ""}"\n${USAGE}`);
      }
      return parseCredentialSetArgs(credRest);
    }
    default:
      throw new Error(`Unknown "nimbus tool" subcommand: "${sub ?? ""}"\n${USAGE}`);
  }
}
