- **2026-12-26: monday.com, reading only (schema V125; `@nimbus-dev/connectors` 0.39.0).**
  What changed: `nimbus connector auth monday --token <token>` (or a token field in the desktop's
  onboarding) signs in, and the gateway indexes boards, items, subitems and multi-level boards as
  `issue` items with the shared status, due date and parent keys, long text columns, the latest five
  comments and the people in the owner column. It spends at most a fifth of the account's daily API
  calls (`[monday] daily_calls` changes that), kept in the new `connector_call_budget` table, and
  `nimbus connector status monday` shows the calls used today and the boards where no status, owner or
  due column was found (`[monday.boards."<id>"]` names one). `person` gains `monday_user_id`.
  Stated bounds: monday.com is new and has not been checked against a real account yet. Nimbus reads
  only: the connector's five write tools have no write rows, so nothing offers or runs them. "My
  work", opening an item by its address, and the decisions and glossary passes are the next entry,
  monday.com in the briefs. Archived and deleted items stay in the index.
  A run makes at most 40 calls; a longer board list or board goes on in the next run.
  `connector remove` and `vault delete` now stop the running process of monday.com, Jira, GitHub,
  PagerDuty and the bundled connectors, which kept the removed credential until it had been idle;
  connectors with a process of their own (Linear, Slack, Notion and others) still do.
  Who must act: nobody.
