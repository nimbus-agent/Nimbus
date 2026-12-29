- **2026-12-29: `nimbus ask` lists the tickets of "which open or in progress Jira tickets ...?".** What changed: a
  question that starts by asking for one source's issues, tickets or pull requests in one state is answered from the
  stored list, as "what is open on Jira?" already was. Before, a word search picked some of them, and a ticket could be
  missing without a word. "In progress" is a state of its own now, also in an exact count.
  Stated bounds: "in progress" is known for tickets only; an open pull request does not say whether somebody works on
  it. "To do" and "done" are not read as states. A question that names a second source is still a word search.
  Who must act: nobody.
