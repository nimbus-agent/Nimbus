- **2026-12-28: the CLI reference is one page per group of commands (documents and their checks only).**
  What changed: `docs/cli-reference.md` had 8,800 lines on one page. It is now the index: the flags every command shares,
  a table of the pages, a table that leads to every command by name, the exit codes and the environment variables. The
  descriptions moved word for word to 33 pages in `docs/cli/`, none longer than 500 lines. Links in the documents, the
  skills and the documentation site lead to the new pages.
  `audit:doc-refs` now also checks the `#section` of a link, in every document but the dated record, and the documentation
  site's links to files of this repository. A test holds the pages and the index together: every command has a heading on a
  page, and the index leads to it.
  Stated bounds: a link from outside to a section of the old page (`cli-reference.md#nimbus-ask`) opens the index at its
  top; GitHub cannot forward it. `cli-reference.md#environment-variables`, which released programs print, still works.
  Who must act: nobody.
