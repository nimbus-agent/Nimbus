- **2026-12-28: log files are deleted after 30 days.**
  What changed: the Gateway deletes the daily log files of the Gateway and the CLI (`gateway-YYYY-MM-DD.log`, `cli-YYYY-MM-DD.log`) after 30 days, at start and once a day. They were kept for ever. Two documents named a setting that deletes indexed items by age; there is none, and they say so now.
  Who must act: copy older log files elsewhere before the update if you want to keep them.
