- **2026-12-26: `nimbus ask` keeps to the source a question names, and knows what is open.** "What is open in acme/shop
  on GitLab? Use only GitLab." was answered from GitHub and GitLab together, and called a merged merge request open.
  What changed, for answers by a local model: "only GitLab" uses nothing else, also when nothing is found; "on GitLab" is
  searched first, and all sources only when it gives nothing. Nimbus says which of these happened. A question about open,
  closed or merged items reads them as a list, by source or by repository, on GitHub, GitLab and Bitbucket. The model is
  given each item's state, and "unknown" for an issue or pull request without one. "How many" questions count inside
  the source and state named, with either kind of model. `nimbus explain last` shows the sources asked for.
  Words in quotes are search text, never a source or a state. A question that leaves a state out ("not closed") gets no list
  and no count.
  Stated bounds: English only; a source counts by its product name, in lower case only for names that are no English
  words; an extension's source is not recognised; a remote model still chooses its own searches.
  Who must act: nobody.
