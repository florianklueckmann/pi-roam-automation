# Fresh context for scheduled runs

Status: design record; implemented on the feature branch, not deployed. Prepared 2026-12-28 on
`feat/isolated-scheduled-runs`.
Fork: https://github.com/florianklueckmann/pi-roam-automation
Local remotes: `origin` points to the fork, `upstream` to badlogic's repository.

## Problem

`runs.ts` currently sends each task through `SessionControl.send` without an explicit
conversation. The session's current main conversation receives the input. All earlier
checks, tool output and reports therefore accumulate in its transcript/model context.
Compaction and suppressing final reports do not provide isolation.

## Product contract

Add an execution setting, initially opt-in:

- `main`: existing behavior, preserved for existing schedules and migrations.
- `isolated`: one fresh model conversation per occurrence. No prior chat history,
  no previous run transcript, and no fork of main's history.

One automation remains visible. Its Runs panel shows executions and their results;
there is no new top-level session per occurrence. The originating chat is neither
reset nor fed automatic completion messages. Normal instructions and permitted tools
still apply; fresh context is not a security sandbox or an empty system prompt.

Each occurrence receives the complete task and optionally a small, explicitly managed
state object. State is not an implicit summary of all earlier runs. For the repository
monitor a later version could store a last-seen status, evidence URLs and checked time.
No automatic long-term memory is needed for the initial version.

Model: allow an explicit per-schedule model/thinking choice, or documented inheritance.
For the existing monitor, pin GPT-6.1 Terra / high. Preserve the source session's access
controls and applicable tool configuration; do not broaden them for execution.

## Reference: t3code

Inspected public sources:

- https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/scheduledTask.ts
- https://github.com/pingdotgg/t3code/blob/main/apps/server/src/scheduledTasks/ScheduledTaskService.ts

Its modes are `new_thread`, `continue`, and `fresh_session`. The latter retains a
visible thread while starting a fresh provider session, passing `freshContext: true`.
This is the desired semantic distinction: history retained for people need not become
history supplied to the next model request. This proposal adopts that principle, not
an assumption that Pi Roam has the same API.

## Pi Roam API finding

The installed version exposes `SessionControl.send({ conversation?, text, author,
requestId, whenBusy?, entry? })`, `answer`, and `stop`. There is no `freshContext` flag.
An explicit conversation must already exist; sending does not create it.

The supported agent subagent tool has `context: "fresh"`, but invoking main to call
that tool would itself grow main's context. Ordinary subagent completion also reports
back to main. Neither behavior is appropriate here.

Recommended implementation: a server-only worker remote in this plugin, backed by
Durable execution tasks. Follow the built-in subagent lifecycle using exported
worker primitives; do not import private implementation files or modify Pi's install.
If the required primitive cannot be used through a supported export, propose a small
Pi core API instead of relying on a private import.

A fresh sibling session per run is a possible high-level-API fallback, but not the
preferred UX: it creates session clutter and does not inherit session-local settings
by default. Sessions are leaf workspaces, so execution sessions cannot be nested
under the originating session.

## Execution lifecycle

1. Persist an occurrence identified by the existing stable slot/manual run key.
2. In the session worker, create a task-owned fresh conversation with
   `tx.createTask` / `tx.createConversation`, never `forkConversation`.
3. Persist the occurrence-to-conversation mapping before submitting work.
4. Register the execution via the session agent's legitimate `AgentKind.addAgent`
   access. Reconcile already-registered executions on retries; registration itself
   is not idempotent. Do not change main with `setMain`.
5. Await settings/readiness, then submit plugin-authored input to that exact
   conversation using the stable request ID.
6. Track durable submission settlement. Save the final result/error in the run
   record; do not send a completion report to main or invoke a second model to
   render a notification.
7. Archive the completed execution registration. Retain its report for inspection;
   present history with pagination. Archival is not deletion. Transcript deletion
   and a configurable retention policy are separate work, not an implicit default.

Install durable task definitions independently of the automation tools switch, so
unfinished work remains resumable after a restart. Isolated runs use their own
cancellation lifecycle rather than the main conversation's running turn.

Suggested run record:

```
runKey, automationId, sourceSession, conversation,
phase, startedAt, finishedAt, result, error
```

Phases must distinguish dispatch/queued/running/succeeded/failed/cancelled.
Today's `sent` means accepted input, not a successfully completed check.

Dedupe is scoped to the target conversation. Retrying in a new conversation defeats
request-ID dedupe. Persist and reuse the exact same target after crashes. Reconcile
creation, registration, submission, settlement, result storage and archival separately.

For overlapping occurrences, define an explicit initial policy: one active isolated
run per automation; record skipped overlapping occurrences rather than queueing an
unbounded backlog. Other automations and main remain independent.

## Results and compatibility

- Add an automation Runs view and latest-result summary. This is data rendering,
  not a message to main and not another model call.
- Report `NO_REPLY` as a quiet completion; it does not prevent the model call that
  performs the check.
- Existing main-mode Discord delivery remains unchanged. Isolated-mode delivery
  needs an explicit adapter; do not assume the main-conversation Discord hook will
  post an isolated result. Start with in-app results, and document that limitation.
- Some tools are main-only. Explain this restriction for isolated tasks rather than
  silently granting them more access or assuming existing tasks remain equivalent.
- Do not silently migrate existing schedules to isolated execution.

## Files likely to change

- `contract.ts`, `own.server.ts`, `store.ts`: execution mode, durable run records,
  model choice, backward-compatible schema/storage migration.
- `runs.ts`: main delivery versus isolated dispatch; accepted versus completed.
- New worker execution contract/implementation and durable task definitions;
  register them in `worker.ts` and corresponding server orchestration.
- `tools.ts`, `agents.ts`: execution mode inputs and run/result inspection.
- `automation-make.tsx`, `automation-settings.tsx`, `messages.ts`: mode selection,
  explanatory labels, result/history UI.
- README and integration tests.

## Acceptance tests before rollout

1. Put a unique marker in main and in run 1; run 2's actual model input contains
   neither marker. Assert on provider inputs, not an agent's claim of forgetting.
2. Main's transcript and main conversation ID do not change during isolated runs.
3. Each occurrence gets a distinct conversation; a retry of the same occurrence
   reuses its conversation and does not execute its input twice.
4. Fresh context still gets the selected model, required instructions and permitted
   tools; unauthorized tools/access are not added.
5. Restart at each lifecycle boundary: creation, registration, submission, completion,
   persistence and archival. No duplicate execution or lost terminal result.
6. Failures, cancellation, timeout, overlapping runs and source-session archival or
   removal have explicit outcomes. Optional archival retries are bounded; unresolved mandatory
   stop acknowledgement retains the occurrence gate. Idle is never treated as success.
7. Existing schedules migrate as main mode and existing tests remain green.
8. Repeated isolated runs produce no extra main-agent/model turns for reporting.
9. Result views paginate correctly, enforce access, and do not send old transcripts
   into subsequent model calls.
10. A live repository-check smoke test uses isolated mode only after these tests pass.

## Optional second phase: avoid unnecessary model calls

For polling monitors, a deterministic preflight can fetch relevant metadata/content
and compare fingerprints. An unchanged snapshot can be recorded without invoking an
LLM. A changed snapshot triggers a fresh-context assessment; fetch failures must be
reported as failures rather than interpreted as unchanged. This is independent of
context isolation and should not complicate the initial execution-mode patch.

## Initial implementation scope

The first implementation deliberately limits the UI to the latest isolated result rather
than a full Runs browser. Each execution is still a fresh task-owned conversation, its
registration archived on completion, and its transcript retained outside main. There is
no automatic transcript deletion. Model/location are captured from session settings at
execution creation; per-schedule model overrides and structured cross-run memory are
future work. There is a one-hour deadline. Concurrent manual requests while an automation
is active are ignored, as in the existing scheduler; elapsed recurring slots are coalesced
rather than creating a backlog. There is no separate skipped-occurrence ledger yet.

These narrower choices avoid expanding the feature into a job-management platform while
preserving the central guarantee: neither main nor prior-run transcripts enter a later
isolated run, and results do not wake main.

## Deployment

Development is on the fork's feature branch. The installed plugin and existing daily
monitor have not been changed during development. A tested build must be installed and
the monitor explicitly opted in before its behavior changes.
