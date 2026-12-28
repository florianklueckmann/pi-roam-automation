# Automation

An automation wakes a session's agent on a timer, or once at a time. You ask the agent ("check my tweets every 13
hours and tell me what's new", "remind me to call the dentist in 2 hours"), or make one yourself in the session with
**+ New**. By default each run sends the task to the session's main conversation and the final answer is its report.
This fork also supports isolated execution with fresh context per run (below).

Each automation is a thing in its session, like a document: it has a name, you can open, rename, share, move and delete
it, and the session's Things [list it](docs/5-things.png). The Pi's owners also see all of them in the coding app's rail, under
**Automations**, a line below the sessions that opens in place.

<img src="docs/1-rail.png" width="384" alt="The coding rail's Automations section: five automations, when each runs next, one paused, a one-off due in 2 hours and one done">

## Install

Into a running Pi (Pi Roam 1.11 or newer): **Add plugin** on the Plugins page with this repository's address
(`https://github.com/badlogic/pi-roam-automation`), or from a terminal on the Pi's machine:

```sh
pi-roam plugin install https://github.com/badlogic/pi-roam-automation
```

It has no runtime dependencies.

## Fresh context per run (this fork)

Choose **Execution → Fresh context each run** when making an automation or in its Settings.
The agent tools accept `execution: "isolated"` on `schedule` and `change`:

```js
await tools.badlogic__automation__tools__schedule({
  name: "Repository maintenance notice",
  prompt: "Check https://github.com/badlogic/pi-roam-automation for an official deprecation or discontinuation notice. Report the result and evidence URLs.",
  every: "1d",
  execution: "isolated",
});
```

Each occurrence runs in a **new, task-owned conversation** in the same session. It does not
fork the main chat or reuse an earlier run's transcript. The session's model and location
are captured when execution starts; the session's applicable instructions and permitted
tools still apply. Main-only tools are unavailable. Write the task so it makes sense on
its own; an instruction such as “check the repository we discussed above” is not enough.

The main conversation is neither reset nor sent a task/completion message. The automation's
Settings show the **latest isolated run**, its status, timestamps, result and error. The
agent tools return it as `latestRun`. The saved display text is limited to 50,000 characters;
the full answer remains in the execution transcript. Displaying that result does not call
another model. Completed execution registrations are normally archived (bounded, best-effort
cleanup); their transcripts remain stored, but are not included in later runs. This is context isolation, not transcript deletion or a
separate security sandbox. There is no full run-history browser or automatic retention
cleanup in this version.

Existing schedules and calls that omit `execution` retain **Continue main chat**
(`execution: "main"`). Mode changes affect future occurrences, not work already running.
Isolated results are **not automatically posted to Discord**. Use main mode for existing
Discord/report-to-main workflows. `NO_REPLY` is a quiet result, not a way to avoid the
model call needed to perform the check.

Isolated execution persists the occurrence and its conversation identity before submission,
so a restart retries the same target rather than creating another execution. There is at
most one active isolated occurrence per automation. Additional Run now requests are ignored
while it is active or awaiting confirmation that it has stopped. The execution deadline is
one hour: expiry requests cancellation, but no successor starts until the worker confirms
the child has stopped (or its session has been deleted). Optional registration archival has
a bounded grace period and cannot replace a saved successful result.
Archiving a source session suspends its work according to Pi's lifecycle; restoring it
resumes pending work, subject to that deadline. Pausing an automation prevents future
scheduled occurrences; it is not a Stop for a run already in progress.

Results and error details from one session are not shown after an automation moves to
another. For historical errors in the previous automations-table format, the original
error-producing session cannot be established reliably: the text is retained internally
but hidden after migration until a new error is recorded with known provenance.

The fork is https://github.com/florianklueckmann/pi-roam-automation. The development branch
is `feat/isolated-scheduled-runs`; this feature is not part of the upstream installation
instructions above until merged there.

## How it works

- **An automation** (the kind `badlogic.automation.schedule`): its name is the thing's name, and the session it lives in
  is the one it wakes. Opening it shows its task, how often it repeats, its next run, a Paused switch, its last run and
  why that failed, and **Run now**. Under its name stands its status: "in 3h", "once, in 2h", "paused", "done",
  "failed". Deleting it ends it. An Editor of the session, its own agents among them, makes and changes one; a Viewer
  sees it.

  ![An automation's page](docs/2-automation.png)

  <img src="docs/3-automation-phone.png" width="390" alt="A one-off's page on a phone">

- **Making one:** **+ New** in a session, then Automation: its task, how often it repeats (or Once), and its first run.
  Without a name of your own it is named after its task.

  ![The make form](docs/6-make.png)

  <img src="docs/7-make-phone.png" width="390" alt="The make form on a phone">

- **Only in a session:** nowhere else is there an agent to wake, so a make anywhere else is refused. Moved to another
  session, it wakes that one from then on. Moved to a place that is no session, it stays but wakes nobody: its page
  says so, and its runs fail until it is moved into one.
- **Tools** (`badlogic__automation__tools__<verb>`, behind code mode, the main conversation's only): `schedule({ name,
  prompt, every?, first? })`, `list()`, `change({ schedule, name?, prompt?, every?, next? })`, `pause`, `resume`,
  `run` (once now, its next run kept) and `remove` (`{ schedule }`). `schedule` and `change` also accept
  `execution: "main" | "isolated"` (omitted on creation: `"main"`). They act on the automations in the calling session
  alone; another session's is refused as unknown. `schedule` is the thing's id. `every` is a whole number and `m`, `h`
  or `d` (`"90m"`, `"13h"`, `"1d"`), 15 minutes to 365 days; `first` and `next` are ISO date-times with a zone. At most
  20 automations a session. Each answer says when a schedule runs: `"every 13h"`, `"once at <time>"` or
  `"ran once at <time>"`.
- **One-offs:** `schedule` with `first` alone (no `every`) runs once at that time, a minute to a year ahead. For
  reminders ("remind me to call the dentist in 2 hours", "tomorrow at 9, tell me to send the invoice"), follow-ups
  ("look at the deploy again tonight and tell me whether the errors are gone") and waiting on others ("check back on
  Armin's review of PR #412 this afternoon"). After its run a one-off is done: kept and shown with the time it ran, it
  never runs again by itself. Run now runs it once more and leaves it done; resume is refused; `change` with a new
  `next` runs it again then, with `every` it repeats from then on. Remove deletes it.
- **Automation tools** (`badlogic.automation.tools`, a set of agent tools): one in Pi, one switch per tool, in a place's
  Settings under Agent tools. A closed place (Inherit things off) has none until somebody lets it in or makes one there.
- **A main-mode run** sends, as the plugin (author `Schedule: <name>`), to the session's main conversation of the moment (a
  handoff's new one too): the schedule's name, interval and run number (a one-off: "one-off task") and previous run,
  then its task. It waits behind a run under way (`followUp`). Its request id is the schedule's and the slot's, so a run
  sent again after a restart is placed once.

  ![A run in its session: the schedule's input and the agent's report](docs/4-run.png)

- **Timing:** one timer on the server, armed for the earliest due automation. Its slots are its next run plus whole
  intervals; a run late by several (Pi was down) runs once, and the next is the first slot after it. A resumed one
  doesn't catch up either; a one-off whose time passed while it was paused runs when resumed.
- **Sessions archived or removed:** an archived session's runs are skipped (the automation says "the session is
  archived"); a removed session's automations go with it.
- **The rail** (owners only, everyone else sees nothing): one line, **Automations** with the count, folded until you
  open it (kept per person on the device), below the sessions and above Archive (in a Pi Roam whose Archive is part of
  the tree, below it). Open: every automation of the Pi with its status, the next to run first, the paused and the done
  last. A press opens the automation.

## Coming from 0.2.0

Schedules were rows only this plugin could show. At the first start with this version each becomes an automation in its
session, with its name, task, interval, next and last run, count, last failure and pause; a run missed while Pi was
down runs once. A stop in the middle loses and doubles nothing: the next start goes on. An archived session's wait until
you bring it back; a removed session's are dropped. An agent may go on naming a schedule by its old id.

Going back to 0.2.0 shows none of them: they are there again with this version.

## With Discord

A schedule made in a Discord channel's session (`badlogic.discord`) reports to the channel: the Discord plugin posts
the answer of every run whose input isn't only from people writing in Pi, and a schedule's input is the automation
plugin's. Ask for the schedule in the channel itself (or in the channel's session in Pi). To report to Discord from
another session, the scheduled task can message the channel's session through agent to agent: that agent's answer is
posted. A run with nothing worth reporting is told to answer with exactly `NO_REPLY`, which the Discord plugin never
posts: a check that finds nothing new stays quiet in the channel.

## Limits

- An automation wakes its session's main conversation; a subagent (a Discord thread's) can't make one.
- The overview over all sessions is the owners'; other people see the automations of the sessions they are in.
- Pi Roam 1.11 shows a thing's status on its own page only: a session's Things list the automations by name, without
  when they run. It also offers Automation under + New in places that are no session, where the form says where one
  belongs.

## Develop

```sh
npm install --ignore-scripts
npm run check
npm test
npm run test:page
# the README's screenshots, from a real server and page (a Chromium at CHROMIUM_BIN):
CHROMIUM_BIN=<chromium> AUTOMATION_SHOTS=docs npm test
```

The server test files run serially: each starts real Pi servers/workers, and parallel
startup can make short timer tests unreliable on small machines. The screenshot test is
optional and needs `CHROMIUM_BIN` and `AUTOMATION_SHOTS`; component tests do not need them.
