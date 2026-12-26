- **2026-12-25: A watcher that could never fire is refused, and Escape closes the desktop app's windows (gateway + desktop; no schema, invariant or IPC method change).**
  What changed: `watcher.create` stored any text as the condition, so a typing mistake became an enabled watcher that
  never fired and never said why. It now refuses a condition that is not JSON or has no `filter` object, a
  `filter.service` or `filter.affectedService` that is not text (the engine ignored it and watched every service), a
  broken graph predicate, and an action other than `notify`. The Create Watcher window shows the reason and keeps
  what was typed. It no longer offers the actions "webhook" and "workflow": nothing ever performed them, and such a
  watcher only showed a notification.
  Escape now closes each pop-up window that offers Cancel or Close, also with the cursor in a field, and each is
  marked as modal for screen readers: focus moves into it, Tab stays inside, and focus returns when it closes. A running export, import or deletion stays open.
  Stated bounds: watchers saved earlier are left as they are, broken ones included.
  Who must act: nobody has to. If you saved a watcher with the action "webhook" or "workflow", know that it notifies
  and does nothing else.
