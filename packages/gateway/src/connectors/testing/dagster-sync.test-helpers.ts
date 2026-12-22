/** A minimal pipeline entry with all required fields. */
export const FULL_PIPELINE = {
  id: "pipeline-id-1",
  name: "my_job",
  description: "A test job",
  isJob: true,
  tags: [{ key: "team", value: "eng" }],
};

/** A minimal valid repo node carrying one pipeline. */
export const FULL_REPO_NODE = {
  name: "my_repo",
  location: { name: "my_location" },
  pipelines: [FULL_PIPELINE],
};
