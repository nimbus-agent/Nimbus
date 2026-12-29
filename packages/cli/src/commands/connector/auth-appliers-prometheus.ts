// `nimbus connector auth prometheus`: the address of the owner's Prometheus and, if it is used, of
// Alertmanager, each with a token or a user name and password when the server asks for one. The gateway
// checks all of it; here only the flags and the environment are read, and the one question is asked.

import { confirm, isCancel } from "@clack/prompts";
import { stripTrailingSlashes } from "../../lib/strip-trailing-slashes.ts";
import { type ConnectorAuthParams, firstEnvTrimmed } from "./auth-env.ts";
import type { ConnectorFlags } from "./flags.ts";

type SignIn = {
  readonly url: string | undefined;
  readonly token: string | undefined;
  readonly username: string | undefined;
  readonly password: string | undefined;
};

/** What the flags give, filled up from the environment. A token and a user name exclude each other. */
function withEnvironment(flags: SignIn, prefix: string): SignIn {
  const value = (flag: string | undefined, name: string): string | undefined =>
    flag?.trim() || firstEnvTrimmed([`${prefix}_${name}`]) || undefined;
  const url = value(flags.url, "URL");
  const byName = flags.username !== undefined || flags.password !== undefined;
  const byToken = flags.token !== undefined;
  return {
    url: url === undefined ? undefined : stripTrailingSlashes(url),
    token: byName ? flags.token : value(flags.token, "TOKEN"),
    username: byToken ? flags.username : value(flags.username, "USERNAME"),
    password: byToken ? flags.password : value(flags.password, "PASSWORD"),
  };
}

export function applyPrometheusConnectorAuth(p: ConnectorAuthParams, f: ConnectorFlags): void {
  const prometheus = withEnvironment(
    { url: f.apiBase, token: f.token, username: f.username, password: f.password },
    "NIMBUS_PROMETHEUS",
  );
  const alertmanager = withEnvironment(
    {
      url: f.alertmanagerUrl,
      token: f.alertmanagerToken,
      username: f.alertmanagerUsername,
      password: f.alertmanagerPassword,
    },
    "NIMBUS_ALERTMANAGER",
  );
  if (prometheus.url === undefined) {
    throw new Error(
      "Prometheus requires its address: nimbus connector auth prometheus --api-base https://prometheus.example/ (or env NIMBUS_PROMETHEUS_URL)",
    );
  }
  p.apiBaseUrl = prometheus.url;
  if (prometheus.token !== undefined) p.personalAccessToken = prometheus.token;
  if (prometheus.username !== undefined) p.username = prometheus.username;
  if (prometheus.password !== undefined) p.password = prometheus.password;
  if (alertmanager.url !== undefined) p.alertmanagerUrl = alertmanager.url;
  if (alertmanager.token !== undefined) p.alertmanagerToken = alertmanager.token;
  if (alertmanager.username !== undefined) p.alertmanagerUsername = alertmanager.username;
  if (alertmanager.password !== undefined) p.alertmanagerPassword = alertmanager.password;
  if (f.allowHttp === true) p.allowHttp = true;
}

const UNENCRYPTED = "ERR_MONITORING_UNENCRYPTED: ";

/** The gateway's words when the address is not encrypted and the owner has not accepted that; else null. */
export function unencryptedRefusal(err: unknown): string | null {
  const message = err instanceof Error ? err.message : "";
  const at = message.indexOf(UNENCRYPTED);
  return at < 0 ? null : message.slice(at + UNENCRYPTED.length);
}

type Ask = (options: { message: string; initialValue: boolean }) => Promise<boolean | symbol>;

/** False for "no", Esc and Ctrl+C. */
export async function confirmUnencrypted(ask: Ask = confirm): Promise<boolean> {
  const answer = await ask({
    message:
      "This address is not encrypted. Others on the same network could read the alerts, invent some or hide some. Connect anyway?",
    initialValue: false,
  });
  return !isCancel(answer) && answer === true;
}
