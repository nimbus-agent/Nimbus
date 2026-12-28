- **2026-12-27: `nimbus tui` has `/help`, `/connectors`, `/watchers`, `/standup`, `/clear` and `/exit`, and notices a gateway that goes away (CLI only; no schema, invariant or IPC change).**
  What changed: typing `/` lists the commands above the input box; an unknown one is not sent to the model. `/standup` shows your standup of the last 24 hours in the conversation, and `/clear` starts a new one. A gateway that goes away in the middle of an answer no longer leaves the app at `Answering`: the text so far stays, the banner appears and it reconnects. The status line says `/ for commands`.
  Stated bounds: a stopped `/standup` may still finish in the gateway; `/clear` leaves the scrollback.
  Who must act: nobody.
