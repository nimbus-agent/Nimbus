- **2026-12-29: alerts from Prometheus and Alertmanager in the index (a new connector; no schema change).** **What
  changed:** `nimbus connector auth prometheus` connects your own server. Every 2 minutes the gateway asks which alerts
  fired and stores one `prometheus:alert` item for each time an alert goes off, however many servers it fires on, with
  its severity, service, environment, start and end. With Alertmanager's address it also knows which alerts are muted.
  Plain `http://` is accepted only without a token or password, and only after a yes (`--allow-http`). An alert belongs
  to a service when its `service` label (`[monitoring] service_label` names another one) is the service's id or in the new
  `alert_services` list of `[ci.service.<id>]` and `[metrics.dora.<id>]`. Alerts are searchable, linked to deployments,
  kept in the state history, and set off `alert_fired` watchers unless muted.
  **Stated bounds:** read-only; alerts open no incident record and no on-call push yet; labels other than those named above
  are not stored; at most 500 new alerts per run; the first run reads 24 hours; checked against Prometheus 3.17.0 and
  Alertmanager 0.35.1, not against Thanos, Mimir or VictoriaMetrics.
  **Who must act:** if you connect Prometheus and have an `alert_fired` watcher that names no service, it also fires for
  these alerts; give it a `service` filter to keep it as it was.
