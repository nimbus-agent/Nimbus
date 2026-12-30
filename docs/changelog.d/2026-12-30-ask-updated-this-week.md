- **2026-12-30: "Which Jira tickets were updated this week?" gets a list, and you choose the day a week starts on.** What
  changed: `nimbus ask` reads the last change of tickets and pull requests from the index, as it did for opened, merged
  and resolved. A source right before the kind ("Jira tickets") now limits a question that names a time. "This week",
  "last week", "this month" and "last month" are those of the calendar; "in the last week" stays the last 7 days. The
  line under the answer names the source and the exact dates. `[time] week_start` is `"monday"` (the default),
  `"sunday"` or `"saturday"`, and holds for the weekly cost figures too.
  Stated bounds: only the last change is known, not what changed or who changed it, so a ticket changed last week and
  again today is not in "updated last week". `nimbus cost --period week` counts UTC days, `nimbus ask` those of the
  gateway's zone. English questions only.
  Who must act: nobody; set `week_start` when your week does not start on Monday.
