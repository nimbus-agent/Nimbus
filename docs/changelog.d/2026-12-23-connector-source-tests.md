- **2026-12-23: tests read a connector's whole source (tests only; no change to the app).**
  What changed: the tests that compare the gateway's write rows with the installed `@nimbus-dev/connectors` source looked in one fixed file per connector. They now read all of a connector's source, so a connector may split its tools over several files, as 0.36.0 does.
  Who must act: nobody.
