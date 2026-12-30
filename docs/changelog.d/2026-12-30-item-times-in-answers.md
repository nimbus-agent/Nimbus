- **2026-12-30: `nimbus ask` knows when things happened.** What changed: the model now sees when a pull request was
  opened and merged, an issue or incident opened and resolved, and a deployment started and finished, and what time it
  is now. "Which pull requests were merged in the last week?", "the newest pull request" and "incidents yesterday" are
  answered from the time of that event and no longer from the last change, where an old pull request with a new comment
  pushed out one merged two days ago. Nimbus adds a line under such a list with the number, the span, and how many
  items hold no such time.
  Stated bounds: no times for messages, mail, calendar events, builds, releases, files and cloud resources. GitHub
  issues hold no time of opening and Bitbucket pull requests none of merging, so they are counted in the line, not
  listed. A question that also names a topic is still searched by its words.
  Who must act: nobody.
