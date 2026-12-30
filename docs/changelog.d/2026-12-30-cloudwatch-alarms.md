- **2026-12-30: CloudWatch's alarms are in the index, and one linked to a service opens an incident record (V128).**
  **What changed:** the CloudWatch connector stores one `cloudwatch:alert` item for each time an alarm goes off,
  with its start and end from AWS's history, so short alarms and those of a weekend asleep are there too. The new
  setting `cloudwatch_alarms = ["checkout-*"]` under `[ci.service.<id>]` or `[metrics.dora.<id>]` links alarms to a
  service; a linked one opens an incident record or joins one, by the rules of the other monitoring tools. Alarms
  that no service names open none. Whether an alarm is muted comes from its actions, its suppressor and the alarm
  mute rules. CloudWatch is now asked every 2 minutes instead of every 10 (V128 moves a stored interval of exactly
  10 minutes); the log groups are read a page of 50 per run, a round every 10 minutes. On Windows, all AWS
  connectors now read names with letters outside the system's own alphabet; one such letter made the whole request
  fail. **Stated bounds:** written from AWS's service description and tried with the real `aws` program against a
  stand-in server, not yet against a real account; one region; at most 7 days of a pause are caught up; at most
  1,000 state changes per look; about 43,000 requests a month (AWS's free tier covers 1 million). **Who must act:**
  name the alarms that matter in `cloudwatch_alarms`; an access key limited to certain rights needs
  `cloudwatch:DescribeAlarms`, or the connector is shown as failing, and `DescribeAlarmHistory`,
  `ListAlarmMuteRules` and `GetAlarmMuteRule`; whoever chose 10 minutes on purpose sets it again
  (`nimbus connector set-interval cloudwatch 10m`); an `alert_fired` watcher without a `service` filter now fires
  for CloudWatch too, also for the alarms AWS makes for automatic scaling.
