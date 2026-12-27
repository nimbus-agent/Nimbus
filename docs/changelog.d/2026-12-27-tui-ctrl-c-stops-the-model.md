- **2026-12-27: Ctrl+C in the terminal app stops the model (CLI only).**
  What changed: `nimbus tui` left the terminal in its line mode, so the first Ctrl+C never reached the app, and the app
  itself only stopped showing the answer while the model went on in the background. The app now reads each key itself.
  The first Ctrl+C tells the gateway to stop, keeps the text already shown, and declines an approval that is open for
  that answer; the second one, within two seconds, exits. If the gateway cannot be told, a line says so. An approval is
  now answered by its key alone, without Enter.
  Who must act: nobody.
