- **2026-12-28: a Google Cloud sign-in always ends with a project.** What was wrong: `nimbus connector auth gcp` with a
  key file and no project id stored the key, and then the connector indexed nothing, every two minutes, without a word.
  The command that Nimbus itself suggests leaves the project out, and the form of the editor extension does not ask for it.
  What changed: with no project id given, the gateway takes the one the key file names, as Google's own libraries do, and
  the command prints it. A file that names none (a workload identity file) or that cannot be read is refused before
  anything is stored. A connector that was signed in without a project now shows `gcp: no project id is stored, sign in
  again` as its error. `nimbus connector auth gcp` and `nimbus connector auth kubernetes` now turn a relative path into a
  full one: the gateway runs in another folder and could not find the file. Stated bounds: a project id you give is stored
  as typed, and BigQuery, Cloud Logging and Vertex AI, which use the same sign-in, still show as not configured until a
  project is stored. Who must act: whoever sees the new error signs in to Google Cloud once more.
