- **2026-12-30: two checks no longer stumble over odd input (CI only).** What changed: the SonarCloud gate of the
  Linux test job is now `scripts/ci/sonar-gate.ts`, with tests. SonarCloud sometimes answers with an error page
  instead of JSON; the old shell step stopped there with an error, which failed a run on `main` whose verdict was OK.
  Such an answer is now asked for again, and if no verdict comes the step passes with a warning, as it always did for
  a fault on SonarCloud's side. A verdict of ERROR and a scan that did not upload still fail the job.
  And `stripComments`, which many of our static checks read the source through, lost its place in three files: in two
  over a template inside a template, in one over an apostrophe in the text of a page. It now agrees with the
  TypeScript compiler on all 4,518 source files. No check found anything new in those three.
  Stated bounds: an apostrophe in the text of a page can still hide the rest of its own line.
  Who must act: nobody.
