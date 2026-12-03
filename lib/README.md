# lib/ — vendored harness modules

Byte-identical copies of modules from
[tjcrims0nx/openmind-harness](https://github.com/tjcrims0nx/openmind-harness)
at main `6be9bb4`, kept so this plugin is self-contained and behaves
exactly like the harness stores it reads. Do not edit them here; fix
upstream in the harness and re-vendor.

- `trace.mjs` — `redact()` / `errorDiagnostic()` (the token and
  absolute-path redactor; applied to every tool result).
- `tool-policy.mjs` — `ToolPolicy` (allow / ask / deny).
- `state-lock.mjs` / `state-recovery.mjs` — exclusive state locks,
  corrupt-file quarantine, fail-closed read errors.
- `task-queue.mjs` — durable task queue (same `tasks.json` format).
- `memory.mjs` — approved, scoped memory store.
- `trace-journal.mjs` — hash-chained audit journal.
- `agent-bus.mjs` — durable agent mailbox.
- `skill-proposals.mjs` / `skill-studio.mjs` — reviewable skill
  proposals (the plugin only proposes and lists; review/publish is
  never called).
- `doctor.mjs` / `sandbox.mjs` — capability diagnostics and the
  Bubblewrap isolation probe used by `omh_doctor`.

Deliberately NOT vendored: `queue-handlers.mjs` — it imports the
agent-runner and sandbox execution surface. This plugin never executes
tasks; `tools/omh.mjs` ports only its `workspace.read` path
validation so the queue accepts the kind.
