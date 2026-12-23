- **2026-12-23: the desktop app drops an approval prompt that ran out of time (desktop app only; no schema, IPC or allowlist change).**
  What changed: the gateway gives up on a prompt after two minutes and says so, but the app ignored that. The popup kept showing the dead prompt ahead of every later one, answering it only showed an error, and a profile switch kept waiting for it. The app now removes the prompt when the gateway drops it.
  Who must act: nobody.
