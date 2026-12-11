// `nimbus connector auth snowflake --account <id> --user <name> --private-key-file <path>` (Phase 8 S4b): the key
// pair Snowflake usage attribution signs its own JWT with. The key is read here from the file and sent once to the
// gateway, which checks it, probes Snowflake and stores it in the Vault; it is never printed.
import { readFileSync } from "node:fs";

import type { ConnectorAuthParams } from "./auth-env.ts";

const USAGE =
  "nimbus connector auth snowflake --account <account identifier> --user <name> --private-key-file <path to an unencrypted RSA key (.p8)>";

export function applySnowflakeConnectorAuth(
  p: ConnectorAuthParams,
  f: { account?: string; user?: string; privateKeyFile?: string },
): void {
  const account = f.account?.trim() ?? "";
  const user = f.user?.trim() ?? "";
  const file = f.privateKeyFile?.trim() ?? "";
  if (account === "") throw new Error(`Snowflake requires --account: ${USAGE}`);
  if (user === "") throw new Error(`Snowflake requires --user: ${USAGE}`);
  if (file === "") throw new Error(`Snowflake requires --private-key-file: ${USAGE}`);
  let key: string;
  try {
    key = readFileSync(file, "utf8");
  } catch {
    throw new Error(`The Snowflake private key file could not be read: ${file}`);
  }
  p.snowflakeAccount = account;
  p.username = user;
  p.snowflakePrivateKey = key;
}
