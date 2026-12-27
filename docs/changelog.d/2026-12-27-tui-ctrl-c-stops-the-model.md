- **2026-12-27: Ctrl+C in the terminal app stops the model (CLI only).**
  What changed: in `nimbus tui`, Ctrl+C during an answer only stopped showing it, while the model went on writing it in
  the background. The gateway is now told to stop, as the desktop app's Stop button does. If it cannot be told, a line
  says so. Pressing Ctrl+C twice still exits.
  Who must act: nobody.
