- **2026-12-26: monday.com writes: create, comment, edit, set status, assign (`I2` +5 types; no schema change, no new IPC method).**
  What changed: the connector's five write tools have approval-gated write rows, Wave 2 as Jira's and
  Linear's: your workflows can use them, and the model or an outside agent only when you enable the
  wave or approve the tool by name. The prompt shows the item as it is now, with the board and column
  by name (a create shows the board and group). Before a column is replaced, the status set or people
  assigned, Nimbus reads the column again after your answer and sends nothing if it is not what the
  prompt showed. A create or a comment is never resent after a lost reply. A column write monday.com
  does not confirm (a cell rolled up from subitems) is reported as failed. A comment written by the
  model or an agent may not load anything from outside. A write's calls count against the day's call
  total, and an approved write is never refused for it. The sign-in text no longer says Nimbus only
  reads monday.com, which replaces that statement in the two earlier monday.com entries.
  Stated bounds: not checked against a real account yet. A change made between the second read and
  the write is not seen. A retry inside the connector, and monday.com tools the model or
  `nimbus connector call` run outside these writes, are not counted. A column write is refused when
  the item cannot be read, including an item too large to read whole. No inverse is recorded for undo.
  Who must act: nobody.
