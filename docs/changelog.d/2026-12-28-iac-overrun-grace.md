- **2026-12-28: a Terraform apply that runs past its time limit gets its minute to finish (`lazy-mesh/iac-runner/iac-child.ts`).**
  What changed: the runner sent SIGTERM at the limit and meant to wait a minute before the hard kill. SIGTERM ends the
  sandbox and everything in it at once, so on Linux Terraform was killed in the middle of the apply, which can leave a
  partly written state and a lock behind. Now the child's input is closed at the limit and it gets the time to finish:
  60 s for an apply, a destroy or a CloudFormation deploy, 3 s for the rest, 15 s when the gateway stops. Only then come
  SIGTERM and, seconds later, SIGKILL. The call still fails at its limit with the same text, and the working directory
  stays locked until the child is gone.
  Stated bounds: Terraform is not told that the time is up; it finishes, or it is killed at the end of its grace. On
  Windows `nimbus stop` ends the gateway process itself, so an apply that is running then is ended with it.
  Who must act: nobody.
