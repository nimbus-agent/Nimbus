- **2026-12-30: settings in single quotes work.** **What changed:** `cwd = 'C:\repo'` in `nimbus.toml` is valid TOML and
  usual for Windows paths, but Nimbus kept the quotes as part of the value, so the setting matched nothing. A
  single-quoted value, also in a list or in a `[posture.target.'id']` header, is now read as written, with `#`, `,` and
  backslashes in it. **Stated bounds:** a quote that never closes is still not read as a string, and the lists that are
  strict on purpose (`[guard]`, `[clips]` and what a role pack may set) still take double quotes only. **Who must act:**
  nobody. A setting in single quotes that had no effect until now takes effect, so look at yours if you have any.
