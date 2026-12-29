// `connector.auth prometheus`: the address of the owner's Prometheus server and, if it is used, of
// Alertmanager, each with a token or a user name and password when the server asks for one. Signing in
// again replaces all of it.

import { replaceConnectorSecrets } from "../../connectors/connector-vault-replace.ts";
import { monitoringBase } from "../../connectors/monitoring/monitoring-base-url.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

type Secrets = {
  readonly token: string | null;
  readonly username: string | null;
  readonly password: string | null;
};

type Server = { readonly root: string; readonly encrypted: boolean } & Secrets;

/** How the command line names each part, for the texts below. */
type Flags = {
  readonly server: string;
  readonly url: string;
  readonly token: string;
  readonly username: string;
  readonly password: string;
};

const PROMETHEUS_FLAGS: Flags = {
  server: "Prometheus",
  url: "--api-base",
  token: "--token",
  username: "--username",
  password: "--password",
};

const ALERTMANAGER_FLAGS: Flags = {
  server: "Alertmanager",
  url: "--alertmanager-url",
  token: "--alertmanager-token",
  username: "--alertmanager-username",
  password: "--alertmanager-password",
};

function text(rec: Record<string, unknown> | undefined, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = rec?.[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

function refuse(message: string): never {
  throw new ConnectorRpcError(-32602, `${message} Nothing was stored.`);
}

function checkSecrets(s: Secrets, flags: Flags): void {
  const { token, username, password } = flags;
  if (s.token !== null && (s.username !== null || s.password !== null)) {
    refuse(`${flags.server} takes ${token}, or ${username} with ${password}, not both.`);
  }
  if ((s.username === null) !== (s.password === null)) {
    refuse(`${flags.server} needs ${username} and ${password} together.`);
  }
}

function serverOf(address: string, secrets: Secrets, flags: Flags): Server {
  checkSecrets(secrets, flags);
  const base = monitoringBase(address, secrets.token !== null || secrets.username !== null);
  if (base.kind === "http_with_secret") {
    return refuse(`${flags.server} needs https when a token or password is sent to it.`);
  }
  if (base.kind === "invalid") {
    return refuse(
      `${flags.server}: ${flags.url} is not a usable address. It starts with https:// (or http://) and has no user name, "?" or "#".`,
    );
  }
  return { root: base.root, encrypted: base.encrypted, ...secrets };
}

function alertmanagerOf(rec: Record<string, unknown> | undefined): Server | null {
  const address = text(rec, "alertmanagerUrl");
  const secrets = {
    token: text(rec, "alertmanagerToken"),
    username: text(rec, "alertmanagerUsername"),
    password: text(rec, "alertmanagerPassword"),
  };
  if (address !== null) return serverOf(address, secrets, ALERTMANAGER_FLAGS);
  if (Object.values(secrets).some((v) => v !== null)) {
    refuse("Alertmanager needs --alertmanager-url <url> as well.");
  }
  return null;
}

function withoutNulls(values: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter((e): e is [string, string] => e[1] !== null),
  );
}

export async function connectorAuthPrometheus(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const { rec } = ctx;
  const address = text(rec, "apiBaseUrl", "baseUrl");
  if (address === null) {
    return refuse("Prometheus needs --api-base <url> (e.g. https://prometheus.example/).");
  }
  const secrets: Secrets = {
    token: text(rec, "personalAccessToken", "token"),
    username: text(rec, "username"),
    password: text(rec, "password"),
  };
  const prometheus = serverOf(address, secrets, PROMETHEUS_FLAGS);
  const alertmanager = alertmanagerOf(rec);
  const encrypted = prometheus.encrypted && (alertmanager?.encrypted ?? true);
  if (!encrypted && rec?.["allowHttp"] !== true) {
    throw new ConnectorRpcError(
      -32602,
      "ERR_MONITORING_UNENCRYPTED: The address is not encrypted. Others on the same network could read the alerts, invent some or hide some. To accept that, add --allow-http. Nothing was stored.",
    );
  }
  const states = [
    await verifyBeforeStore(
      ctx,
      "prometheus",
      withoutNulls({ base_url: prometheus.root, ...secrets }),
    ),
  ];
  const alertmanagerValues = {
    alertmanager_url: alertmanager?.root ?? null,
    alertmanager_token: alertmanager?.token ?? null,
    alertmanager_username: alertmanager?.username ?? null,
    alertmanager_password: alertmanager?.password ?? null,
  };
  if (alertmanager !== null) {
    const creds = withoutNulls(alertmanagerValues);
    states.push(await verifyBeforeStore(ctx, "prometheus", creds, "alertmanager"));
  }
  const { alertmanager_url, ...alertmanagerSecrets } = alertmanagerValues;
  await replaceConnectorSecrets(ctx.vault, "prometheus", {
    addresses: { base_url: prometheus.root, alertmanager_url },
    secrets: { ...secrets, ...alertmanagerSecrets },
  });
  const verified = states.find((state) => state !== "verified");
  return registerAndSucceed(ctx.localIndex, "prometheus", verified ?? "verified");
}
