- **2026-12-28: on Windows, `nimbus deps update` and `nimbus deps audit` name a `package.json` the same way
  everywhere.** The folder index stored the path of a nested file with backslashes, `packages\web\package.json`, while
  the item's id and the paths of indexed source files use `packages/web/package.json`. The audit reads the path of a
  removed dependency from its id, so one file could stand under both names in one report.
  What changed: the stored path uses `/` on every system. `packages/gateway/test/e2e/scenarios/deps-update.e2e.test.ts`
  now asks for the report over rows of the real writers: the folder index, the ownership pass, the dependency-bot and
  Snyk syncs, a CI run and an assembled incident.
  Stated bounds: a row written before keeps its backslashes until the next pass over that folder writes it again.
  Who must act: nobody.
