- **2026-12-27: a `nimbus.toml` setting that nothing reads is now reported (schema, invariants, IPC: none).**
  What changed: `nimbus config validate` and `nimbus doctor` list unknown tables and keys as warnings,
  with the nearest known name. `nimbus config set` still writes the value and says so when no setting
  has that name. A config warning no longer changes the exit code of `nimbus doctor`. The list of
  settings is in `packages/registry-format/src/known-settings-list.ts`.
  Stated bounds: a wrong value of a known key is not reported. Pack and team files are not checked.
  Every key of `[[fleet.job]]` and of the tables that hold your own names is accepted.
  Who must act: nobody.
