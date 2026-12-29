- **2026-12-29: `nimbus team listen` shows everything colleagues ask you, and only you can answer it (invariants I5,
  I17, I18, I20, I21, I24, I35, I63; IPC: who may call `federation.*`, `teamvault.*`, `hitl.*`, `computer.*`).**
  Colleagues can ask five kinds of question, and the terminal showed two of them; a vote, a preflight request and a
  delegated decision reached no screen at all. **What changed:** `nimbus team listen` asks all of them and the chat
  bot's question, one at a time, and says what a yes does: the command and folder of a preflight, all inputs of a tool
  that needs votes, the namespace that is shared. It also shows what was waiting before it started, closes a question
  when its time is over or somebody answered it in another window, preselects No, and ignores an answer given within
  half a second. The system notification for such a question now names that command. `nimbus team consent`,
  `nimbus team approve|deny` and `nimbus preflight approve|deny` (`deny` is new) answer one by its id and end with
  exit code 1 when nothing waits for it. The questions go to the command line and the desktop app only, and only those
  two can answer them, pair, grant, delegate, change the team vault or open a pairing window; until now any program on
  the computer could do almost all of that. What only a colleague calls (`federation.query`, `federation.invoke` and
  eight more) is refused on this computer's own socket, where a program could write any colleague's name. An answer
  given here counts in your own name only, so one person can no longer fill a rule that needs two. A gateway whose own
  sign-in is invalid decides nothing for a colleague, and all of `computer.*` answers the command line alone. The chat
  bot's question can now be answered while team federation is off, and the two numbers on the status page
  (`nimbus_hitl_pending` in the metrics) count everything that waits, votes included. **Stated bounds:** no Nimbus
  program sends a colleague's vote yet, so a rule that needs two or more people is met by nobody and the tool does not
  run; the desktop app has no screen for these questions; the kind a program declares is its own claim, not proof;
  tool inputs over 8,000 characters are refused when a vote is needed, and so is a preflight ref or symbol name over
  300. **Who must act:** whoever answers with `nimbus team approve --as <another name>` (refused now: answer without
  `--as`), and whoever has a script or an old command line that talks to the gateway without saying what it is: it can
  no longer answer, pair, grant, delegate, change the team vault or open a pairing window. A program that drives
  computer use has to say that it is the command line (`cli`).
