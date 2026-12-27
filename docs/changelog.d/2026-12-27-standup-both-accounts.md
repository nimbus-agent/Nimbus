- **2026-12-27: `nimbus standup` counts your GitHub account too, when the index holds it as another person (gateway).**
  What changed: with your tickets under your email address and your pull requests under your GitHub name, the standup
  used only the first and listed no pull request. It now counts both, names them under "for" and "and", and gives the
  `nimbus people link` command that makes them one person for every command.
  Stated bounds: with `[user] me_person_id` set, only that person is counted, and the GitHub account is named under
  "Gaps". Only the account GitHub is connected with is added; `catchup`, `negotiate` and `oncall` still use one person.
  Who must act: nobody.
