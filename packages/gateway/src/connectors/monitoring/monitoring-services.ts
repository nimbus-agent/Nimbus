/** The connectors whose `alert` items follow the shape of `alert-episodes.ts`. */
export const MONITORING_SERVICES: ReadonlySet<string> = new Set([
  "prometheus",
  "grafana",
  "datadog",
  "cloudwatch",
]);
