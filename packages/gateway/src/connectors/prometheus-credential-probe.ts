// The one request `connector.auth prometheus` sends to each address before it stores anything: the server's
// time from Prometheus, and from Alertmanager a list of alerts that is asked for so that it is empty.

import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { monitoringAuthHeaders } from "./monitoring/monitoring-request.ts";

const NO_ALERTS = "active=false&silenced=false&inhibited=false&unprocessed=false";

export function isAlertmanagerProbe(creds: Readonly<Record<string, string>>): boolean {
  return creds["alertmanager_url"] !== undefined;
}

export function prometheusProbe(creds: Readonly<Record<string, string>>): {
  readonly url: string;
  readonly headers: Record<string, string>;
} {
  const alertmanager = isAlertmanagerProbe(creds);
  const prefix = alertmanager ? "alertmanager_" : "";
  const root = stripTrailingSlashes(creds[alertmanager ? "alertmanager_url" : "base_url"] ?? "");
  return {
    url: root + (alertmanager ? `/api/v2/alerts?${NO_ALERTS}` : "/api/v1/query?query=time()"),
    headers: {
      ...monitoringAuthHeaders({
        token: creds[`${prefix}token`] ?? null,
        username: creds[`${prefix}username`] ?? null,
        password: creds[`${prefix}password`] ?? null,
      }),
      Accept: "application/json",
    },
  };
}
