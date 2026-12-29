// Which alerts of a monitoring tool are not an incident: these tools index warnings too, and what
// somebody muted calls nobody. CloudWatch knows no severity: its alarm reaches a deployment only when the owner
// linked it to a service, which says that it matters.

import { SEVERE_ALERT_SEVERITIES } from "../connectors/monitoring/alert-item.ts";
import { MONITORING_SERVICES } from "../connectors/monitoring/monitoring-services.ts";

/** Their item ids, as a subquery numbered from `?1`. One whose metadata cannot be read is not among them. */
export function quietMonitoringAlertsSql(): { sql: string; vals: string[] } {
  const vals = [...MONITORING_SERVICES, ...SEVERE_ALERT_SEVERITIES];
  const numbers = vals.map((_, i) => `?${String(i + 1)}`);
  // lane-census: scope=alert service=prometheus,grafana,datadog,cloudwatch
  const sql = `SELECT a.id FROM item a
       WHERE a.type = 'alert' AND a.service IN (${numbers.slice(0, MONITORING_SERVICES.size).join(", ")})
         AND CASE WHEN json_valid(a.metadata) THEN
                   COALESCE(json_extract(a.metadata, '$.muted'), '') = 'yes'
                OR (a.service <> 'cloudwatch'
                    AND lower(COALESCE(json_extract(a.metadata, '$.severity'), ''))
                        NOT IN (${numbers.slice(MONITORING_SERVICES.size).join(", ")}))
              ELSE 0 END`;
  return { sql, vals };
}
