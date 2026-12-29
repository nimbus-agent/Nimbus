/**
 * V128 - CloudWatch is asked every 2 minutes, because it now brings alarms. A stored interval of exactly 10
 * minutes is the old default and moves along; any other was the owner's choice. No table changes.
 */
export const CLOUDWATCH_INTERVAL_V128_DESCRIPTION = "cloudwatch: the old default interval, 10 to 2";

export const CLOUDWATCH_INTERVAL_V128_SQL = `UPDATE scheduler_state SET interval_ms = 120000
  WHERE service_id = 'cloudwatch' AND interval_ms = 600000`;
