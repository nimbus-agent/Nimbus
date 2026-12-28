import { CONNECTOR_WRITE_ROWS } from "../index.ts";

export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const GH_ROW = row("github_file_commit");
export const GL_ROW = row("gitlab_commit_create");

export function row(toolId: string) {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

export const GH_INPUT = {
  owner: "acme",
  repo: "api",
  branch: "feat/x",
  message: "Fix the thing",
  files: [
    { path: "src/a.ts", content: "export const a = 2;\n" },
    { path: "docs/new.md", content: "# New\n" },
  ],
};
export const GL_INPUT = {
  projectPath: "grp/app",
  branch: "feat/x",
  message: "Fix the thing",
  files: GH_INPUT.files,
};

/** The reply `github_commit_prepare` builds (installed source, `tools.ts`). */
export const GH_REPLY = {
  headSha: HEAD,
  files: [
    {
      path: "src/a.ts",
      exists: true,
      mode: "100644",
      oldSha: "b".repeat(40),
      oldContent: "export const a = 1;\n",
    },
    { path: "docs/new.md", exists: false, mode: "100644" },
  ],
};
/** The reply `gitlab_commit_prepare` builds. */
export const GL_REPLY = {
  headSha: HEAD,
  files: [
    {
      path: "src/a.ts",
      exists: true,
      lastCommitId: "c".repeat(40),
      executable: false,
      oldContent: "export const a = 1;\n",
    },
    { path: "docs/new.md", exists: false },
  ],
};
