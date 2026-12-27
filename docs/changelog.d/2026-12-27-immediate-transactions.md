- **2026-12-27: approvals, captures, extensions, memory and the other stores wait for the database instead of failing with "database is locked".**
  What changed: the write lock is taken at the start of every writing transaction, as the syncs have done since #2667. A static check (`write-transactions`) now refuses the old form.
  Who must act: nobody.
