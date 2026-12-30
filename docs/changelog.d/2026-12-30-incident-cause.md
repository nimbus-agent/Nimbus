- **2026-12-30: You can mark which deployment caused an incident, and see how often the listed order was right (V130).**
  **What changed:** `nimbus incident postmortem` asks in a terminal which of the listed deployments was the cause: one
  of them, none of these, or not sure yet. `--cause <number>`, `none` or `unsure` answers without the question. The mark
  stands in the draft, in `nimbus incident show` and in `investigate` under "Confirmed by you"; running the command
  again changes or removes it and leaves an edited draft alone, and each change is a line in the audit log. `nimbus
  incident causes` counts over closed incidents how often the last deployment was the one, an earlier one, one of a
  service it depends on, or none. It keeps apart what you marked, what people undid before the incident closed, and what
  a rollback by Nimbus undid, and from 10 usable incidents on it tries two other orders on the same incidents. **Stated
  bounds:** the report changes no order by itself; Nimbus offers a rollback only for the last deployment, and you mark
  after seeing the list in its present order, so both favour that one; it reads the 2,000 newest incidents of the
  period; records of security threats are not in it; the desktop app shows a mark and cannot set one. **Who must act:**
  nobody. With no mark yet, Enter at the question stores nothing.
