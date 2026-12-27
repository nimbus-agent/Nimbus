- **2026-12-27: an approval starts only its own connector (gateway; no tool, schema, invariant or IPC change).**
  What changed: the first approval after a while often showed `Before: unavailable (timeout)`, because the read
  waited until every connected service had started, one after another. A connector write, the read shown in its
  approval and its prepare step now look up their tool on their own connector only, so nothing else is started for them.
  A tool that connector does not have is refused at once.
  Stated bounds: the services of the shared bundle (AWS, Datadog, SonarQube and others) still start together;
  infrastructure and Kubernetes writes keep the whole listing; a single connector that needs more than 20 seconds to
  start still shows `unavailable (timeout)`.
  Who must act: nobody.
