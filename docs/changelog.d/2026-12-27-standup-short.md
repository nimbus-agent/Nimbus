- **2026-12-27: `nimbus standup` is short enough to paste.**
  What changed: each section lists its newest 10 entries and says how many more there are; `--all` lists up to 50, as before. "Reviews given" lists each pull request once, with the number of your reviews, instead of one line for every reply. `--json` keeps its lists of up to 50 and gains `reviewedPrs`, `counts.reviewedPrs` and `perSection`.
  Who must act: nobody. A script that reads the text and needs more than ten entries adds `--all`.
