- **2026-12-30: `nimbus team vault put` works again, and a colleague's preflight check runs on Windows (invariants I1,
  I24).** Three repairs, found with two test gateways. **What changed:** the gateway asks you before it stores a team
  secret, but `nimbus team` never showed that question, so `nimbus team vault put` always ended after 30 seconds with a
  timeout and stored nothing. It asks now, and waits as long as `nimbus vault set` does; `nimbus vault delete` waits as
  long too. On Windows no command of a colleague's preflight check (`nimbus preflight`) ever started, and they read
  "failed (exit 68)": the command was given an environment in which Windows starts no program. It gets the same small
  environment as a connector now (`PATH`, the system folder, a temporary folder), on every system. And when that command
  is killed before it ends (out of memory, a crash), the colleague reads "stopped before it finished" and not "passed";
  a command that cannot start is reported at once and not after its whole time limit. **Stated bounds:** the command
  still sees only its own folder and the programs of the system, and no network, so a tool installed in your home folder
  may not start; without a terminal the approval question is declined, as everywhere else. **Who must act:** nobody.
