# Connectors for DevOps, SecOps and FinOps teams

Part of the [Nimbus Roadmap](../roadmap.md).

Beside the spine, like the [work trackers](./work-trackers.md#work-trackers-beyond-jira-and-linear). Recorded 2026-12-29 (owner ruling): Nimbus should support the major tools of these teams and of developers. The few tools a team cannot do without get the full treatment, so their data also feeds that team's reports; the rest are connected and searchable. The order below is the build order.

- [x] **1. Monitoring alerts open an incident record** [NEW] — Prometheus with Alertmanager, then Grafana, Datadog and CloudWatch. One outage makes one record; a service that also pages through PagerDuty or Jira Service Management waits up to 10 minutes for that page first.
  - Shipped 2026-12-29: the [Prometheus connector](../architecture/incident-engine.md#monitoring-alerts-2026-12-29): alerts in the index, muted ones told apart, linked to services (`alert_services`), watchers and deployments. Checked against Prometheus 3.17.0 and Alertmanager 0.35.1.
  - Shipped 2026-12-30: [one record per outage](../architecture/incident-engine.md#one-record-per-outage-2026-12-30): a severe alert opens an incident record or joins the one of a page, and a record says which other tools reported the same outage.
  - Shipped 2026-12-30: [Grafana's own alerts](../architecture/incident-engine.md#monitoring-alerts-2026-12-29), through the existing connector and by the same rules. Checked against Grafana 13.4.1.
  - Shipped 2026-12-30: [Datadog's alerts](../architecture/incident-engine.md#monitoring-alerts-2026-12-29), with its priorities `P1` to `P5` and its downtimes. Written from Datadog's API reference; a run against a real account is still to be done.
  - Shipped 2026-12-30: [CloudWatch's alarms](../architecture/incident-engine.md#monitoring-alerts-2026-12-29), linked to services by their names (`cloudwatch_alarms`), because an alarm carries neither a service nor a severity. Tried with the real `aws` program against a stand-in server; a run against a real account is still to be done.
- [x] **2. Security findings** [NEW] — GitHub's own security alerts, then AWS GuardDuty and Security Hub, in `nimbus security` and `nimbus posture`, and a role pack for security teams.
  - Shipped 2026-12-30: [GitHub's own alerts](../architecture/security-findings.md#githubs-security-alerts-2026-12-30) (Dependabot, code scanning, leaked secrets without the secret, I74) in `nimbus security`, with the token GitHub is connected with. Checked read-only against our own repositories.
  - Shipped 2026-12-30: [the threats Amazon GuardDuty found](../architecture/security-findings.md#guarddutys-threats-2026-12-30) in `nimbus posture` and `nimbus incident security`, off until `[aws_security]` switches it on. Tried with the real `aws` program against a stand-in server; a run against a real account is still to be done.
  - Shipped 2026-12-30: [a severe GuardDuty threat opens an incident record by itself](../architecture/security-findings.md#the-record-of-a-threat-2026-12-30), for the owner's command line and desktop app alone (I75).
  - Shipped 2026-12-30: [what AWS Security Hub reports](../architecture/security-findings.md#security-hubs-findings-2026-12-30), failed checks and vulnerabilities, in `nimbus posture` and `nimbus security`, off until `[aws_security]` switches it on. Tried with the real `aws` program against a stand-in server; a run against a real account is still to be done.
  - Shipped 2026-12-30: [the SecOps role pack](../cli/briefs.md#nimbus-pack), which `nimbus init` and the desktop onboarding offer. It shows the six security briefs and switches nothing on.
- [ ] **3. Azure DevOps** — [item 2 of the work trackers](./work-trackers.md#work-trackers-beyond-jira-and-linear). Tickets, pull requests, builds and changing tickets shipped 2026-12-30; comments on code and changed files are open.
- [ ] **4. ServiceNow** — [item 4 of the work trackers](./work-trackers.md#work-trackers-beyond-jira-and-linear).

Later, connected and searchable: Splunk, Dynatrace, CrowdStrike, Tenable, Buildkite and Cloudability, among others.
