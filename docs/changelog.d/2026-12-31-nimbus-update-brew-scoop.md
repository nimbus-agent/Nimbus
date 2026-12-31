- **2026-12-31: `nimbus update` updates Homebrew and Scoop copies.**
  What changed: it only printed the package manager's command. It now shows both versions, asks, stops the gateway, runs `brew upgrade nimbus` or `scoop update nimbus`, and starts the gateway again. `--check` exits 1 when a newer release exists and 2 when it cannot tell. The other package managers need an administrator password or the owner's own configuration, so their command is still printed.
  Stated bounds: Scoop updates nothing while this command runs, so the update happens right after it ended, in the same window, and the exit code cannot say how it went.
  Who must act: nobody.
