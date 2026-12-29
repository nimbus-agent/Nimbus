- **2026-12-29: the agreement check looks at who wrote each commit (CI only).** The action that collects signatures believes
  the name written in a commit that belongs to no GitHub account, reads only the first 100 commits, and never asks
  whether the account that opened the pull request signed. So a pull request could pass with work that nobody had signed
  for. **What changed:** a second step in the `cla` job
  ([`cla-authors`](https://github.com/nimbus-agent/.github/tree/main/actions/cla-authors)) fails unless every commit
  carries an e-mail address of a GitHub account that has signed, and the account that opened the pull request has signed
  too. It leaves one comment that says what to do. All ten repositories with the check run the same step, and the weekly
  `audit:cla-coverage` goes red when one of them differs. **Stated bounds:** a person who signed can still write a commit
  in the name of another person who signed, and co-authors are not looked at. **Who must act:** a contributor whose
  commits carry an address that no GitHub account has: add the address to the account, or write the commits again.
