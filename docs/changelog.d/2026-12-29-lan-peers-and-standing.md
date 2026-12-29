- **2026-12-29: `nimbus lan peers` works with a paired gateway, and the docs say what `--standing` does.** What changed:
  the command crashed as soon as one gateway was paired, because the gateway answered with the column names of its
  database. `docs/cli/team.md` said that `nimbus team namespace grant --standing` keeps a grant for longer. Every grant
  stays until it is revoked; `--standing` means that the peer's queries are answered without asking you. The example used
  a role that does not exist (`reader`), and a wrong role is now answered with the ones that do.
  Stated bounds: what a grant allows is unchanged.
  Who must act: whoever granted with `--standing` and wants to be asked grants again without it.
