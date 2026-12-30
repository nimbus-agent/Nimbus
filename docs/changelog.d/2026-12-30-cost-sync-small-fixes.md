- **2026-12-30: cost syncs start at sign-in, and one failing Bitbucket repository no longer stops the others.** **What changed:**
  the cost syncs of GitLab, Bitbucket, AWS, Azure and GCP (and the BigQuery query costs) were scheduled only when the gateway
  started; signing in to the service schedules them now, as it already did for Jenkins. When Bitbucket could not give one
  repository's pipelines, nothing was written for the whole workspace; now the other repositories are written, the failing one
  is named, and the month is read again until it is complete. A Jenkins job with more builds than Nimbus reads no longer keeps
  its months open for good, which made each daily sync read further back than the one before. **Stated bounds:** after three
  failures in a row the rest of the workspace waits for the next sync; the months that a capped repository or job does not
  reach stay as stored. **Who must act:** nobody.
