- **2026-12-25: `nimbus exec` and generated tools work in a released build (gateway; no schema, invariant or IPC change).**
  What changed: approved code runs as `<this executable> -e <code>`. In a source tree that executable is `bun`; in a released build it is the gateway, which ignored `-e` and tried to start a second gateway, so every run failed. The gateway now sets `BUN_BE_BUN=1` for exactly that child (`inlineCodeEnv` in `packages/gateway/src/platform/runtime-layout.ts`), and never for the sandbox wrapper around it. `install-smoke.yml` runs code through the installed binary, and through its sandbox on Windows and macOS.
  Stated bounds: the Linux check starts the code directly, without bubblewrap.
  Who must act: nobody.
