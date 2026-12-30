- **2026-12-30: `nimbus ask` answers "which open Jira tickets are assigned to Dana?" and "who works on SHOP-20?".** What
  changed: the assignee is read from the index, for Jira and Linear, instead of being guessed from the ticket's text or
  its creator. "Assigned to me" and "unassigned" work for monday.com too. Nimbus adds the exact number under the answer.
  With two people of one name it lists nothing and says so.
  Stated bounds: only when the answer cannot leave the computer; with a remote model, over HTTP or MCP, from ChatOps and
  with `--at` such a question is answered as before. The question must name the source. Other forms ("Dana's tickets") are
  not recognised, and a team, two people or a time beside the name gets no such list.
  Who must act: nobody; `nimbus index rebody` adds the assignee to tickets that were stored before.
