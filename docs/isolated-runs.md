# Isolated execution

## Why a separate conversation

Main-mode automations send their tasks to the session's current main conversation. This is useful for reminders
and follow-ups, but independent recurring checks accumulate unrelated history. Compaction or suppressing a final
answer does not give the next run a fresh context.

`execution: "isolated"` creates a task-owned conversation per occurrence in the same session. It neither forks
main's history nor resets or replaces main. A normal subagent completion report would wake main again, so this
execution driver saves the result on the automation instead. No extra model call is needed to display it.

Pi Roam 1.11's `SessionControl.send` targets existing conversations; it does not create one or offer a fresh-context
flag. The driver uses exported worker/Durable primitives behind a server-only remote, without private Pi imports.
Creating a separate top-level session per occurrence would instead clutter the session list and require copying
session-local configuration.

## Lifecycle and ownership

- `execution-store.ts` persists a pending occurrence before dispatch: stable run key, source session, task snapshot, deadline
  and cancellation state. One automation has at most one active isolated occurrence; overlapping manual requests
  are ignored and missed recurring slots are coalesced rather than queued.
- `execution-worker.ts` atomically creates the occurrence document, background supervisor and fresh conversation.
  The session's model and location are captured at creation. Its applicable instructions and permitted tools still
  apply; main-only tools remain unavailable. A main-chat Stop does not stop the independent supervisor.
- `execution-task.ts` registers the conversation using the session agents' actual Spawn rights, waits for readiness
  and admits the task once. Registration is reconciled on retry because `addAgent` is not itself idempotent.
- Durable submission settlement determines success, failure or cancellation. Idle state alone is not success.
  The latest report is exposed through `latestRun`; no completion input is sent to main. Main-mode run timing
  still records accepted delivery, whereas isolated run timing advances after execution has stopped.
- The driver then confirms child-stop and attempts registration archival. Archival is optional cleanup, not
  deletion of the conversation or its transcript.

The scheduler in `store.ts` calls the driver's run/recovery hooks and checks its completion gate in the same
transaction that advances the schedule. The driver receives the store's existing table handle; it does not open a
second store or introduce a cross-store commit boundary. Timing, normal dispatch errors and main-mode delivery
retain their existing behavior.

The durable task definitions are installed independently of the automation-tools switch, so disabling those tools
does not prevent already-pending work from recovering.

## Recovery and cancellation

Request deduplication is scoped to a conversation. A retry therefore reuses the saved conversation and request ID;
creating a different conversation on retry would defeat deduplication. Supervisor fault recovery targets cleanup of
the existing conversation and never resubmits its input.

A terminal-looking report and confirmed child-stop are separate facts: the worker returns `{ run, stopped }`.
The server retains the pending occurrence and its cancellation intent through uncertain RPC replies and restarts.
It releases the occurrence only after stop acknowledgement or definitive source-session deletion. A failed report
may therefore be visible while the automation is still waiting for its work to stop.

The one-hour execution deadline requests cancellation; it does not grant permission to start overlapping work.
Individual stop attempts are bounded, but the durable obligation to obtain acknowledgement remains. Optional
registration archival has a persisted 30-second grace period and cannot replace a saved successful result.

Moving or deleting an automation requests cancellation of its pending source-session execution. Archiving the source
session suspends its worker according to Pi's lifecycle; restoration resumes reconciliation, subject to the original
deadline. Pausing an automation prevents future scheduled occurrences, not work already in progress.

## Compatibility and privacy

The kind and automations-table migrations are additive; existing schedules default to `main`. Mode changes affect
future occurrences only. Existing main-mode Discord delivery is unchanged. Isolated reports are saved in-app;
there is no automatic Discord delivery, and `NO_REPLY` is retained as a quiet result.

Isolated results and errors live only in `latestRun`, guarded by `latestRunSession`. Public readers hide that report
when its source differs from the automation's current session. Starting a destination run replaces that report
atomically; there is no second copy of its error in the legacy `lastError` field to relabel accidentally.

The legacy timing/error fields keep their existing main-mode and dispatch semantics, including historical errors.
An isolated execution's success or failure is shown in its latest-run panel, not inferred from the scheduling status.
This change does not add a new privacy policy for historical main-mode errors.

A compatibility migration handles the previously installed development schema, which did copy execution errors
into `lastError`. It clears source-tagged legacy error caches before dropping the obsolete `lastErrorSession` column;
the session-owned latest report remains intact. Errors from upstream's version-1 table are preserved unchanged.
Both upgrade paths retain task, timing and request identity. Pending occurrences keep their existing table and keys.

## Scope and tests

Settings show only the latest isolated result, with display text capped at 50,000 characters. Execution transcripts
remain stored but are not supplied to later runs. Full history browsing, retention/deletion policies, per-automation
model overrides, explicit cross-run memory and delivery adapters are outside this change. Context isolation does
not imply a separate security sandbox.

Tests inspect actual provider requests for main/previous-run markers (`test/isolated-e2e.test.ts`), reopen Durable
storage at lifecycle boundaries (`test/isolated-lifecycle.test.ts`), and exercise uncertain cancellation and bounded
archival (`test/isolated-cleanup.test.ts`). Server restart, move privacy, old-table migration and UI behavior have
separate coverage in `test/isolated-server.test.ts`, `test/isolated-privacy.test.ts`,
`test/isolated-migration.test.ts` and `test/automation-page.test.tsx`. The existing migration suite also exercises
process termination while moving legacy schedules.
